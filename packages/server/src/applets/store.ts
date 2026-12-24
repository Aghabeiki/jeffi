/**
 * The SQL of what an applet is: the `applets` and `applet_versions` tables of jeffi.sqlite (src/store/db.ts
 * src/store/migrations.ts). What an applet's runs leave behind is in state-store.ts.
 */
import type { DatabaseSync } from "node:sqlite";
import type { AppletVersion, OwnModel, ThinkingLevelName } from "@jeffi/shared/protocol";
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
	ownThinking?: ThinkingLevelName;
	dailyAiTokens: number;
	/** The tokens used on `aiDay`, the last day the applet used any. */
	aiDay?: string;
	aiDayTokens: number;
}

type AppletRow = { id: number; slug: string; active_version: number | null; enabled: number; last_version: number; last_revision: number; own_model: string | null; own_thinking: string | null; daily_ai_tokens: number; ai_day: string | null; ai_day_tokens: number };
type VersionRow = { version: number; settings: string; run_body: string; for_person_body: string | null; hash: string; revision: number; approved_at: number | null; pinned: number };

const appletOf = (row: AppletRow): Applet => ({
	id: row.id,
	slug: row.slug,
	...(row.active_version === null ? {} : { activeVersion: row.active_version }),
	on: row.enabled === 1,
	lastVersion: row.last_version,
	lastRevision: row.last_revision,
	...(row.own_model === null ? {} : { ownModel: JSON.parse(row.own_model) as OwnModel }),
	...(row.own_thinking === null ? {} : { ownThinking: row.own_thinking as ThinkingLevelName }),
	dailyAiTokens: row.daily_ai_tokens,
	...(row.ai_day === null ? {} : { aiDay: row.ai_day }),
	aiDayTokens: row.ai_day_tokens,
});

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
		const row = this.#db.prepare("SELECT * FROM applets WHERE id = ?").get(id) as AppletRow | undefined;
		return row === undefined ? undefined : appletOf(row);
	}

	list(): Applet[] {
		return (this.#db.prepare("SELECT * FROM applets ORDER BY slug").all() as AppletRow[]).map(appletOf);
	}

	create(slug: string): number {
		return Number(this.#db.prepare("INSERT INTO applets (slug) VALUES (?)").run(slug).lastInsertRowid);
	}

	remove(id: number): void {
		this.#db.prepare("DELETE FROM applets WHERE id = ?").run(id);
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
		this.#db.prepare("UPDATE applets SET last_version = ?, last_revision = ? WHERE id = ?").run(draft.version, draft.revision, id);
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
