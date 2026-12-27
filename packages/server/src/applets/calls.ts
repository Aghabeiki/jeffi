/**
 * The host side of `tools.*`: direct calls to Home Assistant and HTTP. No guard: approving the code approved every
 * call in it.
 */
import type { HaClient } from "../ha/client.ts";
import { readCapped } from "../ha/rest.ts";
import type { HaServiceTarget, HaSnapshot } from "../ha/types.ts";

export const ANSWER_MAX_BYTES = 2 * 1024 * 1024;
const HTTP_MAX_REDIRECTS = 5;
const QUERY_MAX = 1000;
const HEADERS_MAX = 200;

/** What a run asks of Home Assistant; the service, the triggers and a try need more. */
export type RunnerHa = Pick<HaClient, "callService" | "homeConfig"> & { subsetOf(entityIds: Iterable<string>): Pick<HaSnapshot, "connected" | "states"> };
export type AppletHa = RunnerHa & Pick<HaClient, "events" | "notifyServices" | "snapshot" | "serviceNames">;

export interface HttpOptions {
	headers?: Record<string, string>;
	query?: Record<string, unknown>;
	json?: unknown;
	body?: string;
}

export function haRead(ha: RunnerHa, entityId: string) {
	const snapshot = ha.subsetOf([entityId]);
	if (!snapshot.connected) throw new Error("Home Assistant is not connected");
	const found = snapshot.states[0];
	if (found === undefined) throw new Error(`unknown entity ${entityId}`);
	const { entity_id, state, attributes, last_changed } = found;
	return { entity_id, state, attributes, last_changed };
}

export async function haCall(ha: RunnerHa, action: string, data?: Record<string, unknown>, options?: { target?: HaServiceTarget; response?: boolean }) {
	const [domain, service, ...rest] = String(action).split(".");
	if (!domain || !service || rest.length > 0) throw new Error(`tools.ha.call wants "domain.service", not "${action}"`);
	const result = await ha.callService(domain, service, data, options?.target, options?.response === true);
	return options?.response === true ? ((result as { response?: unknown } | null)?.response ?? null) : null;
}

/** Refuses a request with too many query names or headers, before anything is made of them. */
export function checkHttpSize(options: HttpOptions | undefined): void {
	if (Object.keys(options?.query ?? {}).length > QUERY_MAX) throw new Error("tools.http takes at most 1,000 query names.");
	if (Object.keys(options?.headers ?? {}).length > HEADERS_MAX) throw new Error("tools.http takes at most 200 headers.");
}

/** Any answer but a 2xx throws with `status`. A redirect is followed only on the same host, and never down to http. */
export async function httpRequest(fetcher: typeof fetch, method: string, url: string, options: HttpOptions | undefined, signal: AbortSignal) {
	checkHttpSize(options);
	let target = new URL(url);
	if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error(`tools.http wants an http or https address, not "${target.protocol}"`);
	for (const [name, value] of Object.entries(options?.query ?? {})) target.searchParams.set(name, String(value));
	let verb = String(method).toUpperCase();
	const headers = new Headers(options?.headers);
	let body = options?.body;
	if (options?.json !== undefined) {
		body = JSON.stringify(options.json);
		if (!headers.has("content-type")) headers.set("content-type", "application/json");
	}
	for (let redirects = 0; ; redirects++) {
		const res = await fetcher(target, { method: verb, headers, ...(body === undefined ? {} : { body }), redirect: "manual", signal }).catch((error: Error) => {
			const cause = error.cause instanceof Error ? error.cause.message || (error.cause as { code?: string }).code : error.message;
			throw new Error(`${target.host} could not be reached: ${cause}`);
		});
		const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
		const next = location === null ? undefined : new URL(location, target);
		if (next !== undefined && redirects < HTTP_MAX_REDIRECTS && next.host === target.host && (next.protocol === target.protocol || next.protocol === "https:")) {
			await res.body?.cancel();
			if (res.status === 303 || (verb === "POST" && res.status < 303)) [verb, body] = ["GET", undefined];
			target = next;
			continue;
		}
		if (!res.ok) {
			await res.body?.cancel();
			throw Object.assign(new Error(`${target.host} answered with an error (${res.status} ${res.statusText})`), { status: res.status });
		}
		const text = (await readCapped(res, ANSWER_MAX_BYTES, `The answer of ${target.host}`)).toString("utf8");
		return { status: res.status, headers: Object.fromEntries(res.headers), body: text };
	}
}
