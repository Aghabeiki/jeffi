/**
 * The owner's rename and archive state of conversations, in the server's own database (`conversation_prefs` in
 * `<data>/jeffi.sqlite`, src/store/db.ts), never in pi-durable's rows: archiving hides a conversation from the main
 * list and nothing else; its transcript, tasks and audit records stay as they are. Read at every `listConversations()`.
 *
 * Separate from `jeffi.meta.archived`, which hides a conversation altogether (a rotated Assist chat).
 */
import type { DatabaseSync } from "node:sqlite";
import { SettingsDb } from "../store/db.ts";
import type { SettingsStore } from "../store/settings.ts";

export const TITLE_MAX = 120;

export type ConversationPref = { title?: string; archivedAt?: number; lockedAt?: number };

export class ConversationPrefs {
	/** The handle this store opened itself (a string dataDir); undefined when a shared SettingsStore was injected. */
	readonly #handle: SettingsDb | undefined;
	readonly #db: DatabaseSync;

	constructor(source: string | SettingsStore) {
		const attached = SettingsDb.attach(typeof source === "string" ? source : source.db);
		this.#handle = attached.handle;
		this.#db = attached.db;
	}

	get(id: string): ConversationPref | undefined {
		const row = this.#db.prepare("SELECT title, archived_at, locked_at FROM conversation_prefs WHERE conversation_id = ?").get(id) as { title: string | null; archived_at: number | null; locked_at: number | null } | undefined;
		if (row === undefined) return undefined;
		return { ...(row.title === null ? {} : { title: row.title }), ...(row.archived_at === null ? {} : { archivedAt: Number(row.archived_at) }), ...(row.locked_at === null ? {} : { lockedAt: Number(row.locked_at) }) };
	}

	/** `title` "" or null: back to the automatic title. */
	rename(id: string, title: string | null): void {
		const clean = title === null ? "" : cleanTitle(title);
		this.#update(id, (p) => {
			if (clean === "") delete p.title;
			else p.title = clean;
		});
	}

	setArchived(id: string, archived: boolean, now: number = Date.now()): void {
		this.#update(id, (p) => {
			if (archived) p.archivedAt ??= now;
			else delete p.archivedAt;
		});
	}

	/** Its person locks or unlocks it: a locked conversation can't be deleted (src/api/conversation-delete.ts). */
	setLocked(id: string, locked: boolean, now: number = Date.now()): void {
		this.#update(id, (p) => {
			if (locked) p.lockedAt ??= now;
			else delete p.lockedAt;
		});
	}

	/** The owner deleted the conversation: nothing about it stays. */
	remove(id: string): void {
		this.#db.prepare("DELETE FROM conversation_prefs WHERE conversation_id = ?").run(id);
	}

	#update(id: string, change: (p: ConversationPref) => void): void {
		const pref = { ...(this.get(id) ?? {}) };
		change(pref);
		if (pref.title === undefined && pref.archivedAt === undefined && pref.lockedAt === undefined) this.#db.prepare("DELETE FROM conversation_prefs WHERE conversation_id = ?").run(id);
		else
			this.#db
				.prepare("INSERT INTO conversation_prefs (conversation_id, title, archived_at, locked_at) VALUES (?, ?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET title = excluded.title, archived_at = excluded.archived_at, locked_at = excluded.locked_at")
				.run(id, pref.title ?? null, pref.archivedAt ?? null, pref.lockedAt ?? null);
	}

	close(): void {
		this.#handle?.close();
	}
}

/** One line, no control characters, at most TITLE_MAX characters. */
export function cleanTitle(title: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
	return title.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);
}
