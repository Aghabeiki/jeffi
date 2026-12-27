/**
 * The agent's long-term memory: short entries in `<data>/jeffi.sqlite` (table `memory`, src/store/migrations.ts),
 * modelled on a coding agent's memory. Each entry has a kind (owner, feedback, fact, reference, note, incident, episode),
 * a one-line title, a markdown body (capped), optional subjects (host names, user@address targets, inventory device
 * names, service names), who wrote it and a status:
 *
 *   active      trusted: in the prompt's memory index, returned by memory_search
 *   unverified  written by an unattended run; never in the index, returned fenced as untrusted data,
 *               listed in the owner's review queue (src/memory/quarantine.ts) until kept (active) or discarded (deleted)
 *   archived    forgotten (memory_forget, or the owner); kept for the owner to restore or delete
 *
 * `note` entries (at most one active per host, up to 32 KB), `incident` entries (a structured `meta`) and `episode` entries
 * share the table.
 * Episodes (EpisodeMemoryPort: title = hint, body = summary, `meta` = EpisodeMeta) are a primary chat's milestones, private
 * to their conversation and, for a member, to `owner_user_id`. Every general method sees only `GENERAL` rows, so episodes
 * never reach memory_search, the prompt's index, counts or Settings → Memory; episode methods see only their own scope.
 *
 * Full-text search uses SQLite FTS5 (`memory_fts`, kept in step by this class in the same transaction as each write,
 * keyed by the table's integer `seq`) when the build has it, and substring matching otherwise. The FTS table is created
 * here, not in the migration, so a build without FTS5 still starts.
 *
 * Never secrets: every write (agent, owner, import, episode) is refused when the title, body, meta or a subject looks
 * like one (the guard's redaction changes it), so an export holds none by construction.
 */
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
	EpisodeLandmark,
	MemoryCounts,
	MemoryEntryView,
	MemoryFields,
	MemoryKind,
	MemorySource,
	MemoryStatus,
} from "@jeffi/shared/protocol";
import { redactText } from "../guard/redact.ts";
import { SettingsDb, transaction } from "../store/db.ts";
import { type EpisodeMemoryPort, type EpisodeStoreContext, getEpisodeRow, listEpisodeRows, saveEpisodeRow, searchEpisodeRows, updateEpisodeRow } from "./episodes-store.ts";
import {
	cleanMemoryFields,
	ftsExtra,
	ftsQuery,
	MAX_NOTE_BYTES,
	MEMORY_INDEX_BYTES,
	MEMORY_LIMITS,
	MemoryError,
	type MemoryRow as Row,
	metaText,
	noteIdentity,
	parseMeta,
	parseSubjects,
	queryWords,
	renderPromptIndex,
	SECRET_REFUSAL,
	toEntry,
} from "./memory-fields.ts";

export { ftsQuery, MAX_NOTE_BYTES, MEMORY_INDEX_BYTES, MEMORY_LIMITS, MemoryError, noteIdentity };

const DAY = 86_400_000;
/** Common words of English: two titles sharing them say nothing about each other. Shorter words never count. */
const COMMON_WORDS: ReadonlySet<string> = new Set("about after all also and any are been before but can did does for from had has have how into its more never new not now only our out over should than that the their then there these they this use very was were what when where which who why will with without you your always".split(" "));

/** The meaningful words of a title, without the endings that `restart`, `restarts` and `restarting` differ by. */
const titleWords = (title: string): Set<string> =>
	new Set(title.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => w.length >= 3 && !COMMON_WORDS.has(w)).map((w) => w.replace(/(?<=...)(?:ing|ed)$|(?<=..[^s])s$/, "")));

/** The words two titles share, when they are enough: two of them and half of the shorter title's, or all of a one-word title. */
function sharedWords(words: ReadonlySet<string>, other: ReadonlySet<string>): number {
	const shared = [...words].filter((w) => other.has(w)).length;
	const shorter = Math.min(words.size, other.size);
	return shared >= Math.min(2, shorter) && shared * 2 >= shorter ? shared : 0;
}

/** Rows every general method sees: admin/system memory that is not a timeline episode. */
const GENERAL = "owner_user_id IS NULL AND kind != 'episode'";

export type MemoryEntry = MemoryEntryView;

export interface MemoryQuery {
	query?: string;
	kind?: MemoryKind;
	subject?: string;
	/** Default: active and unverified. */
	statuses?: readonly MemoryStatus[];
	limit?: number;
}

export function newMemoryId(): string {
	return `m-${randomBytes(4).toString("hex")}`;
}

const MEMORY_ID = /^(?:m|inc)-[a-z0-9-]{1,40}$/;

export class MemoryStore implements EpisodeMemoryPort {
	/** The handle this store opened itself (no `db` option); undefined when the shared connection was injected. */
	readonly #handle: SettingsDb | undefined;
	readonly #db: DatabaseSync;
	readonly #looksSecret: (text: string) => boolean;
	readonly #listeners = new Set<() => void>();
	/** Whether the FTS5 index exists (false: substring search). */
	readonly fullText: boolean;
	#revision = 1;

	/** `looksSecret`: the guard's check (known secrets too; the built-in redaction patterns always apply). `fullText: false` (tests): substring matching, as on a build without FTS5. */
	constructor(options: { dataDir: string; db?: DatabaseSync; looksSecret?: (text: string) => boolean; fullText?: boolean }) {
		this.#handle = options.db === undefined ? SettingsDb.open(options.dataDir) : undefined;
		this.#db = options.db ?? this.#handle!.db;
		this.#looksSecret = (text) => redactText(text) !== text || (options.looksSecret?.(text) ?? false);
		this.fullText = options.fullText === false ? false : this.#ensureFts();
	}

	#ensureFts(): boolean {
		try {
			const exists = this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_fts'").get() !== undefined;
			if (!exists) {
				this.#db.exec("CREATE VIRTUAL TABLE memory_fts USING fts5(title, body, subjects, tokenize = 'unicode61 remove_diacritics 2')");
			}
			// Clean FTS rows immediately on ON DELETE CASCADE (e.g. account deletion) and direct SQL deletes.
			this.#db.exec("CREATE TEMP TRIGGER IF NOT EXISTS memory_fts_ad AFTER DELETE ON memory BEGIN DELETE FROM memory_fts WHERE rowid = old.seq; END");
			const { a, b, drift } = this.#db
				.prepare(
					"SELECT (SELECT count(*) FROM memory) AS a, (SELECT count(*) FROM memory_fts) AS b, EXISTS (SELECT 1 FROM memory WHERE seq NOT IN (SELECT rowid FROM memory_fts)) AS drift",
				)
				.get() as { a: number; b: number; drift: number };
			if (!exists || Number(a) !== Number(b) || Number(drift) !== 0) {
				transaction(this.#db, () => {
					this.#db.exec("DELETE FROM memory_fts");
					for (const r of this.#db.prepare("SELECT seq, kind, title, body, subjects, meta FROM memory").all() as Row[]) {
						this.#ftsPut(r.seq, r.title, r.body, parseSubjects(r.subjects), ftsExtra(r.kind, parseMeta(r.meta)));
					}
				});
			}
			return true;
		} catch {
			return false;
		}
	}

	#ftsPut(seq: number, title: string, body: string, subjects: readonly string[], extra: string): void {
		if (!this.fullText && this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_fts'").get() === undefined) return;
		this.#db
			.prepare("INSERT INTO memory_fts (rowid, title, body, subjects) VALUES (?, ?, ?, ?)")
			.run(seq, title, extra === "" ? body : `${body}\n${extra}`, subjects.join(" "));
	}

	#ftsDelete(seq: number): void {
		if (!this.fullText) return;
		this.#db.prepare("DELETE FROM memory_fts WHERE rowid = ?").run(seq);
	}

	#ftsReplace(seq: number, title: string, body: string, subjects: readonly string[], extra: string): void {
		if (!this.fullText) return;
		this.#ftsDelete(seq);
		this.#ftsPut(seq, title, body, subjects, extra);
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	revision(): number {
		return this.#revision;
	}

	#emit(): void {
		this.#revision++;
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				console.error("memory listener failed:", error);
			}
		}
	}

	/** Validate and normalize what is written; throws a MemoryError naming the problem. Episodes are written only by saveEpisode. */
	check(fields: MemoryFields): MemoryFields {
		if (fields.kind === "episode") throw new MemoryError("episodes are kept by the conversation timeline, not saved as memory entries");
		return this.#clean(fields);
	}

	#clean(fields: MemoryFields): MemoryFields {
		return cleanMemoryFields(fields, (...texts) => this.#refuseSecret(...texts));
	}

	/** Refuse a write any of whose texts looks like a secret (the guard's redaction changes it). */
	#refuseSecret(...texts: string[]): void {
		if (texts.some((t) => this.#looksSecret(t))) throw new MemoryError(SECRET_REFUSAL);
	}

	#row(id: string): Row | undefined {
		return this.#db.prepare(`SELECT * FROM memory WHERE id = ? AND ${GENERAL}`).get(id) as Row | undefined;
	}

	get(id: string): MemoryEntry | undefined {
		const row = this.#row(String(id));
		return row === undefined ? undefined : toEntry(row);
	}

	/** The active `'note'` entry for the canonical host identity (undefined when the host has none). */
	readNote(host: string): MemoryEntry | undefined {
		const row = this.#db
			.prepare(
				`SELECT * FROM memory WHERE ${GENERAL} AND kind = 'note' AND status = 'active' AND EXISTS (SELECT 1 FROM json_each(memory.subjects) WHERE json_each.value = ?) ORDER BY updated_at DESC, seq DESC LIMIT 1`,
			)
			.get(noteIdentity(host)) as Row | undefined;
		return row === undefined ? undefined : toEntry(row);
	}

	/**
	 * The host's note: with an active status (the default) an existing active note for the host is updated in place; an
	 * unattended write (`status: "unverified"`) always becomes its own unverified entry for the owner to review.
	 */
	upsertNote(
		host: string,
		body: string,
		options: {
			source: MemorySource;
			status?: "active" | "unverified";
			conversationId?: string;
			reason?: string;
			maxBytes?: number;
			now?: number;
		},
	): MemoryEntry {
		const identity = noteIdentity(host);
		const now = options.now ?? Date.now();
		const text = String(body ?? "").replace(/\r\n/g, "\n").trim();
		if (text === "") throw new MemoryError("the note is empty");
		const maxBytes = options.maxBytes ?? MAX_NOTE_BYTES;
		const bytes = Buffer.byteLength(text, "utf8");
		if (bytes > maxBytes) throw new MemoryError(`the note is ${bytes} bytes; at most ${maxBytes}. Condense it`);
		this.#refuseSecret(text);
		const existing = this.readNote(identity);
		if (existing !== undefined && (options.status ?? "active") !== "unverified") {
			return this.update(existing.id, { body: text }, { now, ...(options.conversationId === undefined ? {} : { conversationId: options.conversationId }) });
		}
		return this.create(
			{
				kind: "note",
				title: `Notes: ${identity}`.slice(0, MEMORY_LIMITS.titleMax),
				body: text,
				subjects: [identity],
			},
			{
				source: options.source,
				status: options.status ?? "active",
				...(options.conversationId === undefined ? {} : { conversationId: options.conversationId }),
				...(options.reason === undefined ? {} : { reason: options.reason }),
				now,
			},
		).entry;
	}

	/**
	 * Append a block to the host's active `'note'` entry (or create the note when the host has none yet). When `title` is
	 * given and differs from the default `Notes: <host>` heading (and `body` does not already start with a markdown `#`
	 * heading), `### <title>` is prepended to the block so the caller's title is preserved instead of dropped. Idempotent
	 * when the active note already equals or ends with the formatted block. To rewrite/condense the whole note, pass its
	 * `id` to `update(...)` (or `upsertNote`).
	 */
	appendNote(
		host: string,
		body: string,
		options: { title?: string; source: MemorySource; conversationId?: string; maxBytes?: number; now?: number },
	): { entry: MemoryEntry; appended: boolean } {
		const identity = noteIdentity(host);
		const now = options.now ?? Date.now();
		const rawBody = String(body ?? "").replace(/\r\n/g, "\n").trim();
		if (rawBody === "") throw new MemoryError("the note is empty");
		const cleanTitle = options.title === undefined ? "" : String(options.title).replace(/\s+/g, " ").trim();
		if (cleanTitle.length > MEMORY_LIMITS.titleMax) {
			throw new MemoryError(`the title is ${cleanTitle.length} characters; at most ${MEMORY_LIMITS.titleMax}`);
		}
		const defaultTitle = `Notes: ${identity}`.slice(0, MEMORY_LIMITS.titleMax);
		const block =
			cleanTitle !== "" && cleanTitle.toLowerCase() !== defaultTitle.toLowerCase() && !rawBody.startsWith("#")
				? `### ${cleanTitle}\n${rawBody}`
				: rawBody;
		this.#refuseSecret(block);
		const maxBytes = options.maxBytes ?? MAX_NOTE_BYTES;
		const conversation = options.conversationId === undefined ? {} : { conversationId: options.conversationId };
		const existing = this.readNote(identity);
		if (existing === undefined) {
			return {
				entry: this.upsertNote(identity, block, { source: options.source, status: "active", ...conversation, maxBytes, now }),
				appended: false,
			};
		}
		if (existing.body === block || existing.body.endsWith(`\n\n${block}`)) return { entry: existing, appended: false };
		const merged = `${existing.body.replace(/\s*$/, "")}\n\n${block}`;
		const bytes = Buffer.byteLength(merged, "utf8");
		if (bytes > maxBytes) {
			throw new MemoryError(
				`the note for ${identity} would be ${bytes} bytes; at most ${maxBytes}. Read it with memory_search and pass id="${existing.id}" to memory_save to condense and rewrite it`,
			);
		}
		return { entry: this.update(existing.id, { body: merged }, { now, ...conversation }), appended: true };
	}

	/** Host identities that have an active `'note'` entry, sorted (stable for the prompt). */
	hostsWithNotes(): string[] {
		return (this.#db.prepare(`SELECT DISTINCT json_each.value AS h FROM memory, json_each(memory.subjects) WHERE ${GENERAL} AND memory.kind = 'note' AND memory.status = 'active' ORDER BY h`).all() as { h: string }[]).map((r) => String(r.h));
	}

	/** A host keeps at most one active `'note'`: refuse a write that would make a second one (another entry, or this one restored or edited into it). */
	#refuseSecondNote(kind: string, status: string, subjects: readonly string[], exceptSeq: number | undefined): void {
		if (kind !== "note" || status !== "active" || subjects[0] === undefined) return;
		const other = this.readNote(subjects[0]);
		if (other !== undefined && (exceptSeq === undefined || this.#row(other.id)?.seq !== exceptSeq)) {
			throw new MemoryError(`${subjects[0]} already has an active note (${other.id}); add to it, or archive it first`);
		}
	}

	/**
	 * Add an entry. With `id`, a second call with the same id (a rerun after a crash) returns the existing entry
	 * unchanged (`created` false).
	 */
	create(fields: MemoryFields, options: { source: MemorySource; status: "active" | "unverified" | "archived"; conversationId?: string; id?: string; now?: number; createdAt?: number; reason?: string; usedAt?: number }): { entry: MemoryEntry; created: boolean } {
		if (options.id !== undefined) {
			if (!MEMORY_ID.test(options.id)) throw new MemoryError(`"${options.id}" is not a memory id`);
			const existing = this.get(options.id);
			if (existing !== undefined) return { entry: existing, created: false };
		}
		const clean = this.check(fields);
		const now = options.now ?? Date.now();
		const id = options.id ?? newMemoryId();
		const entry = transaction(this.#db, () => {
			this.#refuseSecondNote(clean.kind, options.status, clean.subjects, undefined);
			const total = (this.#db.prepare(`SELECT count(*) AS n FROM memory WHERE ${GENERAL}`).get() as { n: number }).n;
			if (Number(total) >= MEMORY_LIMITS.maxEntries) throw new MemoryError(`memory holds ${MEMORY_LIMITS.maxEntries} entries, the most it may; update or forget old ones (the owner can delete archived ones)`);
			const r = this.#db
				.prepare("INSERT INTO memory (id, kind, title, body, subjects, source, conversation_id, status, reason, created_at, updated_at, used_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.run(id, clean.kind, clean.title, clean.body, JSON.stringify(clean.subjects), options.source, options.conversationId ?? null, options.status, options.reason ?? null, options.createdAt ?? now, now, options.usedAt ?? null, clean.meta === undefined ? null : JSON.stringify(clean.meta));
			if (this.fullText) this.#ftsPut(Number(r.lastInsertRowid), clean.title, clean.body, clean.subjects, metaText(clean.meta));
			return this.get(id)!;
		});
		this.#emit();
		return { entry, created: true };
	}

	/** Change fields of an entry (what is not given stays). `status`/`source` too when given. */
	update(id: string, patch: Partial<MemoryFields>, options: { now?: number; status?: MemoryStatus; conversationId?: string; source?: MemorySource } = {}): MemoryEntry {
		const row = this.#row(id);
		if (row === undefined) throw new MemoryError(`no memory entry ${id}`);
		const current = toEntry(row);
		const meta = patch.meta ?? current.meta;
		const clean = this.check({ kind: patch.kind ?? current.kind, title: patch.title ?? current.title, body: patch.body ?? current.body, subjects: patch.subjects ?? current.subjects, ...(meta === undefined ? {} : { meta }) });
		const now = options.now ?? Date.now();
		const status = options.status ?? current.status;
		transaction(this.#db, () => {
			this.#refuseSecondNote(clean.kind, status, clean.subjects, row.seq);
			this.#db
				.prepare("UPDATE memory SET kind = ?, title = ?, body = ?, subjects = ?, status = ?, reason = ?, source = ?, conversation_id = ?, updated_at = ?, meta = ? WHERE seq = ?")
				.run(clean.kind, clean.title, clean.body, JSON.stringify(clean.subjects), status, status === "archived" ? (row.reason ?? null) : null, options.source ?? row.source, options.conversationId ?? row.conversation_id, now, clean.meta === undefined ? null : JSON.stringify(clean.meta), row.seq);
			this.#ftsReplace(row.seq, clean.title, clean.body, clean.subjects, metaText(clean.meta));
		});
		this.#emit();
		return this.get(id)!;
	}

	#setStatus(id: string, status: MemoryStatus, reason: string | null, now: number): MemoryEntry {
		const row = this.#row(id);
		if (row === undefined) throw new MemoryError(`no memory entry ${id}`);
		this.#db.prepare("UPDATE memory SET status = ?, reason = ?, updated_at = ? WHERE seq = ?").run(status, reason, now, row.seq);
		this.#emit();
		return this.get(id)!;
	}

	archive(id: string, reason: string | undefined, now = Date.now()): MemoryEntry {
		const why = (reason ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
		if (why !== "" && this.#looksSecret(why)) throw new MemoryError("refused: the reason looks like it contains a secret");
		return this.#setStatus(id, "archived", why === "" ? null : why, now);
	}

	restore(id: string, now = Date.now()): MemoryEntry {
		const entry = this.get(id);
		if (entry === undefined) throw new MemoryError(`no memory entry ${id}`);
		if (entry.status !== "archived") throw new MemoryError(`${id} is not archived`);
		this.#refuseSecondNote(entry.kind, "active", entry.subjects, undefined);
		return this.#setStatus(id, "active", null, now);
	}

	/**
	 * An unverified entry becomes trusted (the owner kept it). An approved host note merges into the host's active note
	 * (a host keeps at most one active `'note'`): the active note is updated and the approved entry is archived as merged.
	 */
	approve(id: string, now = Date.now()): MemoryEntry {
		const entry = this.get(id);
		if (entry === undefined) throw new MemoryError(`no memory entry ${id}`);
		if (entry.status !== "unverified") throw new MemoryError(`${id} is not unverified`);
		// The merge into the host's note and the archiving of this entry stand or fall together.
		return transaction(this.#db, () => {
			if (entry.kind === "note" && entry.subjects[0] !== undefined) {
				const active = this.readNote(entry.subjects[0]);
				if (active !== undefined) {
					this.update(active.id, { body: `${active.body.replace(/\s*$/, "")}\n\n${entry.body}` }, { now });
					this.#setStatus(id, "archived", `merged into ${active.id}`, now);
					return this.get(active.id)!;
				}
			}
			return this.#setStatus(id, "active", null, now);
		});
	}

	/** Permanently. Returns false when there is no such entry. */
	remove(id: string): boolean {
		const row = this.#row(id);
		if (row === undefined) return false;
		transaction(this.#db, () => {
			this.#db.prepare("DELETE FROM memory WHERE seq = ?").run(row.seq);
			this.#ftsDelete(row.seq);
		});
		this.#emit();
		return true;
	}

	/** Matching entries, best match first (newest first without a query); `total` counts all matches. */
	search(q: MemoryQuery): { entries: MemoryEntry[]; total: number } {
		const statuses = q.statuses ?? ["active", "unverified"];
		const limit = Math.min(Math.max(Math.trunc(q.limit ?? 10), 1), 500);
		// General memory only: timeline episodes never surface through general search or Settings → Memory.
		const where: string[] = [GENERAL, `m.status IN (${statuses.map(() => "?").join(",")})`];
		const params: (string | number)[] = [...statuses];
		if (q.kind !== undefined) {
			where.push("m.kind = ?");
			params.push(q.kind);
		}
		if (q.subject !== undefined && q.subject.trim() !== "") {
			where.push("EXISTS (SELECT 1 FROM json_each(m.subjects) WHERE lower(json_each.value) = lower(?))");
			params.push(q.subject.trim());
		}
		let from = "memory m";
		let order = "max(m.updated_at, coalesce(m.used_at, 0)) DESC, m.seq DESC";
		const text = (q.query ?? "").trim();
		if (text !== "") {
			const match = this.fullText ? ftsQuery(text) : undefined;
			if (this.fullText && match !== undefined) {
				from = "memory m JOIN memory_fts f ON f.rowid = m.seq";
				where.push("memory_fts MATCH ?");
				params.push(match);
				order = "bm25(memory_fts, 5.0, 1.0, 3.0), m.updated_at DESC";
			} else {
				const words = queryWords(text);
				if (words.length === 0) return { entries: [], total: 0 };
				for (const word of words.map((w) => w.toLowerCase())) {
					where.push(
						"instr(lower(m.title || ' ' || m.body || ' ' || m.subjects || ' ' || coalesce(json_extract(m.meta, '$.what'), '') || ' ' || coalesce(json_extract(m.meta, '$.cause'), '') || ' ' || coalesce(json_extract(m.meta, '$.fix'), '') || ' ' || coalesce(json_extract(m.meta, '$.incidentStatus'), '') || ' ' || coalesce(json_extract(m.meta, '$.related'), '')), ?) > 0",
					);
					params.push(word);
				}
			}
		}
		const clause = where.join(" AND ");
		const total = Number((this.#db.prepare(`SELECT count(*) AS n FROM ${from} WHERE ${clause}`).get(...params) as { n: number }).n);
		const rows = this.#db.prepare(`SELECT m.* FROM ${from} WHERE ${clause} ORDER BY ${order} LIMIT ?`).all(...params, limit) as Row[];
		return { entries: rows.map(toEntry), total };
	}

	/** Entries whose titles really overlap (`sharedWords`), best first, for "update instead of duplicating". */
	similar(fields: { title: string; body?: string }, options: { exclude?: string; limit?: number } = {}): MemoryEntry[] {
		const limit = options.limit ?? 3;
		const words = titleWords(fields.title);
		// Newest first among equals.
		return this.all(["active", "unverified"])
			.reverse()
			.filter((e) => e.id !== options.exclude)
			.map((entry) => ({ entry, shared: sharedWords(words, titleWords(entry.title)) }))
			.filter((found) => found.shared > 0)
			.sort((a, b) => b.shared - a.shared)
			.slice(0, limit)
			.map((found) => found.entry);
	}

	/** Mark entries as used today (day granularity, so the prompt's index order does not change on every search). */
	touch(ids: readonly string[], now = Date.now()): void {
		const day = Math.floor(now / DAY) * DAY;
		const stmt = this.#db.prepare(`UPDATE memory SET used_at = ? WHERE id = ? AND ${GENERAL} AND status = 'active' AND (used_at IS NULL OR used_at < ?)`);
		for (const id of ids) stmt.run(day, id, day);
	}

	counts(): MemoryCounts {
		const out: MemoryCounts = { active: 0, unverified: 0, archived: 0 };
		for (const r of this.#db.prepare(`SELECT status, count(*) AS n FROM memory WHERE ${GENERAL} GROUP BY status`).all() as { status: MemoryStatus; n: number }[]) out[r.status] = Number(r.n);
		return out;
	}

	subjects(): string[] {
		const rows = this.#db.prepare(`SELECT DISTINCT json_each.value AS s FROM memory, json_each(memory.subjects) WHERE ${GENERAL} ORDER BY lower(json_each.value)`).all() as { s: string }[];
		return rows.map((r) => String(r.s));
	}

	/** Unverified entries (the review queue), oldest first. */
	unverified(): MemoryEntry[] {
		return (this.#db.prepare(`SELECT * FROM memory WHERE ${GENERAL} AND status = 'unverified' ORDER BY created_at, seq`).all() as Row[]).map(toEntry);
	}

	/** Every entry of these statuses, oldest first (export). */
	all(statuses: readonly MemoryStatus[] = ["active", "unverified", "archived"]): MemoryEntry[] {
		return (this.#db.prepare(`SELECT * FROM memory WHERE ${GENERAL} AND status IN (${statuses.map(() => "?").join(",")}) ORDER BY created_at, seq`).all(...statuses) as Row[]).map(toEntry);
	}

	/**
	 * The prompt's memory index: active entries only (unverified ones never reach the prompt), one line each, most
	 * recently used or updated first, cut at whole lines to `maxBytes`. Undefined when there is nothing.
	 */
	index(maxBytes = MEMORY_INDEX_BYTES): string | undefined {
		const rows = (this.#db.prepare(`SELECT * FROM memory WHERE ${GENERAL} AND status = 'active' ORDER BY max(updated_at, coalesce(used_at, 0)) DESC, seq DESC`).all() as Row[]).map(toEntry);
		return renderPromptIndex(rows, this.counts().unverified, maxBytes);
	}

	#episodeCtx(): EpisodeStoreContext<Row> {
		return {
			db: this.#db,
			fullText: this.fullText,
			error: (message) => new MemoryError(message),
			clean: (fields) => this.#clean(fields),
			toEntry,
			ftsInsert: (seq, title, body, subjects, extra) => {
				if (this.fullText) this.#ftsPut(seq, title, body, subjects, extra);
			},
			ftsReplace: (seq, title, body, subjects, extra) => this.#ftsReplace(seq, title, body, subjects, extra),
			ftsQuery,
			queryWords,
			transaction: (fn) => transaction(this.#db, fn),
		};
	}

	/** A new episode of a primary conversation (`ownerUserId`: the member whose private chat it is; undefined for admin). */
	saveEpisode(input: Parameters<EpisodeMemoryPort["saveEpisode"]>[0]): MemoryEntry {
		return saveEpisodeRow(this.#episodeCtx(), input);
	}

	/** Merge a later stretch into an episode of the same owner. */
	updateEpisode(id: string, input: Parameters<EpisodeMemoryPort["updateEpisode"]>[1]): MemoryEntry {
		return updateEpisodeRow(this.#episodeCtx(), id, input);
	}

	/** The scope's episodes, most recently updated first. */
	listEpisodes(scope: Parameters<EpisodeMemoryPort["listEpisodes"]>[0]): EpisodeLandmark[] {
		return listEpisodeRows(this.#episodeCtx(), scope);
	}

	/** The scope's episodes matching any word of `query` (hint, summary, subjects, category), best match first. */
	searchEpisodes(scope: Parameters<EpisodeMemoryPort["searchEpisodes"]>[0]): EpisodeLandmark[] {
		return searchEpisodeRows(this.#episodeCtx(), scope);
	}

	getEpisode(id: string, scope: Parameters<EpisodeMemoryPort["getEpisode"]>[1]): EpisodeLandmark | undefined {
		return getEpisodeRow(this.#episodeCtx(), id, scope);
	}

	/** Run several writes as one (all or none), e.g. an import inside the settings transaction. */
	transaction<T>(fn: () => T): T {
		return transaction(this.#db, fn);
	}

	close(): void {
		this.#handle?.close();
	}
}
