/**
 * Owner-only frame for Settings → Observability (packages/shared/src/observability-protocol.ts): a cheap test per
 * source. The section itself is served by the generic settings RPC (src/api/settings-sections.ts), which reuses
 * `normalizeSubmitted` and `checkPassword` from here. Views carry secret names, set-or-not and the last four
 * characters only.
 */
import type {
	ClientFrame,
	Json,
	ObservabilityClientFrame,
	ObservabilitySecretInput,
	ObservabilitySourceId,
	ObservabilityTestResult,
	ObservabilityValues,
} from "@jeffi/shared/protocol";
import { OBSERVABILITY_FRAME_TYPES, OBSERVABILITY_SOURCE_IDS } from "@jeffi/shared/protocol";
import { REDACTED } from "../guard/redact.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import { beszelClient, httpHealth, logsQuery, promJson0 } from "./clients.ts";
import { ObsError } from "./http.ts";
import { cleanSourceUrl, OBSERVABILITY_SECTION, resolveObservability, secretName, SOURCE_LABEL } from "./settings.ts";
import { iso } from "./time.ts";

export class ObservabilityApiError extends Error {
	override name = "ObservabilityApiError";
}

export function isObservabilityFrame(frame: ClientFrame): frame is ObservabilityClientFrame {
	return OBSERVABILITY_FRAME_TYPES.has(frame.type);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const checkPassword = (v: string, what: string): string => {
	if (v.length < 1 || v.length > 4096 || /[\r\n]/.test(v)) throw new ObservabilityApiError(`${what}: 1 to 4096 characters, one line`);
	return v;
};

const KNOWN_ENDPOINT_TAILS: Record<ObservabilitySourceId, RegExp> = {
	victoriametrics: /\/(?:vmui|api\/v1(?:\/(?:query|query_range|labels|series|status\/buildinfo))?|health)\/?$/i,
	victorialogs: /\/(?:select\/vmui|select\/logsql(?:\/query)?|select|health)\/?$/i,
	beszel: /\/(?:_|api\/health|api)\/?$/i,
};

function stripKnownEndpointTail(id: ObservabilitySourceId, cleanedUrl: string): string {
	const u = new URL(cleanedUrl);
	const stripped = u.pathname.replace(KNOWN_ENDPOINT_TAILS[id], "").replace(/\/+$/, "");
	return `${u.origin}${stripped}`;
}

function wrongCardHint(id: ObservabilitySourceId, message: string): string {
	if (id !== "victorialogs" && /unsupported path requested:\s*"\/api\//i.test(message)) {
		return `${message} — this looks like VictoriaLogs; enter it under VictoriaLogs instead of ${SOURCE_LABEL[id]}`;
	}
	if (id === "victorialogs" && /unsupported path requested:\s*"\/select\/logsql/i.test(message)) {
		return `${message} — this looks like VictoriaMetrics; enter it under VictoriaMetrics instead of VictoriaLogs`;
	}
	return message;
}

/**
 * The submitted values with every URL cleaned, and the credentials that were inside a URL (VictoriaMetrics/VictoriaLogs:
 * they become basic auth with a password secret; Beszel: dropped, it signs in with an account).
 */
export function normalizeSubmitted(values: unknown): { values: Record<string, unknown>; fromUrl: Partial<Record<ObservabilitySourceId, { user: string; password: string }>> } {
	if (!isRecord(values)) throw new ObservabilityApiError("observability: expected an object");
	const out: Record<string, unknown> = {};
	const fromUrl: Partial<Record<ObservabilitySourceId, { user: string; password: string }>> = {};
	for (const id of OBSERVABILITY_SOURCE_IDS) {
		const raw = values[id];
		if (raw === undefined || raw === null) continue;
		if (!isRecord(raw)) throw new ObservabilityApiError(`${SOURCE_LABEL[id]}: expected an object`);
		const cleaned = cleanSourceUrl(raw.url, SOURCE_LABEL[id]);
		const next: Record<string, unknown> = { ...raw, url: stripKnownEndpointTail(id, cleaned.url) };
		if (id !== "beszel" && cleaned.user !== undefined && cleaned.password !== undefined && (raw.auth === undefined || raw.auth === "none" || raw.auth === "basic")) {
			next.auth = "basic";
			if (typeof next.user !== "string" || next.user === "") next.user = cleaned.user;
			fromUrl[id] = { user: cleaned.user, password: cleaned.password };
		}
		out[id] = next;
	}
	return { values: out, fromUrl };
}

/** A cheap call to one source with the given settings and secret lookup. Never throws; the message holds no secret. */
export async function testSource(id: ObservabilitySourceId, values: ObservabilityValues, secrets: (name: string) => string | undefined, options: { redact: (t: string) => string; fetch?: typeof fetch | undefined; now?: () => number }): Promise<ObservabilityTestResult> {
	const started = (options.now ?? Date.now)();
	const finish = (ok: boolean, message: string): ObservabilityTestResult => ({ source: id, ok, message: options.redact(message).slice(0, 300), ms: (options.now ?? Date.now)() - started });
	try {
		if (values[id] === undefined) return finish(false, `${SOURCE_LABEL[id]} is not set up`);
		const { config, problems } = resolveObservability(values, secrets);
		const c = config[id];
		if (c === undefined) return finish(false, problems[id] ?? "not usable");
		const o = { redact: options.redact, fetch: options.fetch, signal: AbortSignal.timeout(15_000) };
		if (id === "victoriametrics") {
			const version = await promJson0(config.victoriametrics!, o, "/api/v1/status/buildinfo");
			const v = (version as { version?: unknown } | undefined)?.version;
			return finish(true, `VictoriaMetrics answered${typeof v === "string" ? ` (version ${v.slice(0, 60)})` : ""}`);
		}
		if (id === "victorialogs") {
			const end = (options.now ?? Date.now)();
			await logsQuery(config.victorialogs!, o, { query: "*", start: iso(end - 60_000), end: iso(end), limit: "1" });
			await httpHealth(config.victorialogs!, o, "/health", "VictoriaLogs");
			return finish(true, "VictoriaLogs answered /select/logsql/query and /health");
		}
		const b = beszelClient(config.beszel!, o, new Map());
		await b.health();
		if (config.beszel!.mode !== "none") {
			const list = await b.records("systems", { perPage: 1, fields: "id" });
			return finish(true, `Beszel answered and the credentials work (${list.totalItems ?? list.items?.length ?? 0} system(s))`);
		}
		return finish(true, "Beszel answered /api/health");
	} catch (error) {
		const msg = error instanceof ObsError ? wrongCardHint(id, error.message) : `failed: ${(error as Error).message}`;
		return finish(false, msg);
	}
}

/**
 * The secrets a test with unsaved values uses: what was typed, else the saved one, except where the owner cleared it
 * (`clearToken`/`clearPassword`: then none). `scrub` removes every typed value from a message (a source may echo it back).
 */
export function draftSecrets(
	nameOf: (field: "token" | "password") => string,
	input: ObservabilitySecretInput | undefined,
	passwordFromUrl: string | undefined,
	saved: (name: string) => string | undefined,
): { get: (name: string) => string | undefined; scrub: (text: string) => string } {
	const typed = new Map<string, string>();
	const cleared = new Set<string>();
	if (input?.token) typed.set(nameOf("token"), input.token.trim());
	else if (input?.clearToken) cleared.add(nameOf("token"));
	if (input?.password) typed.set(nameOf("password"), input.password);
	else if (passwordFromUrl !== undefined) typed.set(nameOf("password"), passwordFromUrl);
	else if (input?.clearPassword) cleared.add(nameOf("password"));
	return {
		get: (name) => (cleared.has(name) ? undefined : (typed.get(name) ?? saved(name))),
		scrub: (text) => [...typed.values()].filter((v) => v !== "").reduce((out, v) => out.split(v).join(REDACTED), text),
	};
}

export async function handleObservabilityFrame(runtime: AgentRuntime, frame: ObservabilityClientFrame): Promise<Json | undefined> {
	const store = runtime.settings;
	switch (frame.type) {
		case "observability_test": {
			if (!OBSERVABILITY_SOURCE_IDS.includes(frame.source)) throw new ObservabilityApiError("unknown source");
			let values = store.value(OBSERVABILITY_SECTION);
			let secrets = (name: string) => store.secrets.get(name);
			let redact = (t: string) => runtime.guard.redact(t);
			if (frame.values !== undefined) {
				const { values: draft, fromUrl } = normalizeSubmitted({ [frame.source]: frame.values });
				values = OBSERVABILITY_SECTION.parse({ ...values, ...draft });
				const typed = draftSecrets((field) => secretName(frame.source, field), frame.secrets, fromUrl[frame.source]?.password, (name) => store.secrets.get(name));
				secrets = typed.get;
				redact = (t) => runtime.guard.redact(typed.scrub(t));
			}
			const result = await testSource(frame.source, values, secrets, { redact });
			return result as unknown as Json;
		}
	}
}

