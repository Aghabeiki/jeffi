/**
 * `/api/attachments` on both listeners (the caller checked the signed-in person): upload one file for a chat, drop an
 * unsent one, read one that was sent. A file is only ever served as a picture or as a plain-text download, never as a
 * page of this origin.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { ATTACHMENTS_PATH, MAX_IMAGE_BYTES } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { EntryId } from "@earendil-works/pi-durable";
import type { Actor } from "../auth/store.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import { AttachmentError, cleanName, inspectAttachment } from "./attachment-content.ts";
import { attachmentFile, type AttachmentStaging, fileAt } from "./attachments.ts";
import { json } from "./static.ts";

export interface AttachmentsContext {
	runtime: AgentRuntime;
	staging: AttachmentStaging;
	/** May this person open this chat? */
	mayOpen(actor: Actor, conversationId: number): Promise<boolean>;
	originAllowed(req: IncomingMessage): boolean;
}

const SENT_FILE = new RegExp(`^${ATTACHMENTS_PATH}/(\\d+)/(\\d+)/(\\d+)$`);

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

async function openChat(ctx: AttachmentsContext, actor: Actor, id: string) {
	const conversation = await ctx.runtime.conversation(id);
	return conversation !== undefined && (await ctx.mayOpen(actor, conversation.id as number)) ? conversation : undefined;
}

async function upload(ctx: AttachmentsContext, req: IncomingMessage, res: ServerResponse, query: URLSearchParams, actor: Actor): Promise<void> {
	const bytes = await readBody(req, MAX_IMAGE_BYTES);
	const conversation = await openChat(ctx, actor, query.get("conversationId") ?? "");
	if (conversation === undefined) return json(res, 404, { error: "unknown conversation" });
	if (bytes === undefined) return json(res, 413, { error: "The file is too large." });
	const name = cleanName(query.get("name") ?? "", (text) => ctx.runtime.guard.redact(text));
	return json(res, 200, ctx.staging.add(actor.userId, String(conversation.id), attachmentFile(name, inspectAttachment(bytes))));
}

async function download(ctx: AttachmentsContext, req: IncomingMessage, res: ServerResponse, actor: Actor, [, chat, entryId, index]: RegExpExecArray): Promise<void> {
	const conversation = await openChat(ctx, actor, chat!);
	const id = Number(entryId) as EntryId;
	const entry = conversation && (await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, BACKGROUND_CONTEXT)).items[0];
	const message = entry?.model?.[0] as UserMessage | undefined;
	const file = message?.role === "user" ? fileAt(message.content, entry!.data, Number(index)) : undefined;
	if (file === undefined) return json(res, 404, { error: "not found" });
	// An entry never changes, so its position is its version; the browser asks again each time, and access is checked again.
	const etag = `"${chat}-${entryId}-${index}"`;
	res.setHeader("ETag", etag);
	res.setHeader("Cache-Control", "private, no-cache");
	if (req.headers["if-none-match"] === etag) return void res.writeHead(304).end();
	res.writeHead(200, {
		"Content-Type": file.kind === "image" ? file.mimeType : "text/plain; charset=utf-8",
		"Content-Length": file.bytes.length,
		"Content-Disposition": `${file.kind === "image" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
		"Content-Security-Policy": "default-src 'none'; sandbox",
	});
	res.end(file.bytes);
}

export async function handleAttachments(ctx: AttachmentsContext, req: IncomingMessage, res: ServerResponse, url: URL, actor: Actor): Promise<void> {
	const sent = SENT_FILE.exec(url.pathname);
	if (req.method === "GET" && sent !== null) return download(ctx, req, res, actor, sent);
	const staged = url.pathname.slice(ATTACHMENTS_PATH.length + 1);
	const uploading = req.method === "POST" && url.pathname === ATTACHMENTS_PATH;
	if (!uploading && !(req.method === "DELETE" && staged !== "")) return json(res, 404, { error: "not found" });
	if (!ctx.originAllowed(req)) return json(res, 403, { error: "cross-origin request refused" });
	if (!uploading) {
		ctx.staging.remove(actor.userId, staged);
		return json(res, 200, { ok: true });
	}
	try {
		await upload(ctx, req, res, url.searchParams, actor);
	} catch (error) {
		if (!(error instanceof AttachmentError)) throw error;
		json(res, 400, { error: error.message });
	}
}
