/**
 * The one way the observability tools reach the network. A request goes only to the configured source: the URL is
 * built from the source's base URL plus a fixed API path, the origin is checked again after building, redirects are
 * never followed (a 3xx is an error), and the body is read with a size cap. Credentials are sent in headers and never
 * appear in a message: errors name the HTTP status and a short, redacted piece of the body.
 */

export class ObsError extends Error {
	override name = "ObsError";
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface RequestOptions {
	/** The configured base URL of the source (may carry a path prefix). */
	base: string;
	/** Path below the base, starting with `/`. */
	path: string;
	method?: "GET" | "POST";
	query?: Record<string, string | readonly string[] | undefined>;
	form?: Record<string, string | undefined>;
	json?: unknown;
	headers?: Record<string, string>;
	signal?: AbortSignal | undefined;
	timeoutMs?: number;
	fetch?: FetchLike | undefined;
}

export const DEFAULT_TIMEOUT_MS = 20_000;
export const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** The request URL: the base with `path` and `query` appended; refuses anything that leaves the base's origin and path. */
export function buildUrl(base: string, path: string, query: RequestOptions["query"] = {}): URL {
	if (!path.startsWith("/") || path.includes("..") || path.includes("//") || /[?#\\]/.test(path)) throw new ObsError("refused: bad API path");
	const root = new URL(base);
	const url = new URL(`${root.origin}${root.pathname.replace(/\/+$/, "")}${path}`);
	if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname.replace(/\/+$/, "") + "/")) throw new ObsError("refused: the request would leave the configured address");
	for (const [key, value] of Object.entries(query)) {
		if (value === undefined) continue;
		for (const v of typeof value === "string" ? [value] : value) url.searchParams.append(key, v);
	}
	return url;
}

/** Sends the request; the caller reads `response.body`. */
export async function send(options: RequestOptions): Promise<Response> {
	const url = buildUrl(options.base, options.path, options.query);
	const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	const headers: Record<string, string> = { accept: "application/json", ...options.headers };
	let body: string | undefined;
	if (options.form !== undefined) {
		const params = new URLSearchParams();
		for (const [k, v] of Object.entries(options.form)) if (v !== undefined) params.set(k, v);
		body = params.toString();
		headers["content-type"] = "application/x-www-form-urlencoded";
	} else if (options.json !== undefined) {
		body = JSON.stringify(options.json);
		headers["content-type"] = "application/json";
	}
	let response: Response;
	try {
		response = await (options.fetch ?? fetch)(url.toString(), { method: options.method ?? "GET", headers, ...(body === undefined ? {} : { body }), redirect: "manual", signal });
	} catch (error) {
		if (timeout.aborted) throw new ObsError(`no answer within ${Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)} s`);
		if (options.signal?.aborted) throw new ObsError("cancelled");
		const cause = (error as { cause?: { code?: string } }).cause?.code;
		throw new ObsError(`could not reach the source${cause ? ` (${cause})` : ""}`);
	}
	if (response.status >= 300 && response.status < 400) {
		await response.body?.cancel().catch(() => undefined);
		throw new ObsError(`the source answered with a redirect (HTTP ${response.status}); redirects are not followed, set its final address in Settings → Observability`);
	}
	return response;
}

/** Reads at most `max` bytes of the body as text; `cut` says whether more was there. */
export async function readText(response: Response, max = MAX_BODY_BYTES): Promise<{ text: string; cut: boolean }> {
	if (response.body === null) return { text: "", cut: false };
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	let cut = false;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > max) {
			chunks.push(value.subarray(0, value.length - (size - max)));
			cut = true;
			await reader.cancel().catch(() => undefined);
			break;
		}
		chunks.push(value);
	}
	return { text: Buffer.concat(chunks).toString("utf8"), cut };
}

/** An HTTP error as one short line (status plus a cut, redacted piece of the body). */
export async function httpError(response: Response, redact: (text: string) => string, what: string): Promise<ObsError> {
	let snippet = "";
	try {
		snippet = redact((await readText(response, 2000)).text).replace(/\s+/g, " ").trim().slice(0, 300);
	} catch {
		/* no body */
	}
	const hint = response.status === 401 || response.status === 403 ? " (check the credentials in Settings → Observability)" : "";
	return new ObsError(`${what}: HTTP ${response.status}${hint}${snippet ? `: ${snippet}` : ""}`);
}

export async function readJson<T>(response: Response, redact: (text: string) => string, what: string): Promise<T> {
	if (!response.ok) throw await httpError(response, redact, what);
	const { text, cut } = await readText(response);
	if (cut) throw new ObsError(`${what}: the answer is larger than ${MAX_BODY_BYTES / 1024 / 1024} MiB; narrow the query`);
	try {
		return JSON.parse(text) as T;
	} catch {
		throw new ObsError(`${what}: the answer is not JSON`);
	}
}
