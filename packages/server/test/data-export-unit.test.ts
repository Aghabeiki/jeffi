/** "Export your data" (src/store/data-export.ts): what the file holds, what it leaves out, and what stays on disk. */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadGuard } from "../src/config/guard.ts";
import { DataExport } from "../src/store/data-export.ts";
import { removeDir, tempDir, testConfig } from "./helpers.ts";
import { readExportFile } from "./data-export-reader.ts";

/** A file named here is emptied right after the writer has decided its size. */
const shrink = vi.hoisted(() => ({ path: "" }));
vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof import("node:fs/promises")>();
	const open: typeof real.open = async (path, flags, mode) => {
		const handle = await real.open(path, flags, mode);
		if (String(path) !== shrink.path) return handle;
		const stat = handle.stat.bind(handle);
		return Object.assign(handle, {
			stat: async () => {
				const info = await stat();
				truncateSync(String(path), 0);
				return info;
			},
		});
	};
	return { ...real, open };
});

const dirs: string[] = [];
const closers: (() => void)[] = [];
afterEach(async () => {
	shrink.path = "";
	for (const close of closers.splice(0)) close();
	for (const dir of dirs.splice(0)) await removeDir(dir);
});

const IN_FILES = ["ssh/id_ed25519", "bw/data.json", "audit/2026-12-24.jsonl", "outputs/mcp/a/one.txt", "browser/7/shots/s.png", "mcp/config/cmdb/auth.json", "mcp/config/cmdb/deeper/.npm/kept", "claude/.credentials.json", "home/.config/tool/conf", "home/empty"];
const OUT_FILES = ["ssh/known_hosts", "packages/p/index.js", "npm/bin/claude", "bin/tool", "logs/diagnostics-2026-12-24-0001.jsonl", "options.json", "mcp/installed/x/run", "mcp/python/y", "mcp/staging/z", "claude/.cache/c", "claude/.npm/c", "home/.cache/c", "home/.npm/c", "mcp/config/cmdb/.npm/_npx/c", "mcp/config/cmdb/.cache/c", "export/in/x", "import/upload", "unknown-file"];

const put = (dir: string, path: string, content: string | Buffer) => {
	mkdirSync(dirname(join(dir, path)), { recursive: true });
	writeFileSync(join(dir, path), content);
};

/** A database in use: its rows are in the -wal only, and the connection stays open. */
function liveDatabase(dir: string, name: string, value: string): void {
	const db = new DatabaseSync(join(dir, name));
	db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
	db.exec("CREATE TABLE t (v TEXT)");
	db.prepare("INSERT INTO t (v) VALUES (?)").run(value);
	closers.push(() => db.close());
}

async function dataDir(): Promise<string> {
	const dir = await tempDir("jeffi-export-");
	dirs.push(dir);
	liveDatabase(dir, "jeffi.sqlite", "setting-row");
	liveDatabase(dir, "agent.sqlite", "chat-row");
	for (const path of IN_FILES) put(dir, path, path === "home/empty" ? "" : path === "browser/7/shots/s.png" ? Buffer.alloc(200_000, 7) : `content of ${path}`);
	for (const path of OUT_FILES) put(dir, path, "left behind");
	return dir;
}

const exporter = (dir: string, extra: { freeBytes?: () => Promise<number> } = {}) => new DataExport({ dataDir: dir, appVersion: "1.0.0", ...extra });

async function made(dir: string) {
	const data = exporter(dir);
	const result = await data.build();
	const file = data.ready()!;
	return { data, result, file, bytes: readFileSync(file.path) };
}

const workFiles = (dir: string): string[] => (existsSync(join(dir, "export", "out")) ? readdirSync(join(dir, "export", "out")) : []);

function rows(dir: string, name: string, bytes: Buffer): unknown[] {
	const path = join(dir, `read-${name}`);
	writeFileSync(path, bytes);
	const db = new DatabaseSync(path);
	try {
		expect(db.prepare("PRAGMA journal_mode").get()).toEqual(expect.objectContaining({ journal_mode: "delete" }));
		return db.prepare("SELECT v FROM t").all().map((row) => row.v);
	} finally {
		db.close();
	}
}

describe("the data export file", () => {
	it("holds both databases with their -wal rows and every kept file, and nothing else; only the file stays on disk", async () => {
		const dir = await dataDir();
		expect(statSync(join(dir, "jeffi.sqlite-wal")).size).toBeGreaterThan(0);
		const { result, file, bytes } = await made(dir);
		const { header, files } = readExportFile(bytes, result.code);
		expect(header).toMatchObject({ format: "jeffi-data", version: 1, app: "1.0.0" });
		expect(Buffer.from(header.iv, "base64")).toHaveLength(12);
		expect([...files.keys()].sort()).toEqual(["jeffi.sqlite", "agent.sqlite", ...IN_FILES].sort());
		for (const path of IN_FILES) expect(files.get(path)!.equals(readFileSync(join(dir, path))), path).toBe(true);
		expect(rows(dir, "jeffi.sqlite", files.get("jeffi.sqlite")!)).toEqual(["setting-row"]);
		expect(rows(dir, "agent.sqlite", files.get("agent.sqlite")!)).toEqual(["chat-row"]);
		expect(result).toMatchObject({ size: bytes.length, files: IN_FILES.length + 2, skipped: 0 });
		expect(Buffer.from(result.code, "base64url")).toHaveLength(32);
		expect(bytes.includes(result.code)).toBe(false);
		expect(workFiles(dir)).toEqual([file.path.split("/").at(-1)]);
		expect(statSync(file.path).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, "export", "out")).mode & 0o777).toBe(0o700);
	});

	it("does not carry the bytes of deleted rows, which stay in unused pages of the live database", async () => {
		const dir = await dataDir();
		const live = new DatabaseSync(join(dir, "agent.sqlite"));
		closers.push(() => live.close());
		live.exec("PRAGMA secure_delete = OFF; PRAGMA wal_autocheckpoint = 0");
		live.prepare("INSERT INTO t (v) VALUES (?)").run("forgotten-word ".repeat(2000));
		live.exec("DELETE FROM t WHERE v LIKE 'forgotten%'");
		const { result, bytes } = await made(dir);
		const copy = readExportFile(bytes, result.code).files.get("agent.sqlite")!;
		expect(copy.includes("forgotten-word")).toBe(false);
		expect(rows(dir, "agent.sqlite", copy)).toEqual(["chat-row"]);
	});

	it("is refused with another code, and with one byte changed in the header, the body or the tag", async () => {
		const dir = await dataDir();
		const { result, bytes } = await made(dir);
		expect(() => readExportFile(bytes, Buffer.alloc(32, 1).toString("base64url"))).toThrow();
		for (const at of [bytes.indexOf("1.0.0"), bytes.indexOf("\n") + 20, bytes.length - 1]) {
			const changed = Buffer.from(bytes);
			changed[at]! ^= 1;
			expect(() => readExportFile(changed, result.code), `byte ${at}`).toThrow(/authenticate/);
		}
	});

	it("leaves out links and sockets, and counts them", async () => {
		const dir = await dataDir();
		symlinkSync("/etc/hostname", join(dir, "ssh", "link"));
		symlinkSync(join(dir, "packages"), join(dir, "home", "folder-link"));
		const socket = createServer();
		await new Promise<void>((resolve) => socket.listen(join(dir, "home", "sock"), resolve));
		closers.push(() => socket.close());
		const { result, bytes } = await made(dir);
		expect(result.skipped).toBe(3);
		expect([...readExportFile(bytes, result.code).files.keys()].filter((path) => /link|sock/.test(path))).toEqual([]);
	});

	it("fails plainly when a file shrinks while it is read, and leaves nothing", async () => {
		const dir = await dataDir();
		shrink.path = join(dir, "browser/7/shots/s.png");
		const data = exporter(dir);
		await expect(data.build()).rejects.toThrow("browser/7/shots/s.png changed while it was read");
		expect(data.ready()).toBeUndefined();
		expect(workFiles(dir)).toEqual([]);
	});

	it("leaves no readable database copy after a failure in the middle", async () => {
		const dir = await dataDir();
		closers.splice(0).forEach((close) => close());
		writeFileSync(join(dir, "agent.sqlite"), "not a database, so the second copy fails".repeat(200));
		await expect(exporter(dir).build()).rejects.toThrow();
		expect(existsSync(join(dir, "export", "out"))).toBe(false);
	});

	it("says before it starts that there is not enough free space", async () => {
		const dir = await dataDir();
		const data = exporter(dir, { freeBytes: async () => 1024 * 1024 });
		await expect(data.build()).rejects.toMatchObject({ status: 507, message: expect.stringMatching(/^Not enough free space: .* 1 MB is free\.$/) });
		expect(workFiles(dir)).toEqual([]);
	});

	it("makes one file at a time", async () => {
		const dir = await dataDir();
		const data = exporter(dir);
		const first = data.build();
		await expect(data.build()).rejects.toMatchObject({ status: 409, message: "A file is already being made. When it is done, export again to get a new code." });
		await first;
		await expect(data.build()).resolves.toBeDefined();
		expect(workFiles(dir)).toHaveLength(1);
	});

	it("removes what an earlier run left behind, at start and before a new file", async () => {
		const dir = await dataDir();
		put(dir, "export/out/jeffi.sqlite", "a readable copy left by a power cut");
		const data = exporter(dir);
		expect(existsSync(join(dir, "export", "out"))).toBe(false);
		put(dir, "export/out/stray", "x");
		await data.build();
		expect(workFiles(dir)).toEqual([data.ready()!.path.split("/").at(-1)]);
	});

	it("is out of reach of the agent's tools, like ssh/", async () => {
		const dir = await dataDir();
		const guard = await loadGuard(testConfig(dir, [{ name: "self", host: "127.0.0.1", tier: "lab", tags: [] }]));
		closers.push(() => void guard.close?.());
		for (const path of [join(dir, "export", "out", "x.jeffi-data"), join(dir, "export", "out", "jeffi.sqlite")]) {
			for (const tool of ["read", "write"]) {
				const call = { tool, arguments: { host: "self", path, content: "x" }, host: { name: "self", tier: "lab" as const, tags: [] }, origin: "interactive" as const, conversationId: "1", callId: "c" };
				expect(guard.evaluate(call), `${tool} ${path}`).toMatchObject({ action: "ask", class: expect.not.stringMatching(/^read$/) });
			}
		}
	});
});
