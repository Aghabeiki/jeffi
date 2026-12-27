/**
 * "Import your data": reads the file data-export.ts writes (the format is described there) into an EMPTY install.
 *
 *   <data>/import/upload   the file, appended part by part
 *   <data>/import/new/     what it holds, unpacked and checked
 *   <data>/import/READY    written by rename, last: `new/` is complete and replaces the live data at the next start
 *
 * Nothing is unpacked before the whole file has passed its tag check with the export code. The live data is not touched
 * while the server runs: `applyPendingImport` swaps it in at the start, before anything opens the data folder, and can
 * be run again after a power cut at any step. Without READY the start deletes `import/`. The guard keeps the agent's
 * tools out of `<data>/import`.
 */
import { createDecipheriv, type DecipherGCM, randomUUID } from "node:crypto";
import { closeSync, createReadStream, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { AuthStore } from "../auth/store.ts";
import { AGENT_DB_FILE, DATA_IN, DATABASES, freeOnDisk, isExported, SPARE_BYTES } from "./data-export.ts";
import { migrate, SETTINGS_DB_FILE, SettingsDb, settingsDbPath } from "./db.ts";
import { MIGRATIONS } from "./migrations.ts";

const HEADER_MAX = 1024;
const RECORD_HEAD_MAX = 4096;
const TAG_BYTES = 16;

const NOT_A_FILE = "This is not a Jeffi data file.";
const WRONG = "The code is wrong, or the file is damaged or not complete. Nothing was changed.";
const REFUSED = "The file holds something Jeffi does not accept. Nothing was changed.";
const BROKEN = "A database in the file is damaged or not complete. Nothing was changed.";
const NEWER = "The file was made by a newer version of Jeffi. Update Jeffi, then import it again.";
const NOT_EMPTY = "Importing works only on a new, empty Jeffi.";

/** A refusal the admin is told about; `status` is the HTTP answer. */
export class DataImportError extends Error {
	override name = "DataImportError";
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

const refuse = (message: string, status = 400): never => {
	throw new DataImportError(status, message);
};

/** Who asks: the file must hold an admin this person can sign in as. */
export interface Uploader {
	haUserId?: string | undefined;
}

export interface DataImportOptions {
	dataDir: string;
	freeBytes?: (dir: string) => Promise<number>;
}

const workDir = (dataDir: string): string => join(dataDir, "import");
const readyMark = (dataDir: string): string => join(workDir(dataDir), "READY");

function sync(path: string): void {
	const fd = openSync(path, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

/**
 * At the start, before anything opens the data folder: put a checked import in place. True when one was. A throw leaves
 * READY, so the next start goes on; the server must not start on half of it. `step` is called after every change.
 */
export function applyPendingImport(dataDir: string, step: () => void = () => undefined): boolean {
	const work = workDir(dataDir);
	if (!existsSync(readyMark(dataDir))) {
		rmSync(work, { recursive: true, force: true });
		return false;
	}
	for (const entry of DATA_IN) {
		const staged = join(work, "new", entry);
		if (!existsSync(staged)) continue;
		const live = join(dataDir, entry);
		// An old -wal beside a new database file would be read as its newest content.
		if (DATABASES.includes(entry)) for (const suffix of ["-wal", "-shm"]) rmSync(`${live}${suffix}`, { force: true });
		else rmSync(live, { recursive: true, force: true });
		step();
		mkdirSync(dirname(live), { recursive: true, mode: 0o700 });
		renameSync(staged, live);
		step();
		sync(dirname(live));
	}
	sync(dataDir);
	rmSync(readyMark(dataDir));
	step();
	sync(work);
	rmSync(work, { recursive: true, force: true });
	return true;
}

/** Whether the install has nothing of its own yet: no host, no applet but removed ones, no chat message. */
function isEmpty(dataDir: string): boolean {
	const none = (file: string, sql: string): boolean => {
		const db = new DatabaseSync(file, { readOnly: true });
		try {
			return db.prepare(sql).get() === undefined;
		} finally {
			db.close();
		}
	};
	return (
		none(settingsDbPath(dataDir), "SELECT 1 FROM hosts UNION ALL SELECT 1 FROM applets WHERE removed_at IS NULL LIMIT 1") &&
		none(join(dataDir, AGENT_DB_FILE), "SELECT 1 FROM entries WHERE json_extract(record, '$.kind') IN ('jeffi.user', 'pi.user') UNION ALL SELECT 1 FROM submissions LIMIT 1")
	);
}

interface Source {
	path: string;
	header: Buffer;
	/** Length of the whole file. */
	size: number;
	decipher(): DecipherGCM;
}

/** The header line, and a decipher for the body with the tag set. */
async function readSource(path: string, code: string): Promise<Source> {
	if (!/^[A-Za-z0-9_-]{43}$/.test(code)) refuse(WRONG);
	const handle = await open(path, "r");
	try {
		const { size } = await handle.stat();
		const start = Buffer.alloc(Math.min(size, HEADER_MAX));
		await handle.read(start, 0, start.length, 0);
		const header = start.subarray(0, start.indexOf("\n") + 1);
		let fields: { format?: unknown; version?: unknown; iv?: unknown };
		try {
			fields = JSON.parse(header.toString("utf8")) as typeof fields;
		} catch {
			return refuse(NOT_A_FILE);
		}
		if (fields?.format !== "jeffi-data" || typeof fields.iv !== "string") refuse(NOT_A_FILE);
		if (fields.version !== 1) refuse(NEWER);
		const iv = Buffer.from(fields.iv as string, "base64");
		if (iv.length !== 12) refuse(NOT_A_FILE);
		if (size <= header.length + TAG_BYTES) refuse(WRONG);
		const tag = Buffer.alloc(TAG_BYTES);
		await handle.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
		const decipher = () => createDecipheriv("aes-256-gcm", Buffer.from(code, "base64url"), iv).setAAD(header).setAuthTag(tag);
		return { path, header, size, decipher };
	} finally {
		await handle.close();
	}
}

const body = (source: Source) => createReadStream(source.path, { start: source.header.length, end: source.size - TAG_BYTES - 1 });

/** The tag over the whole file; throws on a wrong code, a changed byte or a missing end. Nothing is kept. */
async function authenticate(source: Source): Promise<void> {
	try {
		await pipeline(body(source), source.decipher(), async (plain: AsyncIterable<Buffer>) => {
			for await (const _ of plain);
		});
	} catch {
		refuse(WRONG);
	}
}

type Visit = (path: string, size: number, content: AsyncIterable<Buffer>) => Promise<void>;

/** Every record of the unzipped body, in order. `visit` reads all of `content`. */
async function parseRecords(plain: AsyncIterable<Buffer>, visit: Visit): Promise<void> {
	const chunks = plain[Symbol.asyncIterator]();
	let held: Buffer = Buffer.alloc(0);
	async function* bytes(left: number): AsyncGenerator<Buffer> {
		while (left > 0) {
			if (held.length === 0) {
				const next = await chunks.next();
				if (next.done === true) refuse(REFUSED);
				held = next.value as Buffer;
				continue;
			}
			const slice = held.subarray(0, left);
			held = held.subarray(slice.length);
			left -= slice.length;
			yield slice;
		}
	}
	const take = async (length: number): Promise<Buffer> => {
		const parts: Buffer[] = [];
		for await (const part of bytes(length)) parts.push(part);
		return Buffer.concat(parts);
	};
	const seen = new Set<string>();
	for (;;) {
		const length = (await take(4)).readUInt32BE(0);
		if (length === 0) break;
		if (length > RECORD_HEAD_MAX) refuse(REFUSED);
		let head: { path?: unknown; size?: unknown };
		try {
			head = JSON.parse((await take(length)).toString("utf8")) as typeof head;
		} catch {
			return refuse(REFUSED);
		}
		const { path, size } = head ?? {};
		if (typeof path !== "string" || !isExported(path) || seen.has(path)) return refuse(REFUSED);
		if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return refuse(REFUSED);
		seen.add(path);
		await visit(path, size, bytes(size));
	}
	if (held.length > 0 || (await chunks.next()).done !== true) refuse(REFUSED);
	if (!DATABASES.every((name) => seen.has(name))) refuse(REFUSED);
}

async function walk(source: Source, visit: Visit): Promise<void> {
	try {
		await pipeline(body(source), source.decipher(), createGunzip(), (plain: AsyncIterable<Buffer>) => parseRecords(plain, visit));
	} catch (error) {
		if (error instanceof DataImportError) throw error;
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOSPC") refuse("The disk is full. Nothing was changed.", 507);
		console.error("[import] the file could not be unpacked:", error);
		refuse(REFUSED);
	}
}

/** One record as a private file (the file carries no modes: everything is the server's alone), on disk before the next. */
async function unpack(target: string, content: AsyncIterable<Buffer>): Promise<void> {
	await mkdir(dirname(target), { recursive: true, mode: 0o700 });
	const handle = await open(target, "wx", 0o600);
	try {
		for await (const chunk of content) await handle.writeFile(chunk);
		await handle.sync();
	} finally {
		await handle.close();
	}
}

const schema = (db: DatabaseSync): Map<string, string> => {
	const rows = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all() as { type: string; name: string; sql: string }[];
	// The same definition can be written with other spacing, quotes and IF NOT EXISTS.
	const plain = (sql: string) => sql.replace(/\bIF NOT EXISTS\b/gi, "").replace(/["`]/g, "").replace(/\s+/g, " ").replace(/ ?([(),]) ?/g, "$1").trim();
	return new Map(rows.map((row) => [`${row.type} ${row.name}`, plain(row.sql)]));
};

/** Whether `db` has every table and index of a fresh settings database, defined the same. More is allowed (the search index). */
function hasSchema(db: DatabaseSync): boolean {
	const fresh = new DatabaseSync(":memory:");
	try {
		migrate(fresh, MIGRATIONS);
		const there = schema(db);
		return [...schema(fresh)].every(([name, sql]) => there.get(name) === sql);
	} finally {
		fresh.close();
	}
}

/** Read one staged database, after its integrity check. Anything SQLite itself cannot read is a refusal. */
function inspect<T>(file: string, read: (db: DatabaseSync) => T): T {
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(file);
		const found = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
		if (found.length !== 1 || found[0]!.integrity_check !== "ok") refuse(BROKEN);
		return read(db);
	} catch (error) {
		if (error instanceof DataImportError) throw error;
		console.error("[import] a database could not be read:", error);
		return refuse(BROKEN);
	} finally {
		db?.close();
	}
}

/** The unpacked databases: whole, of a version this Jeffi reads, with an admin the uploader can be. Ends all sessions. */
function checkDatabases(dir: string, uploader: Uploader): void {
	const version = inspect(join(dir, AGENT_DB_FILE), (db) => db.prepare("SELECT version FROM durable_schema WHERE singleton = 1").get()) as { version: number } | undefined;
	if (version === undefined) refuse(BROKEN);
	if (version!.version > CURRENT_SQLITE_SCHEMA_VERSION) refuse(NEWER);
	const marks = inspect(join(dir, SETTINGS_DB_FILE), (db) => (db.prepare("SELECT id FROM schema_migrations").all() as { id: string }[]).map((row) => row.id));
	if (marks.some((id) => !MIGRATIONS.some((known) => known.id === id))) refuse(NEWER);
	if (!marks.includes(MIGRATIONS[0]!.id)) refuse(BROKEN);
	try {
		adopt(dir, uploader);
	} catch (error) {
		if (error instanceof DataImportError) throw error;
		console.error("[import] the settings database could not be taken over:", error);
		refuse(BROKEN);
	}
	// One file, without a -wal: the swap moves only that.
	inspect(join(dir, SETTINGS_DB_FILE), (db) => db.exec("PRAGMA journal_mode = DELETE"));
}

/** Migrate the staged settings database, check it, and end its sessions. */
function adopt(dir: string, uploader: Uploader): void {
	const settings = SettingsDb.open(dir);
	try {
		if (!hasSchema(settings.db)) refuse(BROKEN);
		const auth = new AuthStore(dir);
		try {
			const admins = auth.listUsers().filter((user) => user.role === "admin" && !user.disabled);
			const me = uploader.haUserId;
			if (me !== undefined && !admins.some((user) => user.haUserId === me)) refuse("Your Home Assistant account is not an admin in this file. Nothing was changed.");
			if (me === undefined && !admins.some((user) => user.hasPassword)) refuse("This file has no admin with a password, so you could not sign in after the import. Nothing was changed.");
			auth.endAllSessions();
		} finally {
			auth.close();
		}
	} finally {
		settings.close();
	}
}

export class DataImport {
	readonly #options: DataImportOptions;
	#busy = false;
	#ready = false;
	/** The upload that may be appended to: a new one (offset 0) takes over. */
	#upload: { id: string; received: number } | undefined;

	constructor(options: DataImportOptions) {
		this.#options = options;
	}

	/** Whether an import is possible now. */
	empty(): boolean {
		return !this.#ready && isEmpty(this.#options.dataDir);
	}

	/** Add one part at `offset`; offset 0 starts over and names a new upload. */
	async append(part: Buffer, offset: number, id?: string): Promise<{ id: string; received: number }> {
		return this.#alone(async () => {
			const { dataDir, freeBytes = freeOnDisk } = this.#options;
			const file = join(workDir(dataDir), "upload");
			if (offset !== 0 && (this.#upload === undefined || this.#upload.id !== id || this.#upload.received !== offset)) {
				refuse("The upload was interrupted. Start the import again.", 409);
			}
			if ((await freeBytes(dataDir)) < part.length + SPARE_BYTES) refuse("Not enough free space for the file.", 507);
			if (offset === 0) {
				this.#upload = undefined;
				await rm(workDir(dataDir), { recursive: true, force: true });
				await mkdir(workDir(dataDir), { mode: 0o700 });
				await writeFile(file, part, { mode: 0o600, flag: "wx" });
				this.#upload = { id: randomUUID(), received: part.length };
			} else {
				// A failed write may have added some bytes: this upload cannot go on then.
				const upload = this.#upload!;
				this.#upload = undefined;
				await appendFile(file, part);
				this.#upload = { id: upload.id, received: offset + part.length };
			}
			return { ...this.#upload };
		});
	}

	/** Check the uploaded file and make it ready for the next start. A refusal keeps the upload: the code can be typed again. */
	async finish(id: string, code: string, uploader: Uploader): Promise<void> {
		await this.#alone(async () => {
			if (this.#upload === undefined || this.#upload.id !== id) refuse("The upload is not there any more. Start the import again.", 409);
			await this.#stage(code.trim(), uploader);
			this.#ready = true;
		});
	}

	async #stage(code: string, uploader: Uploader): Promise<void> {
		const { dataDir, freeBytes = freeOnDisk } = this.#options;
		const work = workDir(dataDir);
		const staged = join(work, "new");
		const source = await readSource(join(work, "upload"), code);
		await authenticate(source);
		let bytes = 0;
		await walk(source, async (_path, size, content) => {
			bytes += size;
			for await (const _ of content);
		});
		if ((await freeBytes(dataDir)) < bytes + SPARE_BYTES) refuse(`Not enough free space: the file holds ${Math.ceil(bytes / (1024 * 1024))} MB.`, 507);
		try {
			await rm(staged, { recursive: true, force: true });
			await mkdir(staged, { mode: 0o700 });
			await walk(source, (path, _size, content) => unpack(join(staged, path), content));
			checkDatabases(staged, uploader);
			for (const entry of await readdir(staged, { recursive: true, withFileTypes: true })) {
				if (entry.isDirectory()) sync(join(entry.parentPath, entry.name));
			}
			sync(staged);
			// Asked again: the check takes a while, and work done meanwhile must stay. Nothing is awaited up to READY.
			if (!isEmpty(dataDir)) refuse(NOT_EMPTY, 409);
			writeFileSync(`${readyMark(dataDir)}.part`, "", { mode: 0o600 });
			sync(`${readyMark(dataDir)}.part`);
			renameSync(`${readyMark(dataDir)}.part`, readyMark(dataDir));
			sync(work);
			sync(dataDir);
		} catch (error) {
			await rm(staged, { recursive: true, force: true });
			throw error;
		}
	}

	/** One request at a time, and only on an empty install: checked on every one. */
	async #alone<T>(run: () => Promise<T>): Promise<T> {
		if (this.#ready) refuse("Jeffi restarts now.", 409);
		if (this.#busy) refuse("Another upload is running.", 409);
		this.#busy = true;
		try {
			if (!isEmpty(this.#options.dataDir)) refuse(NOT_EMPTY, 409);
			return await run();
		} finally {
			this.#busy = false;
		}
	}
}
