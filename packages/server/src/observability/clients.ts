/**
 * Calls to VictoriaMetrics, VictoriaLogs and the Beszel hub, with the source's credentials. Read-only by construction:
 * only query endpoints are called (GET, and POST only for the query APIs that take a form body).
 */
import type { BeszelConfig, HttpSourceConfig } from "./settings.ts";
import { type FetchLike, httpError, MAX_BODY_BYTES, ObsError, readJson, readText, send } from "./http.ts";

export interface ClientOptions {
	redact: (text: string) => string;
	fetch?: FetchLike | undefined;
	signal?: AbortSignal | undefined;
}

const authHeader = (c: HttpSourceConfig): Record<string, string> => (c.authorization ? { authorization: c.authorization } : {});

// ───────────────────────────── VictoriaMetrics (Prometheus-compatible) ─────────────────────────────

export interface PromResult {
	resultType: "vector" | "matrix" | "scalar" | "string";
	result: unknown;
}

async function promJson(config: HttpSourceConfig, options: ClientOptions, req: { path: string; method?: "GET" | "POST"; query?: Record<string, string | readonly string[] | undefined>; form?: Record<string, string | undefined> }): Promise<unknown> {
	const response = await send({ base: config.url, ...req, headers: authHeader(config), signal: options.signal, fetch: options.fetch });
	const body = await readJson<{ status?: string; data?: unknown; error?: string }>(response, options.redact, "VictoriaMetrics");
	if (body.status !== undefined && body.status !== "success") throw new ObsError(`VictoriaMetrics: ${options.redact(String(body.error ?? "the query failed")).slice(0, 300)}`);
	return body.data;
}

export async function promQuery(config: HttpSourceConfig, options: ClientOptions, form: { query: string; time?: string }): Promise<PromResult> {
	return (await promJson(config, options, { path: "/api/v1/query", method: "POST", form })) as PromResult;
}

export async function promQueryRange(config: HttpSourceConfig, options: ClientOptions, form: { query: string; start: string; end: string; step: string }): Promise<PromResult> {
	return (await promJson(config, options, { path: "/api/v1/query_range", method: "POST", form })) as PromResult;
}

export async function promLabels(config: HttpSourceConfig, options: ClientOptions, query: { match?: string[]; start?: string; end?: string; limit?: string }): Promise<string[]> {
	const { match, ...rest } = query;
	return (await promJson(config, options, { path: "/api/v1/labels", query: { ...rest, "match[]": match } })) as string[];
}

export async function promLabelValues(config: HttpSourceConfig, options: ClientOptions, label: string, query: { match?: string[]; start?: string; end?: string; limit?: string }): Promise<string[]> {
	const { match, ...rest } = query;
	return (await promJson(config, options, { path: `/api/v1/label/${encodeURIComponent(label)}/values`, query: { ...rest, "match[]": match } })) as string[];
}

export async function promSeries(config: HttpSourceConfig, options: ClientOptions, query: { match: string[]; start?: string; end?: string; limit?: string }): Promise<Record<string, string>[]> {
	const { match, ...rest } = query;
	return (await promJson(config, options, { path: "/api/v1/series", query: { ...rest, "match[]": match } })) as Record<string, string>[];
}

// ───────────────────────────── VictoriaLogs ─────────────────────────────

export interface LogRow {
	[field: string]: unknown;
}

/** Streams `/select/logsql/query` (JSON lines): stops reading at `limit` rows or `MAX_BODY_BYTES`. */
export async function logsQuery(config: HttpSourceConfig, options: ClientOptions, form: { query: string; start: string; end: string; limit: string }): Promise<{ rows: LogRow[]; skipped: number; cut: boolean }> {
	const response = await send({ base: config.url, path: "/select/logsql/query", method: "POST", form, headers: authHeader(config), signal: options.signal, fetch: options.fetch, timeoutMs: 30_000 });
	if (!response.ok) throw await httpError(response, options.redact, "VictoriaLogs");
	const limit = Number(form.limit);
	const rows: LogRow[] = [];
	let skipped = 0;
	let cut = false;
	if (response.body === null) return { rows, skipped, cut };
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let bytes = 0;
	const take = (line: string): void => {
		if (line.trim() === "") return;
		try {
			const row = JSON.parse(line) as unknown;
			if (row !== null && typeof row === "object" && !Array.isArray(row)) rows.push(row as LogRow);
			else skipped++;
		} catch {
			skipped++;
		}
	};
	read: for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		bytes += value.length;
		buffer += decoder.decode(value, { stream: true });
		let nl: number;
		while ((nl = buffer.indexOf("\n")) >= 0) {
			take(buffer.slice(0, nl));
			buffer = buffer.slice(nl + 1);
			if (rows.length >= limit) {
				cut = true;
				break read;
			}
		}
		if (bytes > MAX_BODY_BYTES) {
			cut = true;
			break;
		}
		if (buffer.length > 1_000_000) buffer = ""; // one absurd line: dropped, not buffered
	}
	await reader.cancel().catch(() => undefined);
	if (!cut) take(buffer);
	return { rows: rows.slice(0, limit), skipped, cut };
}

// ───────────────────────────── Beszel (PocketBase) ─────────────────────────────

export interface PbList<T = Record<string, unknown>> {
	items?: T[];
	totalItems?: number;
}

/** The Beszel record fields monitor_status reads (see the notes on `monitorStatus` in tools.ts for where they come from). */
export interface BeszelSystem {
	id: string;
	name?: string;
	status?: string;
	host?: string;
	/** cpu, mp, dp, bb (bytes/s) or b (MB/s), la. */
	info?: Record<string, unknown>;
}
export interface BeszelAlert {
	system?: string;
	name?: string;
	value?: number;
	min?: number;
}
export interface BeszelSystemStats {
	created?: string;
	stats?: Record<string, unknown>;
}
export interface BeszelContainer {
	name?: string;
	image?: string;
	status?: string;
	/** DockerHealth: 0 none, 1 starting, 2 healthy, 3 unhealthy. */
	health?: number;
	cpu?: number;
	memory?: number;
	net?: number;
}

export interface BeszelClient {
	/** GET a PocketBase collection's records, typed by the caller for the collection it names. */
	records<T = Record<string, unknown>>(collection: string, query: { filter?: string; sort?: string; perPage?: number; fields?: string }): Promise<PbList<T>>;
	/** GET /api/health. */
	health(): Promise<string>;
}

/** Signs in once per credential set and renews the token when the hub refuses it. The token never leaves this closure. */
export function beszelClient(config: BeszelConfig, options: ClientOptions, cache: Map<string, string>): BeszelClient {
	const key = `${config.url}\n${config.mode}\n${config.email ?? ""}\n${config.password ?? ""}`;
	const login = async (): Promise<string> => {
		const response = await send({ base: config.url, path: "/api/collections/users/auth-with-password", method: "POST", json: { identity: config.email, password: config.password }, signal: options.signal, fetch: options.fetch });
		if (!response.ok) throw await httpError(response, options.redact, "Beszel sign-in");
		const { text } = await readText(response, 100_000);
		let token: unknown;
		try {
			token = (JSON.parse(text) as { token?: unknown }).token;
		} catch {
			/* handled below */
		}
		if (typeof token !== "string" || token === "") throw new ObsError("Beszel sign-in: the hub sent no token");
		cache.set(key, token);
		return token;
	};
	const tokenFor = async (): Promise<string | undefined> => {
		if (config.mode === "none") return undefined;
		if (config.mode === "token") return config.token;
		return cache.get(key) ?? login();
	};
	const get = async (path: string, query: Record<string, string | undefined>, retry = true): Promise<Response> => {
		const token = await tokenFor();
		const response = await send({ base: config.url, path, query, headers: token === undefined ? {} : { authorization: token }, signal: options.signal, fetch: options.fetch });
		if ((response.status === 401 || response.status === 403) && retry && config.mode === "password") {
			await response.body?.cancel().catch(() => undefined);
			cache.delete(key);
			return get(path, query, false);
		}
		return response;
	};
	return {
		async records<T>(collection: string, query: { filter?: string; sort?: string; perPage?: number; fields?: string }) {
			const response = await get(`/api/collections/${encodeURIComponent(collection)}/records`, {
				page: "1",
				perPage: String(query.perPage ?? 100),
				...(query.filter === undefined ? {} : { filter: query.filter }),
				...(query.sort === undefined ? {} : { sort: query.sort }),
				...(query.fields === undefined ? {} : { fields: query.fields }),
			});
			return readJson<PbList<T>>(response, options.redact, `Beszel ${collection}`);
		},
		async health() {
			const response = await send({ base: config.url, path: "/api/health", signal: options.signal, fetch: options.fetch });
			if (!response.ok) throw await httpError(response, options.redact, "Beszel health");
			return (await readText(response, 2000)).text.slice(0, 200);
		},
	};
}

/** GET a JSON `data` field (Prometheus-style) from a fixed path: the cheap probe of Settings → Observability's test. */
export async function promJson0(config: HttpSourceConfig, options: ClientOptions, path: string): Promise<unknown> {
	return promJson(config, options, { path });
}

/** GET a health path; ok means HTTP 2xx. */
export async function httpHealth(config: HttpSourceConfig, options: ClientOptions, path: string, what: string): Promise<void> {
	const response = await send({ base: config.url, path, headers: authHeader(config), signal: options.signal, fetch: options.fetch });
	if (!response.ok) throw await httpError(response, options.redact, what);
	await response.body?.cancel().catch(() => undefined);
}
