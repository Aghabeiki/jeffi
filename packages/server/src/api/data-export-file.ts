/**
 * "Export your data" over HTTP (the file itself: src/store/data-export.ts). `POST` makes the file and answers with the export code,
 * once, with the file's id; `GET ?id=` sends it and deletes it after a complete download; `HEAD ?id=` says whether it
 * is still there. The admin's
 * session was checked by the caller.
 */
import { createReadStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { DataExportError, type DataExport } from "../store/data-export.ts";
import { json } from "./static.ts";

export interface DataExportContext {
	data: DataExport;
	audit: (note: string) => void;
	postOriginAllowed: (req: IncomingMessage) => boolean;
}

export async function handleDataExportFile(ctx: DataExportContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
	if (req.method === "POST") return make(ctx, req, res);
	if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "method not allowed" });
	const file = ctx.data.ready();
	if (file === undefined || new URL(req.url ?? "/", "http://localhost").searchParams.get("id") !== file.id) return json(res, 404, { error: "there is no file: export your data first" });
	res.writeHead(200, {
		"Content-Type": "application/octet-stream",
		"Content-Length": file.size,
		"Content-Disposition": `attachment; filename="${file.name}"`,
		"Cache-Control": "no-store",
	});
	if (req.method === "HEAD") {
		res.end();
		return;
	}
	try {
		await pipeline(createReadStream(file.path), res);
	} catch (error) {
		// The browser went away or the read failed: the file stays for another try.
		console.warn(`[export] the download did not complete: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
		return;
	}
	await ctx.data.discard(file);
}

async function make(ctx: DataExportContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
	if (!ctx.postOriginAllowed(req)) return json(res, 403, { error: "cross-origin request refused" });
	try {
		const { code, id, size, files, skipped } = await ctx.data.build();
		ctx.audit(`owner exported all data (${files} files, ${size} bytes)`);
		console.log(`[export] file made: ${files} files, ${size} bytes; ${skipped} links or sockets left out`);
		return json(res, 200, { code, id, size });
	} catch (error) {
		console.error("[export] the file could not be made:", error);
		return json(res, error instanceof DataExportError ? error.status : 500, { error: (error as Error).message });
	}
}
