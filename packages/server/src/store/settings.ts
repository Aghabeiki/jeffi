/**
 * The settings framework on `<data>/jeffi.sqlite` (src/store/db.ts). Every owner setting is a **section**: one JSON
 * row in `settings` with a revision number. Secret values live apart, in `secrets`, and never leave the server.
 *
 *   const GENERAL = defineSection({ id: "general", defaults: () => ({ days: 30 }), parse: (raw) => checkGeneral(raw) });
 *   const settings = SettingsStore.open(dataDir);
 *   settings.value(GENERAL);                                     // defaults until the first save
 *   settings.save(GENERAL, next, { expectRevision: 3 });         // SettingsConflict when someone saved in between
 *   settings.update(GENERAL, (v) => ({ ...v, days: 7 }));        // read-modify-write, serialized
 *   settings.onChange(GENERAL, ({ value }) => applyLive(value)); // live apply, no restart
 *   settings.secrets.set("notify/token", token);                 // write-only: no API returns it to the browser
 *
 * - **Validation**: `parse` runs on every save and on every read of a stored row, so a section's type is always what
 *   its parser returns. A stored row that no longer parses is a state (`Saved.unreadable`, `onUnreadable`): the section
 *   is its `unreadableValue` or defaults until it is saved again, and `update` refuses to build on it.
 * - **Revisions**: each save bumps the section's revision; `expectRevision` makes a save from a stale screen fail
 *   instead of silently overwriting another tab's change. Revision 0 means "never saved".
 * - **Live change events**: listeners run after the write is committed (after the outermost `transaction`).
 * - **Audit**: the store keeps no audit trail of its own; the screens' handlers write what the owner did to the guard's
 *   audit log (names of what changed, never values).
 * - **Sharing**: one store per database file per process, whoever opens it (reference-counted, like SettingsDb), so two
 *   modules that open the same data dir see the same rows, cache and listeners.
 */
import type { DatabaseSync } from "node:sqlite";
import { SettingsDb, transaction } from "./db.ts";

export interface SettingsSection<T> {
	/** Unique section id, e.g. `models` or `vault`. Never rename one that has shipped (it is the row's key). */
	readonly id: string;
	/** The value before the first save. */
	defaults(): T;
	/** The value in force while the stored row cannot be read. Default: `defaults()`. */
	unreadableValue?(): T;
	/** Validate and normalize a stored or submitted value; throw SettingsError with a message for the owner. */
	parse(raw: unknown): T;
}

/** Identity helper that gives a section definition its type. */
export function defineSection<T>(section: SettingsSection<T>): SettingsSection<T> {
	return section;
}

export interface Saved<T> {
	value: T;
	/** 0 until the first save. */
	revision: number;
	updatedAt: number;
	/** Set when the stored row could not be read: `value` is then not what the owner saved. */
	unreadable?: Unreadable;
}

/** A section whose stored row no longer parses. */
export interface Unreadable {
	section: string;
	/** The parser's text, for the owner's eyes only: it may quote what was stored. */
	reason: string;
	/** Paths of the refused keys that are made of the section's own words only: safe for a log. */
	keys: readonly string[];
}

export interface SaveOptions {
	/** Refuse the save (SettingsConflict) unless the stored revision is this one. */
	expectRevision?: number;
}

export interface SettingsChange {
	section: string;
	revision: number;
	value: unknown;
}

export class SettingsError extends Error {
	override name = "SettingsError";
	/** Paths of the refused keys that hold the section's own words only (never a name or a value of the owner's). */
	readonly keys: readonly string[];
	constructor(message: string, keys: readonly string[] = []) {
		super(message);
		this.keys = keys;
	}
}

/** The section changed since the revision the caller based its change on. */
export class SettingsConflict extends SettingsError {
	override name = "SettingsConflict";
	readonly revision: number;
	constructor(section: string, revision: number) {
		super(`stale: the ${section} settings changed since you loaded them; reload and try again`);
		this.revision = revision;
	}
}

export interface SecretEntry {
	value: string;
	/** Non-secret facts about the value, e.g. the URL a key was entered for. */
	meta: Record<string, unknown>;
	updatedAt: number;
}

/** Top-level keys whose JSON differs (for the audit note and the import plan); `*` when either side is not an object. */
export function changedKeys(before: unknown, after: unknown): string[] {
	const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
	if (!isObj(before) || !isObj(after)) return JSON.stringify(before) === JSON.stringify(after) ? [] : ["*"];
	const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
	return [...keys].filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).sort();
}

type Listener = (change: SettingsChange) => void;
type SecretListener = (name: string) => void;
type UnreadableListener = (found: Unreadable | undefined) => void;

/** What every SettingsStore handle of one database file shares. */
class Core {
	readonly db: DatabaseSync;
	readonly cache = new Map<string, Saved<unknown>>();
	readonly listeners = new Map<string | null, Set<Listener>>();
	readonly secretListeners = new Set<SecretListener>();
	/** The sections met so far whose stored row cannot be read, by id. */
	readonly unreadable = new Map<string, Unreadable>();
	readonly unreadableListeners = new Set<UnreadableListener>();
	/** Events of the open transaction, delivered after its commit. */
	pending: (() => void)[] = [];
	refs = 0;
	constructor(db: DatabaseSync) {
		this.db = db;
	}
}

const cores = new Map<string, Core>();

export class SettingsStore {
	readonly #handle: SettingsDb;
	readonly #core: Core;
	readonly secrets: SecretStore;
	#closed = false;

	private constructor(handle: SettingsDb, core: Core) {
		this.#handle = handle;
		this.#core = core;
		this.secrets = new SecretStore(core, (fn) => this.transaction(fn));
	}

	/** Open (or share) the settings of `<data>/jeffi.sqlite`. */
	static open(dataDir: string): SettingsStore {
		const handle = SettingsDb.open(dataDir);
		let core = cores.get(handle.file);
		if (core === undefined || core.db !== handle.db) {
			core = new Core(handle.db);
			cores.set(handle.file, core);
		}
		core.refs++;
		return new SettingsStore(handle, core);
	}

	/** The raw connection, for modules that keep row-shaped data in their own tables (conversation prefs, push). */
	get db(): DatabaseSync {
		return this.#core.db;
	}

	get file(): string {
		return this.#handle.file;
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		if (--this.#core.refs <= 0 && cores.get(this.#handle.file) === this.#core) cores.delete(this.#handle.file);
		this.#handle.close();
	}

	/**
	 * Run `fn` atomically: every save and secret change inside commits together or not at all. Change events and
	 * audit listeners run after the commit. Nested calls join the outer transaction.
	 */
	transaction<T>(fn: () => T): T {
		const core = this.#core;
		const outer = !core.db.isTransaction;
		try {
			const result = transaction(core.db, fn);
			if (outer) {
				const events = core.pending;
				core.pending = [];
				for (const event of events) event();
			}
			return result;
		} catch (error) {
			if (outer) {
				core.pending = [];
				// Saves inside the failed transaction may have updated the cache: forget it, the database is the truth.
				core.cache.clear();
			}
			throw error;
		}
	}

	/** The stored value (parsed) and its revision; the defaults with revision 0 when never saved. */
	get<T>(section: SettingsSection<T>): Saved<T> {
		const core = this.#core;
		if (!core.db.isTransaction) {
			const cached = core.cache.get(section.id);
			if (cached !== undefined) return cached as Saved<T>;
		}
		const row = core.db.prepare("SELECT value, revision, updated_at FROM settings WHERE section = ?").get(section.id) as { value: string; revision: number; updated_at: number } | undefined;
		const saved: Saved<T> = row === undefined ? { value: section.defaults(), revision: 0, updatedAt: 0 } : { ...this.#read(section, row.value), revision: Number(row.revision), updatedAt: Number(row.updated_at) };
		if (!core.db.isTransaction) core.cache.set(section.id, saved);
		if (saved.unreadable === undefined) this.#readable(section.id);
		else if (!core.unreadable.has(section.id)) {
			core.unreadable.set(section.id, saved.unreadable);
			for (const fn of core.unreadableListeners) fn(saved.unreadable);
		}
		return saved;
	}

	#read<T>(section: SettingsSection<T>, stored: string): { value: T; unreadable?: Unreadable } {
		let raw: unknown;
		let reason = "the saved value is not valid JSON";
		let keys: readonly string[] = [];
		try {
			raw = JSON.parse(stored);
			return { value: section.parse(raw) };
		} catch (error) {
			if (raw !== undefined) {
				reason = (error as Error).message;
				if (error instanceof SettingsError) keys = error.keys;
			}
		}
		return { value: (section.unreadableValue ?? section.defaults)(), unreadable: { section: section.id, reason, keys } };
	}

	#readable(sectionId: string): void {
		if (this.#core.unreadable.delete(sectionId)) for (const fn of this.#core.unreadableListeners) fn(undefined);
	}

	/** The sections read so far whose stored row cannot be read. */
	unreadable(): Unreadable[] {
		return [...this.#core.unreadable.values()];
	}

	/**
	 * Told about every unreadable section, those already met first, and with `undefined` when one is readable again.
	 * Returns the unsubscribe function.
	 */
	onUnreadable(fn: UnreadableListener): () => void {
		for (const found of this.unreadable()) fn(found);
		this.#core.unreadableListeners.add(fn);
		return () => this.#core.unreadableListeners.delete(fn);
	}

	/** Refuse (SettingsError) a change that builds on the stored value while it cannot be read. */
	requireReadable(section: SettingsSection<unknown>): void {
		if (this.get(section).unreadable !== undefined) throw new SettingsError(`The saved ${section.id} settings can't be read, so nothing was changed. Open their settings page and save it first.`);
	}

	/** Shorthand for `get(section).value`. Treat it as read-only (it is shared). */
	value<T>(section: SettingsSection<T>): T {
		return this.get(section).value;
	}

	revision(section: SettingsSection<unknown>): number {
		return this.get(section).revision;
	}

	/** Validate and store a whole new value; bumps the revision. */
	save<T>(section: SettingsSection<T>, value: T, options: SaveOptions = {}): Saved<T> {
		return this.transaction(() => {
			const before = this.get(section);
			if (options.expectRevision !== undefined && options.expectRevision !== before.revision) throw new SettingsConflict(section.id, before.revision);
			const parsed = section.parse(structuredClone(value));
			const saved: Saved<T> = { value: parsed, revision: before.revision + 1, updatedAt: Date.now() };
			this.#write(section.id, saved);
			return saved;
		});
	}

	/**
	 * Read-modify-write in one transaction: `change` gets a private copy of the current value. Refused while the stored
	 * row cannot be read, since the result would replace what the owner had; only an explicit `save` does that.
	 */
	update<T>(section: SettingsSection<T>, change: (current: T) => T | void, options: SaveOptions = {}): Saved<T> {
		return this.transaction(() => {
			this.requireReadable(section);
			const before = this.get(section);
			if (options.expectRevision !== undefined && options.expectRevision !== before.revision) throw new SettingsConflict(section.id, before.revision);
			const draft = structuredClone(before.value);
			const next = change(draft);
			return this.save(section, next === undefined ? draft : next, { ...options, expectRevision: before.revision });
		});
	}

	/** Listen to saves of one section (or of every section with `null`). Returns the unsubscribe function. */
	onChange(section: SettingsSection<unknown> | null, fn: Listener): () => void {
		const key = section?.id ?? null;
		let set = this.#core.listeners.get(key);
		if (set === undefined) this.#core.listeners.set(key, (set = new Set()));
		set.add(fn);
		return () => set.delete(fn);
	}

	#write(sectionId: string, saved: Saved<unknown>, emit = true): void {
		const core = this.#core;
		core.db
			.prepare("INSERT INTO settings (section, value, revision, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(section) DO UPDATE SET value = excluded.value, revision = excluded.revision, updated_at = excluded.updated_at")
			.run(sectionId, JSON.stringify(saved.value), saved.revision, saved.updatedAt);
		core.cache.delete(sectionId);
		if (!emit) return;
		core.pending.push(() => {
			core.cache.set(sectionId, saved);
			this.#readable(sectionId);
			const change: SettingsChange = { section: sectionId, revision: saved.revision, value: saved.value };
			for (const fn of [...(core.listeners.get(sectionId) ?? []), ...(core.listeners.get(null) ?? [])]) {
				try {
					fn(change);
				} catch (error) {
					console.error(`[settings] ${sectionId} change listener failed:`, error);
				}
			}
		});
	}
}

/**
 * Write-only secret values (model keys, MCP header/env values, push keys and the notify token).
 * Names are `<section>/<…>`, e.g. `models/provider/anthropic`. Only server code reads values; nothing sends them to the
 * browser. The module that owns a secret registers its values for redaction.
 */
export class SecretStore {
	readonly #core: Core;
	readonly #tx: <T>(fn: () => T) => T;

	constructor(core: Core, tx: <T>(fn: () => T) => T) {
		this.#core = core;
		this.#tx = tx;
	}

	get(name: string): string | undefined {
		return this.entry(name)?.value;
	}

	entry(name: string): SecretEntry | undefined {
		const row = this.#core.db.prepare("SELECT value, meta, updated_at FROM secrets WHERE name = ?").get(name) as { value: string; meta: string; updated_at: number } | undefined;
		if (row === undefined) return undefined;
		let meta: Record<string, unknown> = {};
		try {
			meta = JSON.parse(row.meta) as Record<string, unknown>;
		} catch {
			// meta is non-essential
		}
		return { value: row.value, meta, updatedAt: Number(row.updated_at) };
	}

	has(name: string): boolean {
		return this.#core.db.prepare("SELECT 1 FROM secrets WHERE name = ?").get(name) !== undefined;
	}

	/** Names under a prefix (e.g. `mcp/cmdb/`), sorted. */
	names(prefix = ""): string[] {
		return (this.#core.db.prepare("SELECT name FROM secrets WHERE substr(name, 1, ?) = ? ORDER BY name").all(prefix.length, prefix) as { name: string }[]).map((r) => r.name);
	}

	/** Every value under a prefix (for redaction). */
	values(prefix = ""): string[] {
		return (this.#core.db.prepare("SELECT value FROM secrets WHERE substr(name, 1, ?) = ?").all(prefix.length, prefix) as { value: string }[]).map((r) => r.value);
	}

	/** Every stored value (plus whitespace-separated tokens >= 12 chars, e.g. the token inside "Bearer <token>"). */
	allValues(): string[] {
		return this.values().flatMap((v) => [v, ...v.split(/\s+/).filter((part) => part.length >= 12)]);
	}

	set(name: string, value: string, options: { meta?: Record<string, unknown> } = {}): void {
		if (name === "" || name.length > 300) throw new SettingsError("bad secret name");
		if (typeof value !== "string" || value === "") throw new SettingsError(`the value for ${name} is empty`);
		this.#tx(() => {
			const at = Date.now();
			this.#core.db
				.prepare("INSERT INTO secrets (name, value, meta, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, meta = excluded.meta, updated_at = excluded.updated_at")
				.run(name, value, JSON.stringify(options.meta ?? {}), at);
			this.#emit(name);
		});
	}

	delete(name: string): boolean {
		return this.#tx(() => {
			const gone = Number(this.#core.db.prepare("DELETE FROM secrets WHERE name = ?").run(name).changes) > 0;
			if (gone) {
				this.#emit(name);
				// The old page images stay in the WAL until a checkpoint: write them back (overwritten, secure_delete)
				// and empty the WAL now, so a removed value does not linger on disk.
				this.#core.pending.push(() => {
					try {
						this.#core.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
					} catch {
						// busy: the next checkpoint does it
					}
				});
			}
			return gone;
		});
	}

	/** Delete every secret under a prefix; returns how many. */
	deletePrefix(prefix: string): number {
		if (prefix === "") throw new SettingsError("refusing to delete every secret");
		return this.#tx(() => {
			let n = 0;
			for (const name of this.names(prefix)) if (this.delete(name)) n++;
			return n;
		});
	}

	onChange(fn: SecretListener): () => void {
		this.#core.secretListeners.add(fn);
		return () => this.#core.secretListeners.delete(fn);
	}

	#emit(name: string): void {
		const core = this.#core;
		core.pending.push(() => {
			for (const fn of core.secretListeners) {
				try {
					fn(name);
				} catch (error) {
					console.error("[settings] secret listener failed:", error);
				}
			}
		});
	}
}
