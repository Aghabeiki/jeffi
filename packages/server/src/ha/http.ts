/**
 * `GET /api/ha/camera/:entityId[?snap=<id>]` (the still an `ha_camera_snapshot` call captured, while it is kept, else
 * the live JPEG) and `POST /api/ha/undo/:id` (put back what an `ha_config` call changed). Both are for a signed-in
 * person (session cookie on :7420, the Supervisor's identity on Ingress); the camera is checked against the person's
 * areas and domains (a kept still only for the camera in the path), the undo against who made the change.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ActorView } from "@jeffi/shared/protocol";
import { json } from "../api/static.ts";
import { originAllowed } from "../auth/http.ts";
import type { IngressAuth } from "../auth/ingress.ts";
import type { OriginPolicy } from "../auth/origins.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import { HaUndoError } from "./undo.ts";
import { mayUseEntity } from "./scope.ts";

const CAMERA_ROUTE = "/api/ha/camera/";
const UNDO_ROUTE = "/api/ha/undo/";
const CAMERA_ID = /^camera\.[a-z0-9_]+$/;
const UNDO_ID = /^ha-undo-[0-9a-f]{12}$/;
const SNAP_ID = /^[0-9a-f]{16}$/;

export interface HaHttpContext {
	runtime: AgentRuntime;
	origins: OriginPolicy;
	/** Set on the Ingress listener. */
	ingress: IngressAuth | undefined;
}

const IMAGE_TYPE = /^\s*image\/(?:jpeg|png|webp|gif|avif)\s*(?:;|$)/i;

/** Handle the request when it is one of the two Home Assistant routes; false otherwise. */
export async function handleHaHttp(ctx: HaHttpContext, req: IncomingMessage, res: ServerResponse, url: URL, actor: ActorView): Promise<boolean> {
	const { pathname } = url;
	if (pathname.startsWith(CAMERA_ROUTE)) await camera(ctx, req, res, pathname.slice(CAMERA_ROUTE.length), url.searchParams.get("snap"), actor);
	else if (pathname.startsWith(UNDO_ROUTE)) await undo(ctx, req, res, pathname.slice(UNDO_ROUTE.length), actor);
	else return false;
	return true;
}

function decoded(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		return "";
	}
}

async function camera(ctx: HaHttpContext, req: IncomingMessage, res: ServerResponse, raw: string, snap: string | null, actor: ActorView): Promise<void> {
	if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
	const entityId = decoded(raw);
	if (!CAMERA_ID.test(entityId)) return json(res, 404, { error: "not a camera" });
	if (!mayUseEntity(actor, ctx.runtime.ha, entityId)) return json(res, 403, { error: "this camera is not available to your account" });
	try {
		const kept = snap !== null && SNAP_ID.test(snap) ? ctx.runtime.ha.cachedCamera(entityId, snap) : undefined;
		const { bytes, contentType } = kept ?? (await ctx.runtime.ha.fetchCameraJpeg(entityId));
		// What Core sent, when it is an image (a camera may serve PNG or WebP); anything else is served as the JPEG the tool names.
		const type = IMAGE_TYPE.test(contentType) ? contentType.split(";")[0]!.trim().toLowerCase() : "image/jpeg";
		res.writeHead(200, { "Content-Type": type, "Content-Length": bytes.length, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
		res.end(bytes);
	} catch (error) {
		json(res, 502, { error: `Home Assistant gave no picture: ${(error as Error).message}` });
	}
}

async function undo(ctx: HaHttpContext, req: IncomingMessage, res: ServerResponse, raw: string, actor: ActorView): Promise<void> {
	if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
	const sameOrigin = ctx.ingress === undefined ? originAllowed(req, true, ctx.origins) : ctx.ingress.originAllowed(req, true);
	if (!sameOrigin) return json(res, 403, { error: "cross-origin request refused" });
	if (String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return json(res, 415, { error: "send JSON (Content-Type: application/json)" });
	const id = decoded(raw);
	if (!UNDO_ID.test(id)) return json(res, 404, { error: "no such change" });
	try {
		const done = await ctx.runtime.haUndo.undo(id, ctx.runtime.ha, actor);
		json(res, 200, { ok: true, id: done.id, summary: done.summary });
	} catch (error) {
		if (error instanceof HaUndoError) return json(res, error.status, { error: error.message, undone: error.undone });
		throw error;
	}
}
