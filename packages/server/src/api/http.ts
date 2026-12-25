/**
 * The HTTP routes of both listeners: the direct one (:7420, session cookies) and the Home Assistant Ingress one
 * (:7422, identity from the Supervisor's headers). `server.ts` owns the sockets; this module owns which URL goes where.
 *
 * `/api/mcp/oauth/*` (src/mcp/oauth-http.ts) is plugged in through `HttpDeps.mcpOAuth` and is offered the request on
 * BOTH listeners, because the browser comes back from the provider to whichever address the person started on. On the
 * direct listener it runs before the session gate, since the cookie is `SameSite=Strict` and a redirect from the
 * provider does not carry it: the handler authenticates the request itself. On the Ingress listener it is handed the
 * identity the Supervisor vouched for.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { ATTACHMENTS_PATH, PROTOCOL_VERSION, type ServerFrame } from "@jeffi/shared/protocol";
import type { AppletHaRoutes } from "../applets/ha-http.ts";
import type { Actor } from "../auth/store.ts";
import type { HaOAuthHandler } from "../auth/ha-oauth.ts";
import type { AuthHttp } from "../auth/http.ts";
import type { IngressAuth } from "../auth/ingress.ts";
import type { OriginPolicy } from "../auth/origins.ts";
import { handleBrowserHttp } from "../browser/api.ts";
import { GENERAL_SECTION } from "../config/general.ts";
import { sendLogs } from "../diagnostics/files.ts";
import { handleAssist } from "../ha/assist.ts";
import { handleHaHttp } from "../ha/http.ts";
import { handleHaPing } from "../ha/integration.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import type { NotifyService } from "../notify/index.ts";
import type { DataExport } from "../store/data-export.ts";
import type { DataImport } from "../store/data-import.ts";
import type { AttachmentStaging } from "./attachments.ts";
import { handleAttachments } from "./attachments-http.ts";
import { handleDataExportFile } from "./data-export-file.ts";
import { handleDataImportFile } from "./data-import-file.ts";
import { handleSettingsFile, mainPostOrigin } from "./settings-file.ts";
import { json, serveStatic } from "./static.ts";

const MCP_OAUTH_PREFIX = "/api/mcp/oauth/";

export interface HttpDeps {
	runtime: AgentRuntime;
	/** The applet routes of the Jeffi integration. */
	appletsHa: AppletHaRoutes;
	notify: NotifyService | undefined;
	auth: AuthHttp;
	haOAuth: HaOAuthHandler;
	origins: OriginPolicy;
	webDist: string;
	version: string;
	startedAt: number;
	/** The "Export your data" file (src/store/data-export.ts). */
	dataExport: DataExport;
	/** "Import your data" (src/store/data-import.ts), and the restart that puts an import in place. */
	dataImport: DataImport;
	restart: () => void;
	/** Uploaded files waiting to be sent. */
	attachments: AttachmentStaging;
	/** May this person open this chat? */
	mayOpen(actor: Actor, conversationId: number): Promise<boolean>;
	/** To every admin socket. */
	broadcast(frame: ServerFrame): void;
	/** Whether the model is usable now (also remembered by the server for its own frames). */
	modelReady(): Promise<boolean>;
	/** `/api/mcp/oauth/*`: true once the handler replied. `who` is set on the Ingress listener only. */
	mcpOAuth?: (req: IncomingMessage, res: ServerResponse, url: URL, who: { ingress: IngressAuth; actor: Actor } | undefined) => Promise<boolean>;
}

/** The request handler of a listener: `ingress` is set for the Ingress one. */
export function createHttpHandler(deps: HttpDeps): (req: IncomingMessage, res: ServerResponse, ingress?: IngressAuth) => Promise<void> {
	return (req, res, ingress) => (ingress === undefined ? handleDirect(deps, req, res) : handleIngress(deps, req, res, ingress));
}

/** Headers and routes both listeners share; false when the request was not answered here. */
async function handleCommon(deps: HttpDeps, res: ServerResponse, req: IncomingMessage, url: URL): Promise<boolean> {
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Referrer-Policy", "no-referrer");
	if (url.pathname !== "/api/health") return false;
	if (req.method !== "GET" && req.method !== "HEAD") json(res, 405, { error: "method not allowed" });
	else {
		json(res, 200, {
			ok: true,
			name: deps.runtime.settings.value(GENERAL_SECTION).name,
			version: deps.version,
			protocol: PROTOCOL_VERSION,
			modelReady: await deps.modelReady(),
			uptimeMs: Date.now() - deps.startedAt,
		});
	}
	return true;
}

async function handleDirect(deps: HttpDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
	const url = new URL(req.url ?? "/", "http://localhost");
	if (await handleCommon(deps, res, req, url)) return;
	// Assist authenticates with its own write-only token (src/ha/assist.ts), never a session.
	if (await handleAssist({ runtime: deps.runtime, notifier: deps.notify?.notifier }, req, res, url.pathname)) return;
	// The Jeffi integration checks its token here (src/ha/integration.ts); not offered on Ingress.
	if (handleHaPing(deps.runtime, req, res, url.pathname)) return;
	// The integration's applet routes (src/applets/ha-http.ts), with the same token; not offered on Ingress either.
	if (await deps.appletsHa.handle(req, res, url)) return;
	// Sign in through Home Assistant (src/auth/ha-oauth.ts), then create the first admin, log in and out (src/auth/http.ts).
	if (url.pathname.startsWith("/api/auth/ha/") && (await deps.haOAuth.handle(req, res, url.pathname.slice("/api/auth/".length)))) return;
	if (await deps.auth.handle(req, res, url.pathname)) return;
	// Sign-in to a remote MCP server (src/mcp/oauth-http.ts): its own nonce cookie, not the Strict session cookie.
	if (url.pathname.startsWith(MCP_OAUTH_PREFIX) && deps.mcpOAuth !== undefined && (await deps.mcpOAuth(req, res, url, undefined))) return;
	if (url.pathname.startsWith("/api/")) {
		const actor = deps.auth.authenticate(req)?.actor;
		if (actor === undefined) return json(res, 401, { error: "unauthorized" });
		return handleApi(deps, req, res, url, actor);
	}
	return staticOrRefuse(deps, req, res, url);
}

/** The Supervisor's Ingress listener (:7422): identity from `X-Remote-User-*`, no cookies, no password login. */
async function handleIngress(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, ingress: IngressAuth): Promise<void> {
	const url = new URL(req.url ?? "/", "http://localhost");
	if (await handleCommon(deps, res, req, url)) return;
	// Static files carry no person's data: only the API and sockets need (and create) the account.
	if (!url.pathname.startsWith("/api/")) return staticOrRefuse(deps, req, res, url);
	const identity = await ingress.resolve(req);
	if ("status" in identity) return json(res, identity.status, { error: identity.error });
	const { actor } = identity;
	if (url.pathname.startsWith("/api/auth/")) return ingress.handleAuth(req, res, url.pathname, actor);
	if (url.pathname.startsWith(MCP_OAUTH_PREFIX) && deps.mcpOAuth !== undefined && (await deps.mcpOAuth(req, res, url, { ingress, actor }))) return;
	return handleApi(deps, req, res, url, actor, ingress);
}

function staticOrRefuse(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, url: URL): void {
	if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "method not allowed" });
	return serveStatic(deps.webDist, url.pathname, res);
}

/** An `/api/*` route for a signed-in person: settings files are the admin's; the rest of the routes are the browser's. */
async function handleApi(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, url: URL, actor: Actor, ingress?: IngressAuth): Promise<void> {
	const { runtime, notify, origins } = deps;
	const postOriginAllowed = (r: IncomingMessage) => (ingress === undefined ? mainPostOrigin(origins)(r) : ingress.originAllowed(r, true));
	const audit = (note: string) => runtime.guard.audit({ kind: "approval", at: Date.now(), callId: "", conversationId: "", decision: "allow_once", note });
	if (url.pathname === ATTACHMENTS_PATH || url.pathname.startsWith(`${ATTACHMENTS_PATH}/`)) {
		return handleAttachments({ runtime, staging: deps.attachments, mayOpen: deps.mayOpen, originAllowed: postOriginAllowed }, req, res, url, actor);
	}
	if (url.pathname === "/api/data-export/file") {
		if (actor.role !== "admin") return json(res, 403, { error: "only an admin can export all data" });
		return handleDataExportFile({ data: deps.dataExport, audit, postOriginAllowed }, req, res);
	}
	if (url.pathname === "/api/data-import" || url.pathname.startsWith("/api/data-import/")) {
		if (actor.role !== "admin") return json(res, 403, { error: "only an admin can import data" });
		return handleDataImportFile({ data: deps.dataImport, uploader: actor, originAllowed: postOriginAllowed, restart: deps.restart }, req, res);
	}
	if (url.pathname === "/api/settings/export" || url.pathname === "/api/settings/import") {
		if (actor.role !== "admin") return json(res, 403, { error: "only an admin can export or import settings" });
		return handleSettingsFile({ runtime, notify, version: deps.version, broadcast: deps.broadcast, postOriginAllowed }, req, res, url.pathname);
	}
	if (url.pathname === "/api/diagnostics/logs") {
		if (actor.role !== "admin") return json(res, 403, { error: "only an admin can download the logs" });
		if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
		return sendLogs(runtime.config.dataDir, res);
	}
	if (url.pathname.startsWith("/api/browser/") && actor.role !== "admin") return json(res, 403, { error: "admin access required" });
	if (handleBrowserHttp(runtime.browser, req, url, res) || (await handleHaHttp({ runtime, origins, ingress }, req, res, url, actor))) return;
	return json(res, 404, { error: "not found" });
}
