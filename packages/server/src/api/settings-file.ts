/** `GET /api/settings/export` and `POST /api/settings/import` (src/api/export-api.ts): the admin's session was checked by the caller. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { type ServerFrame, SETTINGS_SECTION_IDS } from "@jeffi/shared/protocol";
import { originAllowed } from "../auth/http.ts";
import type { OriginPolicy } from "../auth/origins.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import { mcpView } from "../mcp/api.ts";
import { IMPORT_MAX_BYTES } from "../store/export.ts";
import type { NotifyService } from "../notify/index.ts";
import { buildExport, ExportApiError, importSettings } from "./export-api.ts";
import { getSettingsView } from "./settings-sections.ts";
import { json } from "./static.ts";

export interface SettingsFileContext {
	runtime: AgentRuntime;
	notify: NotifyService | undefined;
	version: string;
	broadcast: (frame: ServerFrame) => void;
	/** Whether a POST comes from the server's own page (the main listener's origin policy, or the Ingress host check). */
	postOriginAllowed: (req: IncomingMessage) => boolean;
}

export async function handleSettingsFile(ctx: SettingsFileContext, req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
	const { runtime, notify } = ctx;
	try {
		if (pathname === "/api/settings/export") {
			if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
			const file = buildExport(runtime, ctx.version);
			const day = new Date().toISOString().slice(0, 10);
			res.writeHead(200, {
				"Content-Type": "application/json; charset=utf-8",
				"Content-Disposition": `attachment; filename="jeffi-settings-${day}.json"`,
				"Cache-Control": "no-store",
			});
			res.end(`${JSON.stringify(file, null, 2)}\n`);
			return;
		}
		if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
		if (!ctx.postOriginAllowed(req)) return json(res, 403, { error: "cross-origin request refused" });
		if (String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return json(res, 415, { error: "send JSON (Content-Type: application/json)" });
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of req) {
			size += (chunk as Buffer).length;
			if (size > IMPORT_MAX_BYTES) return json(res, 413, { error: "the file is too large" });
			chunks.push(chunk as Buffer);
		}
		let body: unknown;
		try {
			body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		} catch {
			return json(res, 400, { error: "the body is not valid JSON" });
		}
		if (body === null || typeof body !== "object" || Array.isArray(body) || !("document" in body)) return json(res, 400, { error: "send { document, dryRun? }" });
		const { document, dryRun } = body as { document: unknown; dryRun?: unknown };
		const result = await importSettings(runtime, document, {
			dryRun: dryRun !== false,
			refreshViews: async () => {
				const frames: ServerFrame[] = [{ type: "mcp_view", view: await mcpView(runtime) }, { type: "models", models: await runtime.modelSetup.view() }];
				for (const frame of frames) ctx.broadcast(frame);
				// Every settings screen refreshes from the generic RPC.
				for (const id of SETTINGS_SECTION_IDS) ctx.broadcast({ type: "settings_view", view: await getSettingsView({ runtime, ...(notify === undefined ? {} : { notify }) }, id) });
			},
		});
		return json(res, 200, result);
	} catch (error) {
		if (error instanceof ExportApiError) return json(res, error.status, { error: error.message });
		console.error("settings export/import failed:", error);
		return json(res, 500, { error: "the request failed" });
	}
}

/** The POST origin rule of the main listener. */
export const mainPostOrigin = (origins: OriginPolicy) => (req: IncomingMessage) => originAllowed(req, true, origins);
