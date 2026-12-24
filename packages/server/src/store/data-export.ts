/**
 * "Export your data", the writing side: one encrypted file with everything an install keeps (read by data-import.ts).
 *
 *   line 1   {"format":"jeffi-data","version":1,"app":…,"created":…,"iv":<base64, 12 bytes>}\n   (authenticated, AAD)
 *   then     AES-256-GCM( gzip( records ) ), and the 16-byte tag as the last bytes of the file
 *   record   4 bytes (big endian): length of the JSON {"path","size"}; the JSON; `size` bytes. A length of 0 ends.
 *
 * The export code is the 32-byte key as base64url. It is returned once and kept nowhere.
 *
 * Both databases are copied with `VACUUM INTO`: rows still in a -wal are in the copy, and unused pages, where the bytes
 * of deleted chats can remain, are not. The live files are not touched. The readable copies live in `<data>/export/out/`
 * only until they are in the file; the guard keeps the agent's tools out of `<data>/export`.
 */
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { constants, createWriteStream, rmSync } from "node:fs";
import { appendFile, chmod, lstat, mkdir, open, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { createGzip } from "node:zlib";
import { SETTINGS_DB_FILE } from "./db.ts";

export const AGENT_DB_FILE = "agent.sqlite";
/** Both databases, under their own names; always the first records of the file. */
export const DATABASES: readonly string[] = [SETTINGS_DB_FILE, AGENT_DB_FILE];
/** Folders of the data dir that go into the file, as they are. */
const FOLDERS: readonly string[] = ["ssh", "bw", "audit", "outputs", "browser", "mcp/config", "claude", "home"];
/** Everything that goes in, by top-level name or below it. */
export const DATA_IN: readonly string[] = [...DATABASES, ...FOLDERS];
/**
 * What stays behind: programs built for this machine (they are fetched again), diagnostic logs, the Supervisor's
 * options, files no code reads, and what the database copies already hold.
 */
export const DATA_OUT: readonly string[] = [
	"packages",
	"npm",
	"bin",
	"logs",
	"options.json",
	"export",
	"import",
	...DATABASES.flatMap((name) => [`${name}-wal`, `${name}-shm`]),
];
/** Download caches of the command-line tools. */
const CACHES: readonly string[] = ["claude/.cache", "claude/.npm", "home/.cache", "home/.npm"];
/** The same for a local MCP server, whose HOME is its config folder (mcp/child-env.ts). */
const MCP_CACHE = /^mcp\/config\/[^/]+\/\.(cache|npm)$/;
/** Written from the trust store at every start (hosts/key-trust.ts), with the temporary files of that write. */
const KNOWN_HOSTS = /^ssh\/known_hosts(\.[^/]*)?$/;
/** O_NOFOLLOW and O_NONBLOCK: what was a plain file when listed may be a link or a pipe by now. */
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const CHUNK = 64 * 1024;
export const SPARE_BYTES = 16 * 1024 * 1024;

/** A path the file never carries, although its folder goes in. */
const leftOut = (path: string): boolean => CACHES.includes(path) || MCP_CACHE.test(path) || KNOWN_HOSTS.test(path);

/** Whether a record of this name may be in the file: a database, or a kept path below one of the folders. */
export function isExported(path: string): boolean {
	if (DATABASES.includes(path)) return true;
	const parts = path.split("/");
	if (parts.some((part) => part === "" || part === "." || part === ".." || part.includes("\0"))) return false;
	if (!FOLDERS.some((folder) => path.startsWith(`${folder}/`))) return false;
	return !parts.some((_, i) => leftOut(parts.slice(0, i + 1).join("/")));
}

/** A refusal or failure the admin is told about; `status` is the HTTP answer. */
export class DataExportError extends Error {
	override name = "DataExportError";
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export interface ExportFile {
	/** Random per build: the download asks for it, so a page never gets the file another code opens. */
	id: string;
	path: string;
	size: number;
	/** The name the download is saved under. */
	name: string;
}

export interface ExportMade {
	code: string;
	id: string;
	size: number;
	files: number;
	/** Links, sockets and other things that are not plain files or folders. */
	skipped: number;
}

export interface DataExportOptions {
	dataDir: string;
	appVersion: string;
	now?: () => number;
	freeBytes?: (dir: string) => Promise<number>;
}

interface Found {
	files: string[];
	bytes: number;
	skipped: number;
	written: number;
}

export const freeOnDisk = async (dir: string): Promise<number> => {
	const fs = await statfs(dir);
	return fs.bavail * fs.bsize;
};

const missing = (error: unknown): undefined => {
	if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
	throw error;
};

/** Every plain file at or below `path` (relative to the data dir, "/" separated). Links are never followed. */
async function collect(dataDir: string, path: string, found: Found): Promise<void> {
	if (leftOut(path)) return;
	const info = await lstat(join(dataDir, path)).catch(missing);
	if (info === undefined) return;
	if (info.isFile()) {
		found.files.push(path);
		found.bytes += info.size;
	} else if (info.isDirectory()) {
		for (const name of (await readdir(join(dataDir, path))).sort()) await collect(dataDir, `${path}/${name}`, found);
	} else found.skipped++;
}

/** One record. The size is decided once: a file that grew is cut there, one that shrank fails the whole build. */
async function* record(path: string, source: string, found: Found): AsyncGenerator<Buffer> {
	const handle = await open(source, READ).catch(missing);
	if (handle === undefined) return;
	try {
		const info = await handle.stat();
		if (!info.isFile()) {
			found.skipped++;
			return;
		}
		const head = Buffer.from(JSON.stringify({ path, size: info.size }));
		const length = Buffer.alloc(4);
		length.writeUInt32BE(head.length);
		yield Buffer.concat([length, head]);
		for (let left = info.size; left > 0; ) {
			const chunk = Buffer.allocUnsafe(Math.min(left, CHUNK));
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
			if (bytesRead === 0) throw new DataExportError(500, `${path} changed while it was read. Try again.`);
			left -= bytesRead;
			yield chunk.subarray(0, bytesRead);
		}
		found.written++;
	} finally {
		await handle.close();
	}
}

/** A compact copy of a database in use (live rows only, one consistent snapshot) in one-file mode, so it is complete without a -wal. */
async function copyDatabase(source: string, target: string): Promise<void> {
	await writeFile(target, "", { mode: 0o600 });
	const from = new DatabaseSync(source, { readOnly: true });
	try {
		from.prepare("VACUUM INTO ?").run(target);
	} finally {
		from.close();
	}
	const copy = new DatabaseSync(target);
	try {
		copy.exec("PRAGMA journal_mode = DELETE");
	} finally {
		copy.close();
	}
}

async function* records(dataDir: string, work: string, found: Found): AsyncGenerator<Buffer> {
	for (const name of DATABASES) {
		const copy = join(work, name);
		await copyDatabase(join(dataDir, name), copy);
		yield* record(name, copy, found);
		await rm(copy);
	}
	for (const path of found.files) yield* record(path, join(dataDir, path), found);
	yield Buffer.alloc(4);
}

export class DataExport {
	readonly #options: DataExportOptions;
	readonly #work: string;
	#building = false;
	#ready: ExportFile | undefined;

	/** Removes what an earlier run left behind: after a power cut that may be a readable database copy. */
	constructor(options: DataExportOptions) {
		this.#options = options;
		this.#work = join(options.dataDir, "export", "out");
		rmSync(this.#work, { recursive: true, force: true });
	}

	/** The file waiting to be downloaded. */
	ready(): ExportFile | undefined {
		return this.#ready;
	}

	/** After a complete download. A newer file is left alone. */
	async discard(file: ExportFile): Promise<void> {
		if (this.#ready?.path === file.path) this.#ready = undefined;
		await rm(file.path, { force: true });
	}

	async build(): Promise<ExportMade> {
		if (this.#building) throw new DataExportError(409, "A file is already being made. When it is done, export again to get a new code.");
		this.#building = true;
		try {
			this.#ready = undefined;
			await rm(this.#work, { recursive: true, force: true });
			await mkdir(this.#work, { recursive: true, mode: 0o700 });
			await chmod(this.#work, 0o700);
			return await this.#write();
		} catch (error) {
			await rm(this.#work, { recursive: true, force: true });
			throw error;
		} finally {
			this.#building = false;
		}
	}

	async #write(): Promise<ExportMade> {
		const { dataDir, appVersion, now = Date.now, freeBytes = freeOnDisk } = this.#options;
		const found: Found = { files: [], bytes: 0, skipped: 0, written: 0 };
		for (const folder of FOLDERS) await collect(dataDir, folder, found);
		await this.#checkSpace(found.bytes, await freeBytes(dataDir));

		const key = randomBytes(32);
		const iv = randomBytes(12);
		const created = new Date(now()).toISOString();
		const header = Buffer.from(`${JSON.stringify({ format: "jeffi-data", version: 1, app: appVersion, created, iv: iv.toString("base64") })}\n`);
		const cipher = createCipheriv("aes-256-gcm", key, iv);
		cipher.setAAD(header);
		const id = randomUUID();
		const part = join(this.#work, `${id}.part`);
		await writeFile(part, header, { mode: 0o600, flag: "wx" });
		await pipeline(Readable.from(records(dataDir, this.#work, found), { objectMode: false }), createGzip(), cipher, createWriteStream(part, { flags: "a" }));
		await appendFile(part, cipher.getAuthTag());
		const path = join(this.#work, `${id}.jeffi-data`);
		await rename(part, path);
		const { size } = await stat(path);
		this.#ready = { id, path, size, name: `jeffi-data-${created.slice(0, 10)}.jeffi-data` };
		return { code: key.toString("base64url"), id, size, files: found.written, skipped: found.skipped };
	}

	/** The worst case: nothing compresses, and one database copy lies beside the growing file. */
	async #checkSpace(folderBytes: number, free: number): Promise<void> {
		let needed = folderBytes + SPARE_BYTES;
		for (const name of DATABASES) {
			for (const suffix of ["", "-wal"]) needed += 2 * ((await stat(join(this.#options.dataDir, `${name}${suffix}`)).catch(missing))?.size ?? 0);
		}
		const mb = (bytes: number) => `${Math.ceil(bytes / (1024 * 1024))} MB`;
		if (free < needed) throw new DataExportError(507, `Not enough free space: the file can need ${mb(needed)} and ${mb(free)} is free.`);
	}
}
