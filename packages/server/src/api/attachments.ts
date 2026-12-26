/**
 * Files attached to chat messages (packages/shared/src/attachments-protocol.ts).
 *
 * A sent file lives in one place: inside the user message that brought it, in agent.sqlite. Deleting the chat, the
 * data export and import, a fork, the inbox of queued messages, compaction and a restart therefore treat it as part of
 * that message. A picture is an image block; a text file is a text block fenced as data from outside. The entry's (or
 * queued input's) `data.attachments` says which block is which file, so the typed text stays apart.
 *
 * An uploaded file that is not sent yet is held in memory only: it belongs to one person and one chat, is dropped after
 * an hour or when newer uploads need the room, and a restart forgets it. Nothing here refuses an upload for lack of
 * room: a reload forgets the chips but not their files, so the oldest waiting file gives way instead.
 */
import { randomUUID } from "node:crypto";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { type Attachment, MAX_ATTACHMENTS, MAX_TEXT_TOTAL_BYTES, type UploadedAttachment } from "@jeffi/shared/protocol";
import { wrapUntrusted } from "../guard/untrusted.ts";
import { AttachmentError, type Inspected } from "./attachment-content.ts";

export const STAGED_MS = 60 * 60 * 1000;
export const MAX_STAGED_PER_PERSON = 2 * MAX_ATTACHMENTS;
export const MAX_STAGED_BYTES = 64 * 1024 * 1024;

export type StoredAttachment = Attachment & { block: number };
type Block = TextContent | ImageContent;
export type AttachmentFile = Attachment & { mimeType: string; bytes: Buffer };

type Staged = { meta: UploadedAttachment; file: AttachmentFile; userId: number; conversationId: string; at: number };

export class AttachmentStaging {
	readonly #now: () => number;
	readonly #staged = new Map<string, Staged>();

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	add(userId: number, conversationId: string, file: AttachmentFile): UploadedAttachment {
		this.#sweep();
		const mine = [...this.#staged.values()].filter((s) => s.userId === userId);
		if (mine.length >= MAX_STAGED_PER_PERSON) this.#staged.delete(mine[0]!.meta.id);
		let held = [...this.#staged.values()].reduce((sum, s) => sum + s.file.bytes.length, 0) + file.bytes.length;
		// A Map keeps insertion order: the oldest goes first.
		for (const [id, old] of this.#staged) {
			if (held <= MAX_STAGED_BYTES) break;
			this.#staged.delete(id);
			held -= old.file.bytes.length;
		}
		const { mimeType: _mimeType, bytes: _bytes, ...about } = file;
		const meta = { id: randomUUID(), ...about };
		this.#staged.set(meta.id, { meta, file, userId, conversationId, at: this.#now() });
		return meta;
	}

	remove(userId: number, id: string): void {
		if (this.#staged.get(id)?.userId === userId) this.#staged.delete(id);
	}

	/** The files of a submit, all of them this person's and this chat's, or an error. */
	take(userId: number, conversationId: string, ids: unknown): { id: string; file: AttachmentFile }[] {
		this.#sweep();
		if (ids === undefined) return [];
		if (!Array.isArray(ids) || ids.length > MAX_ATTACHMENTS || new Set(ids).size !== ids.length) throw new AttachmentError(`A message can have at most ${MAX_ATTACHMENTS} files.`);
		const files = ids.map((id) => {
			const found = this.#staged.get(String(id));
			if (found === undefined || found.userId !== userId || found.conversationId !== conversationId) {
				throw new AttachmentError("An attachment is no longer on the server. Discard this message and attach the file again.");
			}
			return { id: found.meta.id, file: found.file };
		});
		if (files.reduce((sum, { file }) => sum + (file.kind === "text" ? file.size : 0), 0) > MAX_TEXT_TOTAL_BYTES) {
			throw new AttachmentError(`The text files of one message can be at most ${MAX_TEXT_TOTAL_BYTES / 1024} KB together.`);
		}
		return files;
	}

	/** The message is stored: its files now live there. */
	used(files: readonly { id: string }[]): void {
		for (const { id } of files) this.#staged.delete(id);
	}

	#sweep(): void {
		const oldest = this.#now() - STAGED_MS;
		for (const [id, staged] of this.#staged) if (staged.at < oldest) this.#staged.delete(id);
	}
}

/** The message a submit stores: the typed text (if any), then one block per file. */
export function messageContent(text: string, files: readonly AttachmentFile[]): { content: string | Block[]; attachments: StoredAttachment[] } {
	if (files.length === 0) return { content: text, attachments: [] };
	const content: Block[] = text.trim() === "" ? [] : [{ type: "text", text }];
	const attachments = files.map(({ mimeType, bytes, ...about }) => {
		const block = content.length;
		content.push(
			about.kind === "image"
				? { type: "image", data: bytes.toString("base64"), mimeType }
				: { type: "text", text: wrapUntrusted("attachment", bytes.toString("utf8"), { name: about.name }) },
		);
		return { ...about, block };
	});
	return { content, attachments };
}

function storedIn(data: unknown): StoredAttachment[] {
	const list = (data as { attachments?: unknown } | null | undefined)?.attachments;
	return Array.isArray(list) ? (list as StoredAttachment[]) : [];
}

/** The files a stored message has, as clients see them. */
export function attachmentsOf(data: unknown): Attachment[] {
	return storedIn(data).map(({ block: _block, ...about }) => about);
}

/** In a private copy of a household chat: this message is not the owner's. Its first block is a note that tells the model so. */
export type Background = { /** Who wrote it (absent: a summary or a handoff). */ from?: string };

export function backgroundOf(data: unknown): Background | undefined {
	return (data as { background?: Background } | null | undefined)?.background;
}

/** `content` and `data` of a stored message with `note` in front of it, which `typedContent` leaves out again. */
export function asBackground(content: string | readonly Block[], data: unknown, note: string, background: Background): { content: Block[]; data: Record<string, unknown> } {
	const attachments = storedIn(data).map((a) => ({ ...a, block: a.block + 1 }));
	return {
		content: [{ type: "text", text: `${note}\n\n` }, ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content)],
		data: { ...(data as Record<string, unknown> | undefined), ...(attachments.length === 0 ? {} : { attachments }), background },
	};
}

/** A stored message's content without its files and its background note: what the person typed. */
export function typedContent(content: string | readonly Block[], data: unknown): string | readonly Block[] {
	const hidden = new Set(storedIn(data).map((a) => a.block));
	if (backgroundOf(data) !== undefined) hidden.add(0);
	return typeof content === "string" || hidden.size === 0 ? content : content.filter((_, i) => !hidden.has(i));
}

/** The file at `index` of a stored message, read out of it again. */
export function fileAt(content: string | readonly Block[], data: unknown, index: number): AttachmentFile | undefined {
	const stored = storedIn(data)[index];
	const block = typeof content === "string" || stored === undefined ? undefined : content[stored.block];
	if (stored === undefined || block === undefined) return undefined;
	const { block: _block, ...about } = stored;
	if (block.type === "image") return { ...about, mimeType: block.mimeType, bytes: Buffer.from(block.data, "base64") };
	// Between the fence's first and last line (a fence tag inside the file stays defused).
	const body = block.text.slice(block.text.indexOf("\n") + 1, block.text.lastIndexOf("\n"));
	return { ...about, mimeType: "text/plain", bytes: Buffer.from(body) };
}

export const attachmentFile = (name: string, inspected: Inspected): AttachmentFile => ({
	kind: inspected.kind,
	name,
	size: inspected.bytes.length,
	mimeType: inspected.mimeType,
	bytes: inspected.bytes,
	...(inspected.kind === "image" ? { width: inspected.width, height: inspected.height } : {}),
});
