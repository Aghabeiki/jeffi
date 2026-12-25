/**
 * "Import your data" over HTTP (the file itself: src/store/data-import.ts). `GET /api/data-import` says whether the install is
 * empty; `POST /api/data-import/part?offset=&id=` appends at most 8 MiB; `POST /api/data-import/finish` with `{id, code}`
 * checks the file and restarts the server, which puts it in place. The admin's session was checked by the caller.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Supervisor } from "../ha/supervisor.ts";
import { type DataImport, DataImportError, type Uploader } from "../store/data-import.ts";
import { json } from "./static.ts";
import { reportProblem } from "../diagnostics/problem.ts";

/** The Home Assistant Supervisor holds an Ingress request in memory, at most 16 MiB. */
export const PART_MAX_BYTES = 8 * 1024 * 1024;
const FINISH_MAX_BYTES = 4096;

export interface DataImportContext {
	data: DataImport;
	uploader: Uploader;
	originAllowed: (req: IncomingMessage) => boolean;
	restart: () => void;
}

/** Inside an add-on the Supervisor restarts it; elsewhere the process ends as on SIGTERM and Docker starts it again. */
export async function restartServer(supervisor: Pick<Supervisor, "restart"> | undefined, end: () => void = () => void process.kill(process.pid, "SIGTERM")): Promise<void> {
	if (supervisor !== undefined) {
		try {
			const res = await supervisor.restart();
			if (res.ok) return;
			reportProblem("error", "restart_refused", { status: res.status }, `[import] the Supervisor did not restart Jeffi: it answered ${res.status}`);
		} catch (error) {
			console.error("[import] the Supervisor could not be asked to restart Jeffi:", error);
		}
	}
	end();
}

/** The whole body; undefined when it is longer than `max` (the rest is read and dropped, so the answer arrives). */
async function readBody(req: IncomingMessage, max: number): Promise<Buffer | undefined> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size <= max) chunks.push(chunk as Buffer);
	}
	return size > max ? undefined : Buffer.concat(chunks);
}

export async function handleDataImportFile(ctx: DataImportContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
	if (!ctx.originAllowed(req)) return json(res, 403, { error: "cross-origin request refused" });
	const url = new URL(req.url ?? "/", "http://localhost");
	const route = url.pathname.slice("/api/data-import".length);
	try {
		if (route === "" && req.method === "GET") return json(res, 200, { empty: ctx.data.empty() });
		if (req.method !== "POST" || (route !== "/part" && route !== "/finish")) return json(res, 404, { error: "not found" });
		return route === "/part" ? await part(ctx, req, res, url.searchParams) : await finish(ctx, req, res);
	} catch (error) {
		if (error instanceof DataImportError) return json(res, error.status, { error: error.message });
		console.error("[import] the request failed:", error);
		return json(res, 500, { error: "The import failed. Nothing was changed." });
	}
}

async function part(ctx: DataImportContext, req: IncomingMessage, res: ServerResponse, query: URLSearchParams): Promise<void> {
	const offset = Number(query.get("offset") ?? "");
	const bytes = await readBody(req, PART_MAX_BYTES);
	if (bytes === undefined) return json(res, 413, { error: "the part is too large" });
	if (query.get("offset") === null || !Number.isSafeInteger(offset) || offset < 0 || bytes.length === 0) return json(res, 400, { error: "send a part of the file with its offset" });
	return json(res, 200, await ctx.data.append(bytes, offset, query.get("id") ?? undefined));
}

async function finish(ctx: DataImportContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
	const bytes = await readBody(req, FINISH_MAX_BYTES);
	let sent: { id?: unknown; code?: unknown } | null;
	try {
		sent = JSON.parse(bytes?.toString("utf8") ?? "") as typeof sent;
	} catch {
		return json(res, 400, { error: "send { id, code }" });
	}
	if (typeof sent?.id !== "string" || typeof sent.code !== "string") return json(res, 400, { error: "send { id, code }" });
	await ctx.data.finish(sent.id, sent.code, ctx.uploader);
	console.log("[import] the file is checked; restarting to put it in place");
	// Whether or not the answer arrives, the import is ready.
	// A page that left during the check has closed the connection already: "close" would not come again.
	if (res.destroyed) ctx.restart();
	else res.once("close", ctx.restart);
	return json(res, 200, { ok: true });
}
