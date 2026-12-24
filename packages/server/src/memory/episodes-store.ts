/**
 * Per-conversation timeline episodes inside MemoryStore (`EpisodeMemoryPort`), isolated from general memory (`GENERAL`).
 * Keeps pure validation, landmark conversion and SQL queries out of `memory-store.ts` without importing `node:sqlite` directly.
 */
import { randomBytes } from "node:crypto";
import type { EpisodeCategory, EpisodeLandmark, EpisodeMeta, MemoryEntryView, MemoryFields } from "@jeffi/shared/protocol";
import { EPISODE_CATEGORIES } from "@jeffi/shared/protocol";

/** Narrow port `EpisodeService` uses to persist and query per-conversation episodes in `MemoryStore`. */
export interface EpisodeMemoryPort {
	saveEpisode(input: { conversationId: string; ownerUserId: number | undefined; category: EpisodeCategory; hint: string; summary: string; subjects: string[]; firstEntryId: number; lastEntryId: number; now?: number }): MemoryEntryView;
	updateEpisode(
		id: string,
		input: {
			conversationId: string;
			ownerUserId: number | undefined;
			category: EpisodeCategory;
			hint: string;
			summary: string;
			subjects: string[];
			lastEntryId: number;
			now?: number;
		},
	): MemoryEntryView;
	listEpisodes(scope: { conversationId: string; ownerUserId: number | undefined; limit?: number }): EpisodeLandmark[];
	searchEpisodes(scope: { conversationId: string; ownerUserId: number | undefined; query: string; limit?: number }): EpisodeLandmark[];
	getEpisode(id: string, scope: { conversationId: string; ownerUserId: number | undefined }): EpisodeLandmark | undefined;
}

export const EPISODE_HINT_MAX = 80;
export const EPISODE_SUMMARY_MAX_CHARS = 1500;
export const EPISODE_SUBJECTS_MAX = 8;
/** One conversation's active episodes of one owner (`IS ?`: NULL binds the admin/system owner). Params: conversation, owner. */
export const EPISODE_SCOPE = "kind = 'episode' AND status = 'active' AND conversation_id = ? AND owner_user_id IS ?";

export interface EpisodeSql {
	prepare(sql: string): {
		get(...params: (string | number | null)[]): unknown;
		all(...params: (string | number | null)[]): unknown[];
		run(...params: (string | number | null)[]): { lastInsertRowid: number | bigint };
	};
}

export interface EpisodeStoreContext<Row> {
	readonly db: EpisodeSql;
	readonly fullText: boolean;
	error(message: string): Error;
	clean(fields: MemoryFields): MemoryFields;
	toEntry(row: Row): MemoryEntryView;
	ftsInsert(seq: number, title: string, body: string, subjects: readonly string[], extra: string): void;
	ftsReplace(seq: number, title: string, body: string, subjects: readonly string[], extra: string): void;
	ftsQuery(text: string, join: "AND" | "OR"): string | undefined;
	queryWords(text: string): string[];
	transaction<T>(fn: () => T): T;
}

function validEpisodeMeta(meta: EpisodeMeta | undefined): meta is EpisodeMeta {
	return (
		meta !== undefined &&
		typeof meta.conversationId === "string" &&
		meta.conversationId.trim() !== "" &&
		EPISODE_CATEGORIES.includes(meta.category) &&
		Number.isSafeInteger(meta.firstEntryId) &&
		Number.isSafeInteger(meta.lastEntryId) &&
		meta.firstEntryId >= 1 &&
		meta.lastEntryId >= meta.firstEntryId
	);
}

export function toLandmark(entry: MemoryEntryView): EpisodeLandmark | undefined {
	if (!validEpisodeMeta(entry.episode)) return undefined;
	return {
		id: entry.id,
		at: entry.createdAt,
		category: entry.episode.category,
		hint: entry.title,
		summary: entry.body,
		subjects: entry.subjects,
		firstEntryId: entry.episode.firstEntryId,
		lastEntryId: entry.episode.lastEntryId,
	};
}

export function limitOf(limit: number | undefined, fallback: number): number {
	if (limit === undefined || !Number.isFinite(limit)) return fallback;
	return Math.min(Math.max(Math.trunc(limit), 1), 500);
}

function scopeParams<Row>(
	ctx: EpisodeStoreContext<Row>,
	conversationId: string,
	ownerUserId: number | undefined,
): [conversationId: string, ownerParam: number | null] {
	const cid = String(conversationId ?? "").trim();
	if (cid === "") throw ctx.error("an episode needs its conversation");
	if (ownerUserId !== undefined && (!Number.isSafeInteger(ownerUserId) || ownerUserId <= 0)) {
		throw ctx.error("ownerUserId must be a positive integer");
	}
	return [cid, ownerUserId ?? null];
}

export function validateEpisodeMeta<Row>(
	ctx: EpisodeStoreContext<Row>,
	conversationId: string,
	input: { category: EpisodeCategory; hint: string; firstEntryId: number; lastEntryId: number },
): EpisodeMeta {
	const cid = String(conversationId ?? "").trim();
	if (cid === "") throw ctx.error("an episode needs its conversation");
	const hint = String(input.hint ?? "").replace(/\s+/g, " ").trim();
	if (!EPISODE_CATEGORIES.includes(input.category)) {
		throw ctx.error(`category must be one of ${EPISODE_CATEGORIES.join(", ")}`);
	}
	if (hint === "" || hint.length > EPISODE_HINT_MAX) {
		throw ctx.error(`the hint must be 1 to ${EPISODE_HINT_MAX} characters`);
	}
	const { firstEntryId: first, lastEntryId: last } = input;
	if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) {
		throw ctx.error("an episode covers entries firstEntryId..lastEntryId (positive integers, first <= last)");
	}
	return {
		conversationId: cid,
		category: input.category,
		hint,
		firstEntryId: first,
		lastEntryId: last,
	};
}

function cleanEpisodeFields<Row>(
	ctx: EpisodeStoreContext<Row>,
	hint: string,
	summary: string,
	subjects: readonly string[],
): MemoryFields {
	const clean = ctx.clean({ kind: "episode", title: hint, body: summary, subjects: [...subjects] });
	if (clean.body.length > EPISODE_SUMMARY_MAX_CHARS) {
		throw ctx.error(`episode summary is ${clean.body.length} characters; at most ${EPISODE_SUMMARY_MAX_CHARS}`);
	}
	if (clean.subjects.length > EPISODE_SUBJECTS_MAX) {
		throw ctx.error(`at most ${EPISODE_SUBJECTS_MAX} subjects`);
	}
	return clean;
}

export function saveEpisodeRow<Row>(
	ctx: EpisodeStoreContext<Row>,
	input: Parameters<EpisodeMemoryPort["saveEpisode"]>[0],
): MemoryEntryView {
	const [cid, owner] = scopeParams(ctx, input.conversationId, input.ownerUserId);
	const meta = validateEpisodeMeta(ctx, cid, input);
	if (!Array.isArray(input.subjects)) throw ctx.error("subjects must be a list of names");
	const clean = cleanEpisodeFields(ctx, meta.hint, input.summary, input.subjects);
	const now = input.now ?? Date.now();
	const id = `ep-${randomBytes(4).toString("hex")}`;
	return ctx.transaction(() => {
		const sql =
			"INSERT INTO memory (id, kind, title, body, subjects, source, conversation_id, status, created_at, updated_at, meta, owner_user_id) " +
			"VALUES (?, 'episode', ?, ?, ?, 'agent', ?, 'active', ?, ?, ?, ?)";
		const r = ctx.db
			.prepare(sql)
			.run(id, clean.title, clean.body, JSON.stringify(clean.subjects), meta.conversationId, now, now, JSON.stringify(meta), owner);
		ctx.ftsInsert(Number(r.lastInsertRowid), clean.title, clean.body, clean.subjects, meta.category);
		const row = ctx.db.prepare("SELECT * FROM memory WHERE id = ?").get(id) as Row;
		return ctx.toEntry(row);
	});
}

export function updateEpisodeRow<Row extends { seq: number }>(
	ctx: EpisodeStoreContext<Row>,
	id: string,
	input: Parameters<EpisodeMemoryPort["updateEpisode"]>[1],
): MemoryEntryView {
	const [cid, owner] = scopeParams(ctx, input.conversationId, input.ownerUserId);
	if (!Array.isArray(input.subjects)) throw ctx.error("subjects must be a list of names");
	return ctx.transaction(() => {
		const row = ctx.db
			.prepare(`SELECT * FROM memory WHERE id = ? AND ${EPISODE_SCOPE}`)
			.get(String(id), cid, owner) as Row | undefined;
		if (row === undefined) throw ctx.error(`no episode ${id}`);
		const old = ctx.toEntry(row);
		if (!validEpisodeMeta(old.episode) || old.episode.conversationId !== cid) {
			throw ctx.error(`episode ${id} has invalid metadata`);
		}
		const meta = validateEpisodeMeta(ctx, cid, {
			...input,
			firstEntryId: old.episode.firstEntryId,
			lastEntryId: Math.max(old.episode.lastEntryId, input.lastEntryId),
		});
		const incoming = ctx.clean({ kind: "episode", title: meta.hint, body: input.summary, subjects: input.subjects });
		if (incoming.subjects.length > EPISODE_SUBJECTS_MAX) {
			throw ctx.error(`at most ${EPISODE_SUBJECTS_MAX} subjects`);
		}
		const mergedSubjects = [...new Set([...incoming.subjects, ...old.subjects])].slice(0, EPISODE_SUBJECTS_MAX);
		const clean = cleanEpisodeFields(ctx, meta.hint, input.summary, mergedSubjects);
		ctx.db
			.prepare("UPDATE memory SET title = ?, body = ?, subjects = ?, updated_at = ?, meta = ? WHERE seq = ?")
			.run(clean.title, clean.body, JSON.stringify(clean.subjects), input.now ?? Date.now(), JSON.stringify(meta), row.seq);
		ctx.ftsReplace(row.seq, clean.title, clean.body, clean.subjects, meta.category);
		const updated = ctx.db.prepare("SELECT * FROM memory WHERE seq = ?").get(row.seq) as Row;
		return ctx.toEntry(updated);
	});
}

export function listEpisodeRows<Row>(
	ctx: EpisodeStoreContext<Row>,
	scope: Parameters<EpisodeMemoryPort["listEpisodes"]>[0],
): EpisodeLandmark[] {
	const [cid, owner] = scopeParams(ctx, scope.conversationId, scope.ownerUserId);
	const rows = ctx.db
		.prepare(`SELECT * FROM memory WHERE ${EPISODE_SCOPE} ORDER BY updated_at DESC, seq DESC LIMIT ?`)
		.all(cid, owner, limitOf(scope.limit, 50)) as Row[];
	return rows.flatMap((r) => {
		const landmark = toLandmark(ctx.toEntry(r));
		return landmark === undefined ? [] : [landmark];
	});
}

export function searchEpisodeRows<Row>(
	ctx: EpisodeStoreContext<Row>,
	scope: Parameters<EpisodeMemoryPort["searchEpisodes"]>[0],
): EpisodeLandmark[] {
	const [cid, owner] = scopeParams(ctx, scope.conversationId, scope.ownerUserId);
	const words = ctx.queryWords(String(scope.query ?? ""));
	if (words.length === 0) return [];
	const limit = limitOf(scope.limit, 10);
	let rows: Row[];
	if (ctx.fullText) {
		const match = ctx.ftsQuery(words.join(" "), "OR");
		if (match === undefined) return [];
		rows = ctx.db
			.prepare(
				`SELECT m.* FROM memory m JOIN memory_fts f ON f.rowid = m.seq WHERE memory_fts MATCH ? AND ${EPISODE_SCOPE} ` +
					"ORDER BY bm25(memory_fts, 5.0, 1.0, 3.0), m.updated_at DESC LIMIT ?",
			)
			.all(match, cid, owner, limit) as Row[];
	} else {
		const hay = "lower(title || ' ' || body || ' ' || subjects || ' ' || coalesce(json_extract(meta, '$.category'), ''))";
		const terms = words.map((w) => w.toLowerCase());
		const checks = terms.map(() => `instr(${hay}, ?) > 0`).join(" OR ");
		const score = terms.map(() => `(instr(${hay}, ?) > 0)`).join(" + ");
		rows = ctx.db
			.prepare(`SELECT * FROM memory WHERE ${EPISODE_SCOPE} AND (${checks}) ORDER BY (${score}) DESC, updated_at DESC, seq DESC LIMIT ?`)
			.all(cid, owner, ...terms, ...terms, limit) as Row[];
	}
	return rows.flatMap((r) => {
		const landmark = toLandmark(ctx.toEntry(r));
		return landmark === undefined ? [] : [landmark];
	});
}

export function getEpisodeRow<Row>(
	ctx: EpisodeStoreContext<Row>,
	id: string,
	scope: Parameters<EpisodeMemoryPort["getEpisode"]>[1],
): EpisodeLandmark | undefined {
	const [cid, owner] = scopeParams(ctx, scope.conversationId, scope.ownerUserId);
	const row = ctx.db
		.prepare(`SELECT * FROM memory WHERE id = ? AND ${EPISODE_SCOPE}`)
		.get(String(id), cid, owner) as Row | undefined;
	return row === undefined ? undefined : toLandmark(ctx.toEntry(row));
}
