/**
 * The SQL of what an applet is: the `applets` and `applet_versions` tables of jeffi.sqlite (src/store/db.ts
 * src/store/migrations.ts). A removed applet keeps its row and everything under it: `get` and `list` do not know it,
 * only the `removed` reads do. Its slug is `~<id>`, which no name makes, so the old one is free again. What an applet's runs leave behind is in state-store.ts.
 */
import type { DatabaseSync } from "node:sqlite";
import type { AppletVersion, OwnModel, RemovedApplet, ModelThinkingLevel } from "@jeffi/shared/protocol";
import type { AppletContent, AppletSettings } from "./model.ts";

export interface Applet {
	id: number;
	slug: string;
	activeVersion?: number;
	on: boolean;
	lastVersion: number;
	lastRevision: number;
	/** Absent: the default model and effort. */
	ownModel?: OwnModel;
	ownThinking?: ModelThinkingLevel;
	dailyAiTokens: number;
	/** The tokens used on `aiDay`, the last day the applet used any. */
	aiDay?: string;
	aiDayTokens: number;
	/** When the last draft of an approved applet was rejected; a newer draft takes it away. */
	draftRejectedAt?: number;
}

/** A removed applet: `applet.slug` is the one it had. */
export interface Removal {
	applet: Applet;
	at: number;
	by: string;
	how: RemovedApplet["how"];
}

type AppletRow = { id: number; slug: string; active_version: number | null; enabled: number; last_version: number; last_revision: number; own_model: string | null; own_thinking: string | null; daily_ai_tokens: number; ai_day: string | null; ai_day_tokens: number; draft_rejected_at: number | null };
type RemovedRow = AppletRow & { removed_at: number; removed_by: string; removed_how: RemovedApplet["how"]; removed_slug: string };
type VersionRow = { version: number; settings: string; run_body: string; for_person_body: string | null; hash: string; revision: number; approved_at: number | null; pinned: number };

const appletOf = (row: AppletRow): Applet => ({
	id: row.id,
	slug: row.slug,
	...(row.active_version === null ? {} : { activeVersion: row.active_version }),
	on: row.enabled === 1,
	lastVersion: row.last_version,
	lastRevision: row.last_revision,
	...(row.own_model === null ? {} : { ownModel: JSON.parse(row.own_model) as OwnModel }),
	...(row.own_thinking === null ? {} : { ownThinking: row.own_thinking as ModelThinkingLevel }),
	dailyAiTokens: row.daily_ai_tokens,
	...(row.ai_day === null ? {} : { aiDay: row.ai_day }),
	aiDayTokens: row.ai_day_tokens,
	...(row.draft_rejected_at === null ? {} : { draftRejectedAt: row.draft_rejected_at }),
});

const removalOf = (row: RemovedRow): Removal => ({ applet: appletOf({ ...row, slug: row.removed_slug }), at: row.removed_at, by: row.removed_by, how: row.removed_how });

const versionOf = (row: VersionRow): AppletVersion => ({
	version: row.version,
	settings: JSON.parse(row.settings) as AppletSettings,
	run: row.run_body,
	...(row.for_person_body === null ? {} : { forPerson: row.for_person_body }),
	hash: row.hash,
	revision: row.revision,
	...(row.approved_at === null ? {} : { approvedAt: row.approved_at }),
	pinned: row.pinned === 1,
});

export class AppletStore {
	readonly #db: DatabaseSync;

	constructor(db: DatabaseSync) {
		this.#db = db;
	}

	get(id: number): Applet | undefined {
		const row = this.#db.prepare("SELECT * FROM applets WHERE id = ? AND removed_at IS NULL").get(id) as AppletRow | undefined;
		return row === undefined ? undefined : appletOf(row);
	}

	list(): Applet[] {
		return (this.#db.prepare("SELECT * FROM applets WHERE removed_at IS NULL ORDER BY slug").all() as AppletRow[]).map(appletOf);
	}

	create(slug: string): number {
		return Number(this.#db.prepare("INSERT INTO applets (slug) VALUES (?)").run(slug).lastInsertRowid);
	}

	/** Keep the applet, off, as removed. */
	remove(id: number, { at, by, how }: Omit<Removal, "applet">): void {
		this.#db.prepare("UPDATE applets SET removed_at = ?, removed_by = ?, removed_how = ?, removed_slug = slug, slug = '~' || id, enabled = 0 WHERE id = ?").run(at, by, how, id);
	}

	/** The newest first. */
	removed(): Removal[] {
		return (this.#db.prepare("SELECT * FROM applets WHERE removed_at IS NOT NULL ORDER BY removed_at DESC, id DESC").all() as RemovedRow[]).map(removalOf);
	}

	/** A removed applet is there again, under `slug`. */
	bringBack(id: number, slug: string): void {
		this.#db.prepare("UPDATE applets SET slug = ?, removed_at = NULL, removed_by = NULL, removed_how = NULL, removed_slug = NULL WHERE id = ?").run(slug, id);
	}

	/** Delete a removed applet and everything under it. */
	purge(id: number): void {
		this.#db.prepare("DELETE FROM applets WHERE id = ?").run(id);
	}

	/** Delete everything removed at `at` or earlier. */
	purgeRemovedUntil(at: number): void {
		this.#db.prepare("DELETE FROM applets WHERE removed_at <= ?").run(at);
	}

	draftRejected(id: number, at: number): void {
		this.#db.prepare("UPDATE applets SET draft_rejected_at = ? WHERE id = ?").run(at, id);
	}

	/** The newest first. */
	versions(id: number): AppletVersion[] {
		return (this.#db.prepare("SELECT * FROM applet_versions WHERE applet_id = ? ORDER BY version DESC").all(id) as VersionRow[]).map(versionOf);
	}

	version(id: number, version: number): AppletVersion | undefined {
		const row = this.#db.prepare("SELECT * FROM applet_versions WHERE applet_id = ? AND version = ?").get(id, version) as VersionRow | undefined;
		return row === undefined ? undefined : versionOf(row);
	}

	/** Insert the draft, or replace the one of the same version, and remember both numbers. */
	putDraft(id: number, draft: { version: number; revision: number; hash: string } & AppletContent): void {
		this.#db
			.prepare(
				`INSERT INTO applet_versions (applet_id, version, settings, run_body, for_person_body, hash, revision) VALUES (?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(applet_id, version) DO UPDATE SET settings = excluded.settings, run_body = excluded.run_body, for_person_body = excluded.for_person_body, hash = excluded.hash, revision = excluded.revision`,
			)
			.run(id, draft.version, JSON.stringify(draft.settings), draft.run, draft.forPerson ?? null, draft.hash, draft.revision);
		this.#db.prepare("UPDATE applets SET last_version = ?, last_revision = ?, draft_rejected_at = NULL WHERE id = ?").run(draft.version, draft.revision, id);
	}

	approve(id: number, version: number, at: number): void {
		this.#db.prepare("UPDATE applet_versions SET approved_at = ? WHERE applet_id = ? AND version = ?").run(at, id, version);
	}

	removeVersion(id: number, version: number): void {
		this.#db.prepare("DELETE FROM applet_versions WHERE applet_id = ? AND version = ?").run(id, version);
	}

	pin(id: number, version: number, pinned: boolean): void {
		this.#db.prepare("UPDATE applet_versions SET pinned = ? WHERE applet_id = ? AND version = ?").run(pinned ? 1 : 0, id, version);
	}

	setActive(id: number, version: number): void {
		this.#db.prepare("UPDATE applets SET active_version = ? WHERE id = ?").run(version, id);
	}

	setModel(id: number, own: Pick<Applet, "ownModel" | "ownThinking">): void {
		this.#db.prepare("UPDATE applets SET own_model = ?, own_thinking = ? WHERE id = ?").run(own.ownModel === undefined ? null : JSON.stringify(own.ownModel), own.ownThinking ?? null, id);
	}

	setDailyAiTokens(id: number, limit: number): void {
		this.#db.prepare("UPDATE applets SET daily_ai_tokens = ? WHERE id = ?").run(limit, id);
	}

	/** Count tokens on `day`; another day starts from nothing. */
	addAiTokens(id: number, day: string, tokens: number): void {
		this.#db.prepare("UPDATE applets SET ai_day_tokens = CASE WHEN ai_day = ?2 THEN ai_day_tokens ELSE 0 END + ?3, ai_day = ?2 WHERE id = ?1").run(id, day, tokens);
	}

	setOn(id: number, on: boolean): void {
		this.#db.prepare("UPDATE applets SET enabled = ? WHERE id = ?").run(on ? 1 : 0, id);
	}
}
