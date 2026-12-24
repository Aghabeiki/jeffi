/**
 * Settings → Observability: the owner's VictoriaMetrics, VictoriaLogs and Beszel hub (the `observability` section of
 * the settings database). Every source is optional and has no default; a source that is not set has no tool.
 * Credentials are secrets of the settings database (`observability/<vm|vl|beszel>/<token|password>`), write-only: views
 * carry names, set-or-not and the last four characters, never a value.
 */
import type { BeszelAuthKind, HttpAuthKind, ObservabilityBeszelSource, ObservabilityHttpSource, ObservabilitySourceId, ObservabilityValues } from "@jeffi/shared/protocol";
import { defineSection, SettingsError, type SettingsStore } from "../store/settings.ts";

export type { ObservabilityValues };

/** Secret-name prefix of every credential of this section (redaction, export). */
export const OBSERVABILITY_SECRET_PREFIX = "observability/";

const SHORT: Record<ObservabilitySourceId, "vm" | "vl" | "beszel"> = { victoriametrics: "vm", victorialogs: "vl", beszel: "beszel" };
export const SOURCE_LABEL: Record<ObservabilitySourceId, string> = { victoriametrics: "VictoriaMetrics", victorialogs: "VictoriaLogs", beszel: "Beszel" };

export function secretName(source: ObservabilitySourceId, field: "token" | "password"): string {
	return `${OBSERVABILITY_SECRET_PREFIX}${SHORT[source]}/${field}`;
}

/** A URL cleaned for storage: http(s) only, no userinfo (returned apart), no query or fragment, no trailing slash. */
export function cleanSourceUrl(raw: unknown, label: string): { url: string; user?: string; password?: string } {
	if (typeof raw !== "string" || raw.trim() === "") throw new SettingsError(`${label}: the URL is missing`);
	const text = raw.trim();
	if (text.length > 500) throw new SettingsError(`${label}: the URL is too long`);
	if (!/^https?:\/\/[^\s/?#]/i.test(text)) throw new SettingsError(`${label}: the URL must start with http:// or https://`);
	let u: URL;
	try {
		u = new URL(text);
	} catch {
		throw new SettingsError(`${label}: not a valid URL`);
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") throw new SettingsError(`${label}: the URL must start with http:// or https://`);
	if (u.search !== "" || u.hash !== "") throw new SettingsError(`${label}: the URL must not have a query string or a fragment`);
	const decode = (s: string) => {
		try {
			return decodeURIComponent(s);
		} catch {
			return s;
		}
	};
	const user = u.username === "" ? undefined : decode(u.username);
	const password = u.password === "" ? undefined : decode(u.password);
	u.username = "";
	u.password = "";
	const url = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
	return { url, ...(user === undefined ? {} : { user }), ...(password === undefined ? {} : { password }) };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseHttp(raw: unknown, label: string): ObservabilityHttpSource | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!isRecord(raw)) throw new SettingsError(`${label}: expected an object`);
	const auth = (raw.auth ?? "none") as HttpAuthKind;
	if (auth !== "none" && auth !== "bearer" && auth !== "basic") throw new SettingsError(`${label}: auth is none, bearer or basic`);
	const url = cleanSourceUrl(raw.url, label).url;
	let user: string | undefined;
	if (auth === "basic") {
		if (typeof raw.user !== "string" || raw.user.trim() === "" || raw.user.length > 200) throw new SettingsError(`${label}: basic auth needs a user name`);
		user = raw.user.trim();
	}
	return { url, auth, ...(user === undefined ? {} : { user }) };
}

function parseBeszel(raw: unknown): ObservabilityBeszelSource | undefined {
	if (raw === undefined || raw === null) return undefined;
	const label = SOURCE_LABEL.beszel;
	if (!isRecord(raw)) throw new SettingsError(`${label}: expected an object`);
	const auth = (raw.auth ?? "none") as BeszelAuthKind;
	if (auth !== "none" && auth !== "password" && auth !== "token") throw new SettingsError(`${label}: auth is none, password or token`);
	const url = cleanSourceUrl(raw.url, label).url;
	let email: string | undefined;
	if (auth === "password") {
		if (typeof raw.email !== "string" || raw.email.trim() === "" || raw.email.length > 300) throw new SettingsError(`${label}: password sign-in needs the account's email`);
		email = raw.email.trim();
	}
	return { url, auth, ...(email === undefined ? {} : { email }) };
}

export const OBSERVABILITY_SECTION = defineSection<ObservabilityValues>({
	id: "observability",
	defaults: () => ({}),
	parse(raw) {
		if (raw === undefined || raw === null) return {};
		if (!isRecord(raw)) throw new SettingsError("observability: expected an object");
		const out: ObservabilityValues = {};
		const vm = parseHttp(raw.victoriametrics, SOURCE_LABEL.victoriametrics);
		const vl = parseHttp(raw.victorialogs, SOURCE_LABEL.victorialogs);
		const bz = parseBeszel(raw.beszel);
		if (vm) out.victoriametrics = vm;
		if (vl) out.victorialogs = vl;
		if (bz) out.beszel = bz;
		return out;
	},
});

// ───────────────────────────── resolved configuration (in memory only) ─────────────────────────────

export interface HttpSourceConfig {
	url: string;
	/** The whole Authorization header value, or undefined. */
	authorization?: string;
}

export interface BeszelConfig {
	url: string;
	mode: BeszelAuthKind;
	email?: string;
	password?: string;
	token?: string;
}

export interface ObservabilityConfig {
	victoriametrics?: HttpSourceConfig;
	victorialogs?: HttpSourceConfig;
	beszel?: BeszelConfig;
}

export function httpSourceConfig(s: ObservabilityHttpSource, secret: (field: "token" | "password") => string | undefined): { config?: HttpSourceConfig; problem?: string } {
	if (s.auth === "none") return { config: { url: s.url } };
	if (s.auth === "bearer") {
		const token = secret("token");
		return token ? { config: { url: s.url, authorization: `Bearer ${token}` } } : { problem: "bearer auth needs a token" };
	}
	const password = secret("password");
	return password ? { config: { url: s.url, authorization: `Basic ${Buffer.from(`${s.user ?? ""}:${password}`).toString("base64")}` } } : { problem: "basic auth needs a password" };
}

/** What is usable right now, and why a configured source is not (`problems`). */
export function resolveObservability(values: ObservabilityValues, secrets: (name: string) => string | undefined): { config: ObservabilityConfig; problems: Partial<Record<ObservabilitySourceId, string>> } {
	const config: ObservabilityConfig = {};
	const problems: Partial<Record<ObservabilitySourceId, string>> = {};
	for (const id of ["victoriametrics", "victorialogs"] as const) {
		const s = values[id];
		if (!s) continue;
		const r = httpSourceConfig(s, (field) => secrets(secretName(id, field)));
		if (r.config) config[id] = r.config;
		else problems[id] = r.problem!;
	}
	const b = values.beszel;
	if (b) {
		if (b.auth === "none") config.beszel = { url: b.url, mode: "none" };
		else if (b.auth === "token") {
			const token = secrets(secretName("beszel", "token"));
			if (token) config.beszel = { url: b.url, mode: "token", token };
			else problems.beszel = "token auth needs a token";
		} else {
			const password = secrets(secretName("beszel", "password"));
			if (password && b.email) config.beszel = { url: b.url, mode: "password", email: b.email, password };
			else problems.beszel = "password sign-in needs the account's password";
		}
	}
	return { config, problems };
}

export function observabilityConfigFrom(store: SettingsStore): ObservabilityConfig {
	return resolveObservability(store.value(OBSERVABILITY_SECTION), (name) => store.secrets.get(name)).config;
}

/** Every secret name a saved section may use for one source. */
export function secretNamesOf(source: ObservabilitySourceId): string[] {
	return [secretName(source, "token"), secretName(source, "password")];
}
