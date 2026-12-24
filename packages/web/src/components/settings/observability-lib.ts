/**
 * Pure helpers of Settings → Observability: one draft for the three sources (a save replaces the whole section, so every
 * card is always sent), validation (the server checks again), and the secrets to send (flat `"<source>.<field>"` keys,
 * as the generic settings RPC takes them). A source with an empty address is left out of the save, which removes it and
 * forgets its secrets.
 */
import type {
	ObservabilityBeszelSource, ObservabilityHttpSource, ObservabilityMeta, ObservabilitySecretInput, ObservabilitySourceId, ObservabilitySourceView, ObservabilityValues, SettingsView,
} from "@jeffi/shared/protocol";
import { OBSERVABILITY_SOURCE_IDS } from "@jeffi/shared/protocol";
import { urlProblem } from "./owner-lib.ts";

/** The `observability` section as the screen sees it: values plus the meta (one entry per source). */
export type ObservabilitySettings = Omit<SettingsView<ObservabilityValues>, "meta"> & { meta?: ObservabilityMeta };

export interface SourceMeta {
	id: ObservabilitySourceId;
	label: string;
	hint: string;
	urlExample: string;
	auths: { id: string; label: string }[];
}

export const SOURCES: SourceMeta[] = [
	{
		id: "victoriametrics",
		label: "VictoriaMetrics",
		hint: "Metrics. Gives the agent metrics_query (instant and range MetricsQL) and series/label discovery.",
		urlExample: "http://victoriametrics.lan:8428",
		auths: [{ id: "none", label: "No sign-in" }, { id: "bearer", label: "Bearer token" }, { id: "basic", label: "Username + password" }],
	},
	{
		id: "victorialogs",
		label: "VictoriaLogs",
		hint: "Logs. Gives the agent logs_query (LogsQL with a time range and a line limit).",
		urlExample: "http://victorialogs.lan:9428",
		auths: [{ id: "none", label: "No sign-in" }, { id: "bearer", label: "Bearer token" }, { id: "basic", label: "Username + password" }],
	},
	{
		id: "beszel",
		label: "Beszel",
		hint: "Live host monitoring. Gives the agent monitor_status: systems, current CPU, memory, disk and network, alerts and containers. Beszel shows an account only the systems shared with it and only its own alerts, so use a dedicated read-only user that is a member of each system.",
		urlExample: "http://beszel.lan:8090",
		auths: [{ id: "none", label: "No sign-in" }, { id: "password", label: "Email + password" }, { id: "token", label: "PocketBase token" }],
	},
];

export const sourceMeta = (id: ObservabilitySourceId): SourceMeta => SOURCES.find((s) => s.id === id)!;

export interface SourceDraft {
	url: string;
	auth: string;
	/** Basic auth user, or Beszel's account email. */
	account: string;
	/** A new secret (token or password, as the auth says), typed once. */
	secret: string;
	clearSecret: boolean;
}

export type ObservabilityDraft = Record<ObservabilitySourceId, SourceDraft>;

export const emptySource = (): SourceDraft => ({ url: "", auth: "none", account: "", secret: "", clearSecret: false });

const sourceOf = (view: ObservabilitySettings, id: ObservabilitySourceId): ObservabilitySourceView | undefined => view.meta?.sources.find((s) => s.id === id);

export function observabilityDraft(view: ObservabilitySettings): ObservabilityDraft {
	const out = {} as ObservabilityDraft;
	for (const id of OBSERVABILITY_SOURCE_IDS) {
		const v = sourceOf(view, id)?.values;
		if (v === undefined) {
			out[id] = emptySource();
			continue;
		}
		const account = id === "beszel" ? ((v as ObservabilityBeszelSource).email ?? "") : ((v as ObservabilityHttpSource).user ?? "");
		out[id] = { url: v.url, auth: v.auth, account, secret: "", clearSecret: false };
	}
	return out;
}

/** The secret field a source's auth kind uses (none: no secret). */
export function secretField(auth: string): "token" | "password" | undefined {
	if (auth === "bearer" || auth === "token") return "token";
	if (auth === "basic" || auth === "password") return "password";
	return undefined;
}

/** What the account field is for under this auth. */
export function accountLabel(id: ObservabilitySourceId, auth: string): string | undefined {
	if (id === "beszel") return auth === "password" ? "Account email" : undefined;
	return auth === "basic" ? "Username" : undefined;
}

export function secretLabel(auth: string): string {
	return auth === "bearer" ? "Bearer token" : auth === "token" ? "PocketBase token" : "Password";
}

/** The draft as the section to save: a source without an address is left out. */
export function observabilityValues(d: ObservabilityDraft): ObservabilityValues {
	const out: ObservabilityValues = {};
	for (const id of OBSERVABILITY_SOURCE_IDS) {
		const s = d[id];
		if (s.url.trim() === "") continue;
		const account = s.account.trim();
		if (id === "beszel") out.beszel = { url: s.url.trim(), auth: s.auth as ObservabilityBeszelSource["auth"], ...(s.auth === "password" && account !== "" ? { email: account } : {}) };
		else out[id] = httpSource(s);
	}
	return out;
}

/** A draft as an HTTP source (also the diagnostic log server). */
export function httpSource(s: SourceDraft): ObservabilityHttpSource {
	const user = s.account.trim();
	return { url: s.url.trim(), auth: s.auth as ObservabilityHttpSource["auth"], ...(s.auth === "basic" && user !== "" ? { user } : {}) };
}

/** What a save does to a draft's secret: a typed value replaces it, "forget" is `null`, `undefined` keeps the stored one. */
export function secretChange(s: SourceDraft): string | null | undefined {
	const field = secretField(s.auth);
	if (s.url.trim() === "" || field === undefined) return undefined;
	if (s.secret.trim() !== "") return field === "token" ? s.secret.trim() : s.secret;
	return s.clearSecret ? null : undefined;
}

/**
 * The secrets to send with a save, as flat `"<source>.token"` / `"<source>.password"` keys: typed ones replace, "forget"
 * sends `null`; nothing keeps the stored one.
 */
export function observabilitySecrets(d: ObservabilityDraft): Record<string, string | null> {
	const out: Record<string, string | null> = {};
	for (const id of OBSERVABILITY_SOURCE_IDS) {
		const change = secretChange(d[id]);
		if (change !== undefined) out[`${id}.${secretField(d[id].auth)!}`] = change;
	}
	return out;
}

/** The secrets of one source for a test: only what is typed (saved ones are used by the server). */
export function sourceSecrets(s: SourceDraft): ObservabilitySecretInput | undefined {
	const field = secretField(s.auth);
	if (field === undefined || s.secret.trim() === "") return undefined;
	return field === "token" ? { token: s.secret.trim() } : { password: s.secret };
}

/** One source's values for a test (the draft, not the saved settings). */
export function sourceValues(id: ObservabilitySourceId, s: SourceDraft): ObservabilityHttpSource | ObservabilityBeszelSource | undefined {
	return observabilityValues({ ...emptyDraft(), [id]: s })[id];
}

function emptyDraft(): ObservabilityDraft {
	return { victoriametrics: emptySource(), victorialogs: emptySource(), beszel: emptySource() };
}

export function observabilityDirty(view: ObservabilitySettings, d: ObservabilityDraft): boolean {
	const saved = observabilityDraft(view);
	return OBSERVABILITY_SOURCE_IDS.some((id) => sourceDirty(saved[id], d[id]));
}

export function sourceDirty(saved: SourceDraft, b: SourceDraft): boolean {
	if (b.url.trim() === "" && saved.url === "") return false;
	return saved.url !== b.url.trim() || saved.auth !== b.auth || saved.account !== b.account.trim() || b.secret.trim() !== "" || b.clearSecret;
}

/** Whether a secret is stored for this source and its current auth. */
export function secretStatus(view: ObservabilitySettings, id: ObservabilitySourceId, auth: string): { set: boolean; last4?: string } {
	const field = secretField(auth);
	const s = field === undefined ? undefined : sourceOf(view, id)?.secrets[field];
	return s === undefined ? { set: false } : { set: s.set, ...(s.last4 === undefined ? {} : { last4: s.last4 }) };
}

/** Per source, why the draft cannot be saved (blocking), if it cannot. */
export function observabilityProblems(view: ObservabilitySettings, d: ObservabilityDraft): Partial<Record<ObservabilitySourceId, string>> {
	const out: Partial<Record<ObservabilitySourceId, string>> = {};
	for (const id of OBSERVABILITY_SOURCE_IDS) {
		const s = d[id];
		const label = sourceMeta(id).label;
		if (s.url.trim() === "") continue;
		const bad = urlProblem(`${label} address`, s.url);
		if (bad) {
			out[id] = bad;
			continue;
		}
		const parsedUrl = new URL(s.url.trim());
		if (parsedUrl.search !== "" || parsedUrl.hash !== "") {
			out[id] = `${label} address: enter the base URL without a ?query or #fragment (e.g. ${sourceMeta(id).urlExample}).`;
			continue;
		}
		if (accountLabel(id, s.auth) !== undefined && s.account.trim() === "") out[id] = `${label}: enter the ${accountLabel(id, s.auth)!.toLowerCase()}.`;
		else if (secretField(s.auth) !== undefined) {
			const stored = secretStatus(view, id, s.auth).set && !s.clearSecret && sourceAuthUnchanged(view, id, s.auth);
			if (s.secret.trim() === "" && !stored) out[id] = `${label}: enter the ${secretLabel(s.auth).toLowerCase()} (or choose "No sign-in").`;
		}
	}
	return out;
}

/** A stored secret belongs to the saved auth kind: switching kind drops it on the server. */
function sourceAuthUnchanged(view: ObservabilitySettings, id: ObservabilitySourceId, auth: string): boolean {
	return sourceOf(view, id)?.values?.auth === auth;
}

/** The status line of one source: `{ text, tone }`. */
export function sourceStatus(view: ObservabilitySettings, id: ObservabilitySourceId): { text: string; tone: "green" | "amber" | "dim" } {
	const s = sourceOf(view, id);
	if (s?.values === undefined) return { text: "Not set up", tone: "dim" };
	const tool = id === "victoriametrics" ? "metrics_query" : id === "victorialogs" ? "logs_query" : "monitor_status";
	if (s.active) return { text: `On: the agent has ${tool}`, tone: "green" };
	return { text: s.problem ? `Off: ${s.problem}` : "Off", tone: "amber" };
}
