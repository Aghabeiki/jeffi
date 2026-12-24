/**
 * The browser's part of the API server (api/server.ts calls in): the owner-token-checked file route for screenshots and
 * downloads, and the `browser_stop` and `browser_fill` frames (admin only, like every frame outside MEMBER_FRAMES).
 */
import { open } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import type { ClientFrame, Json } from "@jeffi/shared/protocol";
import type { BrowserRuntime } from "./index.ts";

type BrowserFrame = Extract<ClientFrame, { type: "browser_stop" | "browser_fill" }>;

const ROUTE = /^\/api\/browser\/(\d+)\/(shots|downloads)\/([^/]+)$/;

export function isBrowserFrame(frame: ClientFrame): frame is BrowserFrame {
	return frame.type === "browser_stop" || frame.type === "browser_fill";
}

/** `GET /api/browser/<conversation>/(shots|downloads)/<file>` (the caller checked the session cookie). False: not this route. */
export function handleBrowserHttp(browser: BrowserRuntime | undefined, req: IncomingMessage, url: URL, res: ServerResponse): boolean {
	const match = ROUTE.exec(url.pathname);
	if (match === null) return false;
	const send = (status: number, text: string) => {
		res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
		res.end(text);
	};
	if (req.method !== "GET" && req.method !== "HEAD") {
		send(405, "method not allowed");
		return true;
	}
	let name: string;
	try {
		name = decodeURIComponent(match[3]!);
	} catch {
		send(400, "bad file name");
		return true;
	}
	const path = browser?.file(match[1]!, match[2] as "shots" | "downloads", name);
	if (path === undefined) {
		send(404, "not found");
		return true;
	}
	const shot = match[2] === "shots" && extname(path) === ".jpg";
	// Streamed and answered asynchronously; a file that is gone, unreadable or cut short answers 404/500 or ends the connection, never crashes the daemon.
	void streamFile(path, shot, req.method === "HEAD", res, send);
	return true;
}

async function streamFile(path: string, shot: boolean, head: boolean, res: ServerResponse, send: (status: number, text: string) => void): Promise<void> {
	let handle;
	try {
		handle = await open(path, "r");
		const info = await handle.stat();
		if (!info.isFile()) throw Object.assign(new Error("not a file"), { code: "ENOENT" });
		// Downloads are untrusted files from the web: never rendered by the UI's origin, always saved.
		res.writeHead(200, {
			"Content-Type": shot ? "image/jpeg" : "application/octet-stream",
			"Content-Length": String(info.size),
			"Cache-Control": "private, max-age=3600",
			"Content-Security-Policy": "default-src 'none'; sandbox",
			...(shot ? {} : { "Content-Disposition": `attachment; filename="${basename(path).replace(/[^\w.-]/g, "_")}"` }),
		});
		if (head) {
			res.end();
			await handle.close();
			return;
		}
		await pipeline(handle.createReadStream(), res); // closes the handle with the stream
	} catch (error) {
		await handle?.close().catch(() => undefined);
		if (res.headersSent) res.destroy(); // no error argument: an unhandled 'error' event on the response would crash the daemon
		else send((error as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 500, (error as NodeJS.ErrnoException).code === "ENOENT" ? "not found" : "cannot read the file");
	}
}

/** `browser_stop` acks with no data; `browser_fill` with its `FillOutcome` (what the owner sees, never a value). */
export async function handleBrowserFrame(browser: BrowserRuntime | undefined, frame: BrowserFrame): Promise<Json | undefined> {
	if (browser === undefined) throw new BrowserApiError("the browser is off (turn it on in Settings → Browser)");
	if (typeof frame.conversationId !== "string" || !/^\d+$/.test(frame.conversationId)) throw new BrowserApiError("conversationId is missing");
	if (frame.type === "browser_fill") return { ...browser.fill(frame.conversationId) };
	if (!(await browser.stop(frame.conversationId))) throw new BrowserApiError("no browser is running in that conversation");
	return undefined;
}

export class BrowserApiError extends Error {
	override name = "BrowserApiError";
}
