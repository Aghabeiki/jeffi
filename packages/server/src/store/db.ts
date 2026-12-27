/**
 * the server's own settings database: ONE file, `<data>/jeffi.sqlite` (mode 0600, WAL), opened with Node's built-in
 * `node:sqlite`. It is separate from pi-durable's `agent.sqlite`, whose schema pi-durable owns (its document API is
 * per-conversation durable state, opened with the Harness): owner settings are plain tables the server reads synchronously,
 * before the Harness opens.
 *
 * Schema changes are versioned migrations, applied once each, in order, recorded in `schema_migrations`. Add a table by
 * appending a migration to MIGRATIONS in migrations.ts (never edit one that has shipped). The guard read- and write-protects the file and
 * its -wal/-shm (secrets will live here too).
 *
 * One connection per data dir, shared by every user of it (reference-counted: `open` / `close`).
 */
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { type Migration, MIGRATIONS } from "./migrations.ts";

export const SETTINGS_DB_FILE = "jeffi.sqlite";

/**
 * Run `fn` in one write transaction (BEGIN IMMEDIATE … COMMIT, ROLLBACK on a throw). Nested calls join the outer
 * transaction (node:sqlite cannot nest BEGIN), so store methods can be composed into one atomic import.
 */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
	if (db.isTransaction) return fn();
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = fn();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// already rolled back
		}
		throw error;
	}
}

export function settingsDbPath(dataDir: string): string {
	return join(dataDir, SETTINGS_DB_FILE);
}

/** The database file and its WAL companions (for the guard). */
export function settingsDbFiles(dataDir: string): string[] {
	const file = settingsDbPath(dataDir);
	return [file, `${file}-wal`, `${file}-shm`];
}

type Shared = { db: DatabaseSync; refs: number };
const shared = new Map<string, Shared>();

export class SettingsDb {
	readonly file: string;
	readonly db: DatabaseSync;
	#closed = false;

	private constructor(file: string, db: DatabaseSync) {
		this.file = file;
		this.db = db;
	}

	/** Open (or share) `<data>/jeffi.sqlite`, applying pending migrations. */
	static open(dataDir: string, migrations: readonly Migration[] = MIGRATIONS): SettingsDb {
		const file = settingsDbPath(dataDir);
		let entry = shared.get(file);
		if (entry === undefined) {
			mkdirSync(dataDir, { recursive: true, mode: 0o700 });
			const db = new DatabaseSync(file);
			// secure_delete: a deleted row (a removed secret) is overwritten, not left in a free page.
			db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;");
			migrate(db, migrations);
			for (const path of settingsDbFiles(dataDir)) {
				try {
					if (existsSync(path)) chmodSync(path, 0o600);
				} catch {
					// not ours to chmod: the umask (0077) applies
				}
			}
			entry = { db, refs: 0 };
			shared.set(file, entry);
		}
		entry.refs++;
		return new SettingsDb(file, entry.db);
	}

	/**
	 * How a store takes its connection: a data dir opens (and later closes) the shared handle; an already open connection
	 * (shared with the settings store) is borrowed, and the caller closes nothing.
	 */
	static attach(source: string | DatabaseSync): { handle: SettingsDb | undefined; db: DatabaseSync } {
		if (typeof source !== "string") return { handle: undefined, db: source };
		const handle = SettingsDb.open(source);
		return { handle, db: handle.db };
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		const entry = shared.get(this.file);
		if (entry === undefined || --entry.refs > 0) return;
		shared.delete(this.file);
		try {
			entry.db.close();
		} catch {
			// already closed
		}
	}
}

/**
 * A migrated database in memory, for what must leave no trace (a try of an applet's draft). It has no foreign keys: its
 * people are made up and have no account. The caller closes it.
 */
export function openScratchDb(): DatabaseSync {
	const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
	migrate(db, MIGRATIONS);
	return db;
}

/** See the migration that made it (migrations.ts). */
export function mqttInstallId(db: DatabaseSync): string {
	return (db.prepare("SELECT id FROM mqtt_install").get() as { id: string }).id;
}

/** Apply each migration not yet recorded, each in its own transaction. Returns the ids applied. */
export function migrate(db: DatabaseSync, migrations: readonly Migration[]): string[] {
	db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
	const done = new Set((db.prepare("SELECT id FROM schema_migrations").all() as { id: string }[]).map((r) => r.id));
	const applied: string[] = [];
	for (const m of migrations) {
		if (done.has(m.id)) continue;
		db.exec("BEGIN IMMEDIATE");
		try {
			if ("sql" in m) db.exec(m.sql);
			else m.run(db);
			db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(m.id, Date.now());
			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw new Error(`jeffi.sqlite migration ${m.id} failed: ${(error as Error).message}`);
		}
		applied.push(m.id);
	}
	return applied;
}
