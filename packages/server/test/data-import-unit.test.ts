/** "Import your data" (src/store/data-import.ts): what is taken, what is refused, and the swap at the next start. */
import { cpSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { restartServer } from "../src/api/data-import-file.ts";
import { loadGuard } from "../src/config/guard.ts";
import { applyPendingImport, DataImport, type Uploader } from "../src/store/data-import.ts";
import { all, exportOf, HOST_ROW, install, put, seal, send, sql, tree, upload } from "./data-import-rig.ts";
import { removeDir, tempDir, testConfig } from "./helpers.ts";

const dirs: string[] = [];
const closers: (() => void)[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const close of closers.splice(0)) close();
	for (const dir of dirs.splice(0)) await removeDir(dir);
});

const FILES = ["ssh/id_ed25519", "bw/data.json", "audit/a.jsonl", "outputs/mcp/one.txt", "browser/7/s.png", "mcp/config/cmdb/auth.json", "claude/.credentials.json", "home/empty"];

/** Two first starts, made once (a password hash is slow) and copied for each use. */
const templates = new Map<string, string>();
beforeAll(async () => {
	for (const username of ["boss", "fresh"]) {
		const dir = await tempDir("jeffi-import-template-");
		templates.set(username, dir);
		await install(dir, username);
	}
});
afterAll(async () => {
	for (const dir of templates.values()) await removeDir(dir);
});

async function newDir(username: "boss" | "fresh"): Promise<string> {
	const dir = await tempDir("jeffi-import-");
	dirs.push(dir);
	cpSync(templates.get(username)!, dir, { recursive: true });
	return dir;
}

/** The install the file comes from, with a host and files; `change` edits it before the export. */
async function source(change: (dir: string) => void = () => undefined): Promise<{ dir: string; bytes: Buffer; code: string }> {
	const dir = await newDir("boss");
	sql(dir, "jeffi.sqlite", HOST_ROW);
	for (const path of FILES) put(dir, path, path === "home/empty" ? "" : `source ${path}`);
	change(dir);
	return { dir, ...(await exportOf(dir)) };
}

async function target(): Promise<{ dir: string; data: DataImport }> {
	const dir = await newDir("fresh");
	put(dir, "ssh/id_ed25519", "the new install's own key");
	put(dir, "ssh/known_hosts", "old");
	put(dir, "mcp/installed/x", "a program stays");
	return { dir, data: new DataImport({ dataDir: dir }) };
}

const usernames = (dir: string) => all(dir, "jeffi.sqlite", "SELECT username FROM users").map((row) => row.username);
/** Everything a refusal must leave as it was: all but the upload itself (and the database side files of reading). */
const live = (dir: string) => tree(dir, /^import\/|-(wal|shm)$/);

async function refused(file: { bytes: Buffer; code: string }, message: RegExp, uploader: Uploader = {}): Promise<void> {
	const { dir, data } = await target();
	const before = live(dir);
	await expect(send(data, file, uploader)).rejects.toThrow(message);
	expect(live(dir)).toEqual(before);
	expect(existsSync(join(dir, "import", "new"))).toBe(false);
	expect(existsSync(join(dir, "import", "READY"))).toBe(false);
}

describe("a round trip", () => {
	it("puts the other install's data in place at the next start, without its sessions", async () => {
		const from = await source((dir) => {
			// A row that is in the -wal only.
			const db = new DatabaseSync(join(dir, "jeffi.sqlite"));
			closers.push(() => db.close());
			db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO secrets (name, value, updated_at) VALUES ('wal-only', 'x', 1)");
		});
		const { dir, data } = await target();
		const before = live(dir);
		await data.finish(await upload(data, from.bytes, 4), `  ${from.code}\n`, {});
		expect(live(dir)).toEqual(before);
		expect(data.empty()).toBe(false);

		expect(applyPendingImport(dir)).toBe(true);
		expect(usernames(dir)).toEqual(["boss"]);
		expect(all(dir, "jeffi.sqlite", "SELECT name FROM hosts")).toEqual([{ name: "web-1" }]);
		expect(all(dir, "jeffi.sqlite", "SELECT name FROM secrets WHERE name = 'wal-only'")).toHaveLength(1);
		expect(all(dir, "jeffi.sqlite", "SELECT * FROM sessions")).toEqual([]);
		for (const path of FILES) {
			expect(readFileSync(join(dir, path)).equals(readFileSync(join(from.dir, path))), path).toBe(true);
			expect(statSync(join(dir, path)).mode & 0o777, path).toBe(0o600);
		}
		expect(statSync(join(dir, "ssh")).mode & 0o777).toBe(0o700);
		expect(existsSync(join(dir, "ssh", "known_hosts"))).toBe(false);
		expect(existsSync(join(dir, "mcp", "installed", "x"))).toBe(true);
		expect(existsSync(join(dir, "import"))).toBe(false);
		expect(applyPendingImport(dir)).toBe(false);
	});

	// A file of 1.0.0 or 1.1.0 has only the first migration; one may also hold the class that was removed.
	it.each([
		["a 1.1.0 file", '{"interactive":{"write":{"lab":"ask"}}}'],
		["a file with the removed class", '{"interactive":{"write":{"lab":"ask"},"forbidden":{"lab":"deny"}}}'],
		["a file with rules that cannot be read", '{"interactive":{"nonsense":"deny"}}'],
	])("takes %s and migrates its database", async (_what, policy) => {
		const from = await source((dir) => {
			sql(dir, "jeffi.sqlite", `INSERT INTO settings (section, value, revision, updated_at) VALUES ('policy', '${policy}', 1, 1)`);
			sql(dir, "jeffi.sqlite", "DELETE FROM schema_migrations WHERE id <> '0001_initial'; DROP TABLE mqtt_install");
			for (const column of ["removed_at", "removed_by", "removed_how", "removed_slug", "draft_rejected_at"]) sql(dir, "jeffi.sqlite", `ALTER TABLE applets DROP COLUMN ${column}`);
		});
		const { dir, data } = await target();
		await send(data, from);
		applyPendingImport(dir);
		const [row] = all(dir, "jeffi.sqlite", "SELECT value FROM settings WHERE section = 'policy'");
		expect(row!.value).not.toContain("forbidden");
		expect(all(dir, "jeffi.sqlite", "SELECT id FROM schema_migrations")).toHaveLength(5);
	});

	it("is not overruled by a -wal left beside the old database", async () => {
		const from = await source();
		const { dir, data } = await target();
		// A -wal as a power cut leaves it: with changes its database file does not hold yet.
		const db = new DatabaseSync(join(dir, "jeffi.sqlite"));
		db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO secrets (name, value, updated_at) VALUES ('old', 'x', 1)");
		const wal = readFileSync(join(dir, "jeffi.sqlite-wal"));
		await send(data, from);
		db.close();
		writeFileSync(join(dir, "jeffi.sqlite-wal"), wal);

		applyPendingImport(dir);
		expect(usernames(dir)).toEqual(["boss"]);
		expect(all(dir, "jeffi.sqlite", "SELECT name FROM secrets WHERE name = 'old'")).toEqual([]);
	});

	it("finishes the swap after a stop at any step", async () => {
		const from = await source();
		const { dir, data } = await target();
		await send(data, from);
		const copy = async () => {
			const to = await tempDir("jeffi-import-stop-");
			dirs.push(to);
			cpSync(dir, to, { recursive: true });
			return to;
		};
		const whole = await copy();
		let steps = 0;
		applyPendingImport(whole, () => void steps++);
		expect(steps).toBeGreaterThan(15);
		const expected = tree(whole, /-shm$/);
		for (let stop = 1; stop <= steps; stop++) {
			const cut = await copy();
			let at = 0;
			expect(() =>
				applyPendingImport(cut, () => {
					if (++at === stop) throw new Error("power cut");
				}),
			).toThrow("power cut");
			applyPendingImport(cut);
			expect(tree(cut, /-shm$/), `stopped at step ${stop}`).toEqual(expected);
			expect(existsSync(join(cut, "import"))).toBe(false);
		}
	});

	it("drops an unfinished upload at the start and leaves the data alone", async () => {
		const from = await source();
		const { dir, data } = await target();
		const before = live(dir);
		await upload(data, from.bytes);
		put(dir, "import/new/jeffi.sqlite", "half unpacked");
		expect(applyPendingImport(dir)).toBe(false);
		expect(existsSync(join(dir, "import"))).toBe(false);
		expect(live(dir)).toEqual(before);
	});
});

describe("a file that is not taken", () => {
	it("is refused the same way for a wrong code, a changed byte and a cut file, and the right code still works after", async () => {
		const from = await source();
		const same = /^The code is wrong, or the file is damaged or not complete\. Nothing was changed\.$/;
		for (const code of [Buffer.alloc(32, 1).toString("base64url"), "short", ""]) await refused({ bytes: from.bytes, code }, same);
		const flipped = Buffer.from(from.bytes);
		flipped[Math.floor(flipped.length / 2)]! ^= 1;
		await refused({ bytes: flipped, code: from.code }, same);
		await refused({ bytes: from.bytes.subarray(0, from.bytes.length - 40), code: from.code }, same);

		const { data } = await target();
		const id = await upload(data, from.bytes);
		await expect(data.finish(id, "A".repeat(43), {})).rejects.toThrow(same);
		await expect(data.finish(id, from.code, {})).resolves.toBeUndefined();
	});

	it("is refused when it is something else", async () => {
		for (const bytes of [Buffer.from("hello\n"), Buffer.from('{"format":"jeffi-settings"}\n0123456789012345678'), Buffer.from("x".repeat(3000))]) {
			await refused({ bytes, code: "A".repeat(43) }, /not a Jeffi data file/);
		}
		await refused(seal([], { version: 2 }), /newer version/);
	});

	it("is refused for a name outside the list, a repeat, or a missing database, and writes nothing outside", async () => {
		const good: [string, string][] = [["jeffi.sqlite", "a"], ["agent.sqlite", "b"]];
		const names = ["../x", "ssh/../../x", "/etc/x", "ssh//x", "unknown", "packages/p", "ssh", "ssh/known_hosts", "home/.cache/c", "import/READY", "jeffi.sqlite-wal", "jeffi.sqlite"];
		for (const name of names) await refused(seal([...good, [name, "evil"]]), /does not accept/);
		await refused(seal([...good, ["home/a", "1"], ["home/a/b", "2"]]), /does not accept/);
		await refused(seal([["jeffi.sqlite", "a"]]), /does not accept/);
		for (const dir of dirs) expect(existsSync(join(dir, "x"))).toBe(false);
	});

	it.each([
		["jeffi.sqlite", "INSERT INTO schema_migrations (id, applied_at) VALUES ('0009_later', 1)", /newer version/],
		["jeffi.sqlite", "DELETE FROM schema_migrations", /damaged or not complete/],
		["jeffi.sqlite", "DROP TABLE applet_kv", /damaged or not complete/],
		["jeffi.sqlite", "DROP INDEX applet_versions_draft", /damaged or not complete/],
		["jeffi.sqlite", "ALTER TABLE settings ADD COLUMN more TEXT", /damaged or not complete/],
		["agent.sqlite", "UPDATE durable_schema SET version = 99", /newer version/],
		["agent.sqlite", "DROP TABLE durable_schema", /damaged or not complete/],
	] as const)("is refused when %s was changed by: %s", async (name, statement, message) => {
		await refused(await source((dir) => sql(dir, name, statement)), message);
	});

	it("is refused when an index does not match its table, which only the integrity check notices", async () => {
		const dir = await newDir("boss");
		sql(dir, "jeffi.sqlite", "INSERT INTO secrets (name, value, updated_at) VALUES ('marker-a', 'x', 1); PRAGMA journal_mode = DELETE");
		sql(dir, "agent.sqlite", "PRAGMA journal_mode = DELETE");
		const database = readFileSync(join(dir, "jeffi.sqlite"));
		// The name is stored twice, in the table and in its index: change one of them.
		const at = database.indexOf("marker-a");
		expect(database.lastIndexOf("marker-a")).toBeGreaterThan(at);
		database.write("marker-b", at);
		await refused(seal([["jeffi.sqlite", database], ["agent.sqlite", readFileSync(join(dir, "agent.sqlite"))]]), /database in the file is damaged/);
	});

	it("is refused when its databases are not databases", async () => {
		await refused(seal([["jeffi.sqlite", "not a database".repeat(100)], ["agent.sqlite", "nor this".repeat(100)]]), /damaged or not complete/);
	});

	it("is refused when the uploader could not sign in as an admin afterwards", async () => {
		const none = /no admin with a password/;
		await refused(await source((dir) => sql(dir, "jeffi.sqlite", "UPDATE users SET role = 'member'")), none);
		await refused(await source((dir) => sql(dir, "jeffi.sqlite", "UPDATE users SET disabled = 1")), none);
		await refused(await source((dir) => sql(dir, "jeffi.sqlite", "UPDATE users SET password_hash = NULL, ha_user_id = 'ha-1'")), none);
	});

	it("is refused when a Home Assistant person is not an admin in it, and taken when they are", async () => {
		const none = /no admin with a password/;
		const linked = await source((dir) => sql(dir, "jeffi.sqlite", "UPDATE users SET ha_user_id = 'ha-1'"));
		await refused(linked, /not an admin in this file/, { haUserId: "ha-2" });
		const { data } = await target();
		await expect(send(data, linked, { haUserId: "ha-1" })).resolves.toBeUndefined();
	});

	it("is refused when it would not fit", async () => {
		const from = await source();
		const { dir } = await target();
		await expect(new DataImport({ dataDir: dir, freeBytes: async () => 1024 }).append(from.bytes, 0)).rejects.toMatchObject({ status: 507 });
		let free = Number.MAX_SAFE_INTEGER;
		const data = new DataImport({ dataDir: dir, freeBytes: async () => free });
		const id = await upload(data, from.bytes);
		free = 1024;
		await expect(data.finish(id, from.code, {})).rejects.toMatchObject({ status: 507 });
		expect(existsSync(join(dir, "import", "new"))).toBe(false);
	});
});

describe("an upload", () => {
	it("works only on an empty install, asked on every request", async () => {
		const used = [
			["jeffi.sqlite", HOST_ROW],
			["jeffi.sqlite", "INSERT INTO applets (slug) VALUES ('a')"],
			["agent.sqlite", `INSERT INTO entries (id, conversation_id, commit_seq, record) VALUES (1, 1, 1, '{"kind":"jeffi.user"}')`],
			["agent.sqlite", `INSERT INTO submissions (id, conversation_id, status, record) VALUES (1, 1, 'queued', '{}')`],
		] as const;
		for (const [name, statement] of used) {
			const { dir, data } = await target();
			const first = await data.append(Buffer.from("abc"), 0);
			sql(dir, name, statement);
			const not = { status: 409, message: "Importing works only on a new, empty Jeffi." };
			expect(data.empty(), statement).toBe(false);
			await expect(data.append(Buffer.from("def"), 3, first.id), statement).rejects.toMatchObject(not);
			await expect(data.append(Buffer.from("abc"), 0), statement).rejects.toMatchObject(not);
			await expect(data.finish(first.id, "A".repeat(43), {}), statement).rejects.toMatchObject(not);
		}
	});

	it("keeps work done while the file was checked, and refuses the import", async () => {
		const from = await source();
		const { dir } = await target();
		let meanwhile = () => undefined as void;
		// The free space is asked for between the first "empty" check and the end.
		const data = new DataImport({
			dataDir: dir,
			freeBytes: async () => {
				meanwhile();
				return Number.MAX_SAFE_INTEGER;
			},
		});
		const id = await upload(data, from.bytes);
		meanwhile = () => sql(dir, "jeffi.sqlite", HOST_ROW);
		await expect(data.finish(id, from.code, {})).rejects.toMatchObject({ status: 409, message: "Importing works only on a new, empty Jeffi." });
		expect(existsSync(join(dir, "import", "new"))).toBe(false);
		expect(existsSync(join(dir, "import", "READY"))).toBe(false);
		expect(applyPendingImport(dir)).toBe(false);
		expect(all(dir, "jeffi.sqlite", "SELECT name FROM hosts")).toEqual([{ name: "web-1" }]);
	});

	it("appends in order only; a new start takes over; one request at a time; none once it is ready", async () => {
		const from = await source();
		const { data } = await target();
		const first = await data.append(Buffer.from("abc"), 0);
		const interrupted = { status: 409, message: expect.stringMatching(/interrupted/) };
		for (const [offset, id] of [[2, first.id], [4, first.id], [3, "other"], [3, undefined]] as const) await expect(data.append(Buffer.from("d"), offset, id)).rejects.toMatchObject(interrupted);
		const second = await data.append(from.bytes, 0);
		await expect(data.append(Buffer.from("d"), 3, first.id)).rejects.toMatchObject(interrupted);
		await expect(data.finish(first.id, from.code, {})).rejects.toMatchObject({ status: 409 });

		const one = data.append(Buffer.from("x"), 0);
		await expect(data.append(Buffer.from("y"), 0)).rejects.toMatchObject({ status: 409, message: "Another upload is running." });
		await one;
		const id = await upload(data, from.bytes);
		expect(id).not.toBe(second.id);
		await data.finish(id, from.code, {});
		await expect(data.append(Buffer.from("abc"), 0)).rejects.toMatchObject({ status: 409, message: "Jeffi restarts now." });
		expect(readdirSync(join(dirs.at(-1)!, "import")).sort()).toContain("READY");
	});

	it("is out of reach of the agent's tools, like ssh/", async () => {
		const { dir } = await target();
		const guard = await loadGuard(testConfig(dir, [{ name: "self", host: "127.0.0.1", tier: "lab", tags: [] }]));
		closers.push(() => void guard.close?.());
		for (const tool of ["read", "write"]) {
			const call = { tool, arguments: { host: "self", path: join(dir, "import", "new", "ssh", "id_ed25519"), content: "x" }, host: { name: "self", tier: "lab" as const, tags: [] }, origin: "interactive" as const, conversationId: "1", callId: "c" };
			expect(guard.evaluate(call), tool).toMatchObject({ action: "ask", class: expect.not.stringMatching(/^read$/) });
		}
	});
});

describe("the restart after an import", () => {
	const answers = (status: number) => ({ restart: vi.fn(async () => ({ ok: status < 300, status })) });

	it("is the Supervisor's inside an add-on, and the end of the process elsewhere or when the Supervisor refuses", async () => {
		const end = vi.fn();
		const supervisor = answers(200);
		await restartServer(supervisor, end);
		expect(supervisor.restart).toHaveBeenCalledTimes(1);
		expect(end).not.toHaveBeenCalled();

		await restartServer(undefined, end);
		expect(end).toHaveBeenCalledTimes(1);

		vi.spyOn(console, "error").mockImplementation(() => undefined);
		await restartServer(answers(403), end);
		await restartServer({ restart: async () => Promise.reject(new Error("no network")) }, end);
		expect(end).toHaveBeenCalledTimes(3);
	});
});
