/** The built web UI (packages/web/dist) as static files with the SPA fallback, and the JSON reply helper of the HTTP API. */
import type { ServerResponse } from "node:http";
import { type FileHandle, open } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".map": "application/json", // source maps: the console names our .tsx files
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".webmanifest": "application/manifest+json",
	".txt": "text/plain; charset=utf-8",
};

export function json(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	res.end(JSON.stringify(body));
}

/** Opens `path` when it is a regular file; undefined when it is not there or not a file. Other failures (permissions) throw. */
async function openRegular(path: string): Promise<{ handle: FileHandle; size: number } | undefined> {
	let handle: FileHandle;
	try {
		handle = await open(path, "r");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR" || code === "ELOOP" || code === "ENAMETOOLONG") return undefined;
		throw error;
	}
	try {
		const info = await handle.stat();
		if (info.isFile()) return { handle, size: info.size };
	} catch (error) {
		await handle.close().catch(() => undefined);
		throw error;
	}
	await handle.close().catch(() => undefined);
	return undefined;
}

async function serve(webDist: string, pathname: string, res: ServerResponse): Promise<void> {
	const root = resolve(webDist);
	const index = join(root, "index.html");
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		return json(res, 400, { error: "bad path" });
	}
	const candidate = resolve(root, `.${normalize(`/${decoded}`)}`);
	if (!(candidate === root || candidate.startsWith(root + sep))) return json(res, 404, { error: "not found" });
	let file = candidate;
	let opened = await openRegular(file);
	if (opened === undefined) {
		file = index; // SPA fallback
		opened = await openRegular(file);
	}
	if (opened === undefined) {
		res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
		res.end("Jeffi is running. The web UI is not built (packages/web/dist is missing).\n");
		return;
	}
	const type = CONTENT_TYPES[extname(file)] ?? "application/octet-stream";
	const cache = file.includes(`${sep}assets${sep}`) ? "public, max-age=31536000, immutable" : "no-cache";
	res.writeHead(200, { "Content-Type": type, "Content-Length": opened.size, "Cache-Control": cache });
	await pipeline(opened.handle.createReadStream(), res); // closes the handle with the stream
}

/** Streams a file of the built web UI (SPA fallback to index.html). Never throws: a failure is a 500, or ends the connection once the headers are out. */
export function serveStatic(webDist: string, pathname: string, res: ServerResponse): void {
	serve(webDist, pathname, res).catch(() => {
		if (res.headersSent) res.destroy(); // no error argument: an 'error' event on the response nobody listens to would crash the daemon
		else json(res, 500, { error: "cannot read the web UI" });
	});
}
