/**
 * The one check of the integration token (`ha/assist_token`) that the Jeffi integration in Home Assistant sends as a
 * bearer token: Assist (src/ha/assist.ts) and the ping route below call it. The compare is constant-time and
 * repeated bad tokens from one address are throttled, so a guess costs the same on every route.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { json } from "../api/static.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import { HA_ASSIST_TOKEN_SECRET, HA_SECTION } from "./settings.ts";

/** Bad bearer tokens allowed per address per window before 429. */
const AUTH_FAILURES_MAX = 10;
const AUTH_WINDOW_MS = 60_000;
const AUTH_TRACKED_MAX = 1000;

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

/** Failed bearer attempts per remote address (oldest first; bounded). */
const authFailures = new Map<string, { count: number; resetAt: number }>();

function throttled(address: string, now: number): boolean {
	const entry = authFailures.get(address);
	return entry !== undefined && entry.resetAt > now && entry.count >= AUTH_FAILURES_MAX;
}

function noteAuthFailure(address: string, now: number): void {
	const entry = authFailures.get(address);
	if (entry === undefined || entry.resetAt <= now) authFailures.set(address, { count: 1, resetAt: now + AUTH_WINDOW_MS });
	else entry.count++;
	while (authFailures.size > AUTH_TRACKED_MAX) authFailures.delete(authFailures.keys().next().value!);
}

function bearer(req: IncomingMessage): string {
	const header = String(req.headers.authorization ?? "");
	return /^bearer /i.test(header) ? header.slice(7).trim() : "";
}

/**
 * True when the request carries the integration token. Otherwise the reply is already sent (503 when Home Assistant mode
 * is off or no token is set, 429 when throttled, 401 for a wrong token) and the request body is discarded.
 * `unavailable` is the 503 text; a route that also needs a setting (voice Assist on) checks it before calling.
 */
export function authenticateIntegration(runtime: AgentRuntime, req: IncomingMessage, res: ServerResponse, unavailable: string): boolean {
	const secret = runtime.settings.secrets.get(HA_ASSIST_TOKEN_SECRET);
	if (runtime.settings.value(HA_SECTION).mode === "off" || secret === undefined || secret === "") {
		req.resume();
		json(res, 503, { error: unavailable });
		return false;
	}
	const address = req.socket.remoteAddress ?? "unknown";
	const now = Date.now();
	if (throttled(address, now)) {
		req.resume();
		json(res, 429, { error: "too many failed attempts; try again in a minute" });
		return false;
	}
	if (!timingSafeEqual(digest(bearer(req)), digest(secret))) {
		noteAuthFailure(address, now);
		req.resume();
		json(res, 401, { error: "unauthorized" });
		return false;
	}
	return true;
}

const PING_ROUTE = "/api/ha/ping";

/** `GET /api/ha/ping`: the integration's token check (its config flow). Handles the request when it is this route; false otherwise. */
export function handleHaPing(runtime: AgentRuntime, req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
	if (pathname !== PING_ROUTE) return false;
	if (req.method !== "GET") json(res, 405, { error: "method not allowed" });
	else if (authenticateIntegration(runtime, req, res, "Home Assistant is turned off in Settings → Home Assistant, or has no integration token")) json(res, 200, { ok: true });
	return true;
}

/** How long the connection may take to flush a 413 before it is cut. */
const OVERSIZE_CLOSE_MS = 5_000;

/**
 * The JSON body of a request, or undefined once a 413 was sent because it is larger than `maxBytes` (the caller then
 * answers nothing more). A body that is too large is not read on: the 413 goes out with `Connection: close` and the
 * connection is destroyed when it is flushed (or after a bound), so a client cannot keep an upload streaming into a
 * request that already failed. Throws a SyntaxError when the body is not JSON.
 */
export async function readJsonBody(req: IncomingMessage, res: ServerResponse, maxBytes: number): Promise<unknown | undefined> {
	const declared = Number(req.headers["content-length"]);
	if (Number.isFinite(declared) && declared > maxBytes) return refuseOversize(req, res, maxBytes);
	return await new Promise<unknown | undefined>((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		const finish = () => {
			req.off("data", onData);
			req.off("end", onEnd);
			req.off("error", onFail);
			req.off("close", onClose);
		};
		const onData = (chunk: Buffer) => {
			size += chunk.length;
			if (size > maxBytes) {
				finish();
				resolve(refuseOversize(req, res, maxBytes));
			} else chunks.push(chunk);
		};
		const onEnd = () => {
			finish();
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
			} catch (error) {
				reject(error);
			}
		};
		const onFail = (error: Error) => {
			finish();
			reject(error);
		};
		const onClose = () => onFail(new Error("the connection closed before the body ended"));
		req.on("data", onData);
		req.once("end", onEnd);
		req.once("error", onFail);
		req.once("close", onClose);
	});
}

function refuseOversize(req: IncomingMessage, res: ServerResponse, maxBytes: number): undefined {
	req.pause();
	res.setHeader("Connection", "close");
	const cut = setTimeout(() => req.destroy(), OVERSIZE_CLOSE_MS);
	cut.unref();
	res.once("close", () => {
		clearTimeout(cut);
		req.destroy();
	});
	json(res, 413, { error: `body larger than ${maxBytes} bytes` });
	return undefined;
}
