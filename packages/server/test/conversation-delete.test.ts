/**
 * Permanent chat deletion (`conversation_delete`, src/api/conversation-delete.ts): only the chosen conversation and
 * its sub-agents go, with what belongs to them; the rest of agent.sqlite is untouched and still opens; running chats,
 * pending approvals and Main are refused; saved files, review-queue entries and prefs go; the audit log names who and what, never content.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ConversationSummary, ServerFrame } from "@jeffi/shared/protocol";
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseFactory, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { type App, startApp } from "../src/app.ts";
import { loadGuard } from "../src/config/guard.ts";
import { scriptedStep } from "../src/harness/faux-script.ts";
import type { ModelSetup } from "../src/harness/models.ts";
import { localHosts, removeDir, TestClient, tempDir, testConfig, waitFor } from "./helpers.ts";
import { auditFilesText } from "./secret-leaks.ts";

function model(): ModelSetup {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 64_000, maxTokens: 8_192 }], tokensPerSecond: 100_000 });
	const factory: FauxResponseFactory = (context) => {
		faux.appendResponses([factory]);
		return scriptedStep(context.messages as never);
	};
	faux.setResponses([factory, factory, factory, factory]);
	const models = createModels();
	models.setProvider(faux.provider);
	return { models, ref: { provider: "faux", modelId: "faux-1" }, status: async () => ({ ready: true }) };
}

let app: App | undefined;
const dirs: string[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
	for (const c of clients.splice(0)) c.close();
	await app?.close();
	app = undefined;
	for (const d of dirs.splice(0)) await removeDir(d);
});

async function boot(dataDir?: string) {
	const dir = dataDir ?? (await tempDir("jeffi-delete-"));
	if (dataDir === undefined) dirs.push(dir);
	const config = testConfig(dir);
	app = await startApp({
		config,
		guard: await loadGuard(config),
		port: 0,
		bind: "127.0.0.1",
		modelSetup: model(),
		envFactory: localHosts(dir),
		webDist: join(dir, "no-web"),
		brain: { webAccessBin: null, mcp: { toolSearchAbove: 40, servers: [] } },
		onReport: () => undefined,
	});
	const client = await TestClient.connect(app.url);
	clients.push(client);
	const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
	return { app, client, dir, root: hello.rootConversationId };
}
type Booted = Awaited<ReturnType<typeof boot>>;

const list = (b: Booted) => b.app.runtime.listConversations();
const statusOf = async (b: Booted, id: string): Promise<ConversationSummary["status"] | undefined> => (await list(b)).find((c) => c.id === id)?.status;

async function newChat(b: Booted, title: string): Promise<string> {
	const ack = (await b.client.request({ type: "new_conversation", title })) as unknown as { data: { conversationId: string } };
	return ack.data.conversationId;
}

async function say(b: Booted, id: string, text: string): Promise<void> {
	const ack = await b.client.request({ type: "submit", conversationId: id, text, requestId: `r-${Math.random()}` });
	expect(ack.ok, JSON.stringify(ack)).toBe(true);
	await waitFor(async () => {
		const items = (await b.app.runtime.conversation(id)) !== undefined && (await statusOf(b, id)) === "idle";
		return items && (await entryCount(b, id)) >= 2;
	}, 20_000, "run end");
}

async function entryCount(b: Booted, id: string): Promise<number> {
	return Number((await b.app.runtime.durableDb.get<{ n: number }>("SELECT count(*) AS n FROM entries WHERE conversation_id = ?", Number(id)))!.n);
}

/** Everything stored for some conversations, to compare before and after. */
async function stored(b: Booted, id: string): Promise<string> {
	const db = b.app.runtime.durableDb;
	const n = Number(id);
	const parts = [
		await db.all("SELECT id, record FROM entries WHERE conversation_id = ? ORDER BY id", n),
		await db.all("SELECT id, record FROM tasks WHERE conversation_id = ? ORDER BY id", n),
		await db.all("SELECT id, record FROM submissions WHERE conversation_id = ? ORDER BY id", n),
		await db.all("SELECT id, kind, record FROM documents WHERE scope_kind = 'conversation' AND owner_id = ? ORDER BY id", n),
		await db.all("SELECT id, record FROM conversations WHERE id = ?", n),
	];
	return JSON.stringify(parts);
}

/** record_ids must name exactly the rows that exist: nothing orphaned, nothing missing. */
async function recordIdsConsistent(b: Booted): Promise<{ missing: number; orphan: number }> {
	const db = b.app.runtime.durableDb;
	const rows = await db.all<{ n: number }>(
		`SELECT (SELECT count(*) FROM (SELECT id FROM conversations UNION ALL SELECT id FROM entries UNION ALL SELECT id FROM tasks UNION ALL SELECT id FROM submissions UNION ALL SELECT id FROM documents) a WHERE a.id NOT IN (SELECT id FROM record_ids)) AS n
		 UNION ALL SELECT (SELECT count(*) FROM record_ids r WHERE r.id NOT IN (SELECT id FROM conversations UNION SELECT id FROM entries UNION SELECT id FROM tasks UNION SELECT id FROM submissions UNION SELECT id FROM documents))`,
	);
	return { missing: Number(rows[0]!.n), orphan: Number(rows[1]!.n) };
}

/** How often `word` stands anywhere in agent.sqlite or beside it, free pages and the log included. */
const rawCount = (b: Booted, word: string) =>
	["", "-wal", "-shm"].reduce((n, suffix) => {
		const file = join(b.dir, `agent.sqlite${suffix}`);
		return existsSync(file) ? n + readFileSync(file, "latin1").split(word).length - 1 : n;
	}, 0);

const del = (b: Booted, conversationId: string) => b.client.request({ type: "conversation_delete", conversationId });

describe("conversation delete", () => {
	it("removes the chat and its sub-agents with everything stored for them, and nothing of any other chat; survives a restart", async () => {
		const b = await boot();
		const keep = await newChat(b, "keep me");
		const doomed = await newChat(b, "delete me");
		await say(b, keep, "say remember the blue door");
		await say(b, doomed, "delegate lab");
		const kids = (await list(b)).filter((c) => c.parentId === doomed);
		expect(kids).toHaveLength(1);
		const kid = kids[0]!.id;
		const rootBefore = await stored(b, b.root);
		const keepBefore = await stored(b, keep);
		expect(await entryCount(b, doomed)).toBeGreaterThan(1);
		expect(await recordIdsConsistent(b)).toEqual({ missing: 0, orphan: 0 });

		// Things beside agent.sqlite: a saved MCP result the transcript names, browser files, a review-queue entry, a rename.
		const out = join(b.dir, "outputs", "mcp");
		mkdirSync(out, { recursive: true });
		const outFile = join(out, "mcp-1700000000000-0123456789ab.txt");
		const otherFile = join(out, "mcp-1700000000001-ba9876543210.txt");
		writeFileSync(outFile, "saved result");
		writeFileSync(otherFile, "someone else's");
		// A household member's saved results live under their own user-<id>/ directory.
		mkdirSync(join(out, "user-7"), { recursive: true });
		const personFile = join(out, "user-7", "mcp-1700000000002-aaaaaaaaaaaa.txt");
		const personKept = join(out, "user-7", "mcp-1700000000003-bbbbbbbbbbbb.txt");
		writeFileSync(personFile, "a person's saved result");
		writeFileSync(personKept, "still referenced elsewhere");
		await say(b, doomed, `say the result is in ${outFile} and ${personFile}`);
		mkdirSync(join(b.dir, "browser", doomed, "files"), { recursive: true });
		writeFileSync(join(b.dir, "browser", doomed, "files", "page.html"), "<p>x</p>");
		mkdirSync(join(b.dir, "browser", keep, "files"), { recursive: true });
		writeFileSync(join(b.dir, "browser", keep, "files", "page.html"), "<p>kept</p>");
		const queue = b.app.runtime.brain.quarantine;
		queue.addNote("lab", "from the doomed chat", doomed, Date.now());
		queue.addNote("lab", "from the kept chat", keep, Date.now());
		await b.client.request({ type: "conversation_update", conversationId: doomed, title: "Secret plan" });

		const other = await TestClient.connect(b.app.url);
		clients.push(other);
		await other.next((f) => f.type === "hello");
		const ack = await del(b, doomed);
		expect(ack.ok, JSON.stringify(ack)).toBe(true);
		expect((ack as unknown as { data: { deleted: string[] } }).data.deleted.sort()).toEqual([doomed, kid].sort());

		// Every client gets the new list.
		const seen = await other.next<Extract<ServerFrame, { type: "conversations" }>>((f) => f.type === "conversations" && !f.conversations.some((c) => c.id === doomed));
		expect(seen.conversations.map((c) => c.id)).toEqual(expect.arrayContaining([b.root, keep]));
		expect(seen.conversations.some((c) => c.id === kid)).toBe(false);

		// Gone from the database, completely; the others are byte for byte what they were.
		const db = b.app.runtime.durableDb;
		for (const id of [doomed, kid]) {
			expect(await stored(b, id)).toBe(JSON.stringify([[], [], [], [], []]));
			expect(await b.app.runtime.conversation(id)).toBeUndefined();
		}
		expect(await stored(b, keep)).toBe(keepBefore);
		expect(await stored(b, b.root)).toBe(rootBefore);
		expect(await recordIdsConsistent(b)).toEqual({ missing: 0, orphan: 0 });
		expect(Number((await db.get<{ n: number }>("SELECT count(*) AS n FROM documents WHERE scope_kind = 'task' AND owner_id NOT IN (SELECT id FROM tasks)"))!.n)).toBe(0);
		expect(Number((await db.get<{ n: number }>("SELECT count(*) AS n FROM document_revisions WHERE document_id NOT IN (SELECT id FROM documents)"))!.n)).toBe(0);

		// Files and prefs.
		expect(existsSync(outFile)).toBe(false);
		expect(existsSync(otherFile)).toBe(true);
		expect(existsSync(personFile)).toBe(false);
		expect(existsSync(personKept)).toBe(true);
		expect(existsSync(join(b.dir, "browser", doomed))).toBe(false);
		expect(existsSync(join(b.dir, "browser", keep, "files", "page.html"))).toBe(true);
		expect(b.app.runtime.conversationPrefs.get(doomed)).toBeUndefined();
		const left = queue.list().map((i) => i.conversationId);
		expect(left).toContain(keep);
		expect(left).not.toContain(doomed);

		// The audit log: who, what, never content.
		const audit = await auditFilesText(b.dir, `owner deleted chat ${doomed}`); // written in the background: wait for the line
		expect(audit).toContain(`owner deleted chat ${doomed}`);
		expect(audit).toContain("Secret plan");
		expect(audit).not.toContain("blue door");
		expect(audit).not.toContain("saved result");

		// Anything that asks for it now is told it does not exist.
		const submit = await b.client.request({ type: "submit", conversationId: doomed, text: "hello", requestId: "late-1" });
		expect(submit).toMatchObject({ ok: false, error: expect.stringContaining("unknown conversation") });
		expect(await del(b, doomed)).toMatchObject({ ok: false });

		// The database still opens and runs after a restart; the other chats are intact and still work.
		const dir = b.dir;
		for (const c of clients.splice(0)) c.close();
		await app!.close();
		app = undefined;
		const b2 = await boot(dir);
		const ids = (await list(b2)).map((c) => c.id);
		expect(ids).toEqual(expect.arrayContaining([b2.root, keep]));
		expect(ids).not.toContain(doomed);
		expect(await stored(b2, keep)).toBe(keepBefore);
		await say(b2, keep, "say still here");
		expect(await entryCount(b2, keep)).toBeGreaterThan(2);
		expect(await recordIdsConsistent(b2)).toEqual({ missing: 0, orphan: 0 });
	}, 20_000); // two app boots (the restart check): 1 s alone, up to ~6 s inside the parallel integration run

	it("leaves no text of a deleted chat in the database files, not even what an earlier update had freed", async () => {
		const b = await boot();
		const keep = await newChat(b, "keep");
		const doomed = await newChat(b, "doomed");
		await say(b, keep, "say KEPTWORD");
		await say(b, doomed, "say DOOMEDWORD");
		// What a run does all the time (a streamed answer, a finished task): a row grows, then shrinks, and pages fall free.
		const db = b.app.runtime.durableDb;
		await db.run("UPDATE entries SET record = json_set(record, '$.partial', ?) WHERE conversation_id = ?", "FREEDWORD ".repeat(5_000), Number(doomed));
		await db.run("UPDATE entries SET record = json_remove(record, '$.partial') WHERE conversation_id = ?", Number(doomed));
		expect((await del(b, doomed)).ok).toBe(true);
		expect(rawCount(b, "DOOMEDWORD")).toBe(0);
		expect(rawCount(b, "FREEDWORD")).toBe(0);
		expect(rawCount(b, "KEPTWORD")).toBeGreaterThan(0);
	});

	it("still deletes while another process reads the database, and records that the log could not be emptied", async () => {
		const b = await boot();
		const doomed = await newChat(b, "doomed");
		await say(b, doomed, "say something");
		const reader = new DatabaseSync(join(b.dir, "agent.sqlite"), { readOnly: true });
		try {
			reader.exec("BEGIN");
			reader.prepare("SELECT count(*) FROM entries").get();
			expect((await del(b, doomed)).ok).toBe(true);
		} finally {
			reader.close();
		}
		expect((await list(b)).map((c) => c.id)).not.toContain(doomed);
		expect(await auditFilesText(b.dir, "cleanup problems")).toContain("agent.sqlite-wal still holds deleted text");
	}, 30_000);

	it("refuses Main, a sub-agent on its own, a running chat and a pending approval, and changes nothing", async () => {
		const b = await boot();
		expect(await del(b, b.root)).toMatchObject({ ok: false, error: expect.stringContaining("Main can't be deleted") });

		const parent = await newChat(b, "parent");
		await say(b, parent, "delegate lab");
		const kid = (await list(b)).find((c) => c.parentId === parent)!.id;
		expect(await del(b, kid)).toMatchObject({ ok: false, error: expect.stringContaining("deleted together with") });

		const busy = await newChat(b, "busy");
		await b.client.request({ type: "submit", conversationId: busy, text: "long lab 40", requestId: "long-1" });
		await waitFor(async () => (await statusOf(b, busy)) === "running", 10_000, "running");
		const busyBefore = await stored(b, busy);
		expect(await del(b, busy)).toMatchObject({ ok: false, error: expect.stringContaining("Stop the run first") });
		expect(await stored(b, busy)).toBe(busyBefore);
		expect((await list(b)).some((c) => c.id === busy)).toBe(true);
		// Stop-then-delete works.
		await b.client.request({ type: "abort", conversationId: busy });
		await waitFor(async () => (await statusOf(b, busy)) !== "running", 10_000, "stopped");
		expect((await del(b, busy)).ok).toBe(true);

		const asks = await newChat(b, "asks");
		await b.client.request({ type: "submit", conversationId: asks, text: "touch prod t1", requestId: "touch-1" });
		await waitFor(async () => (await statusOf(b, asks)) === "waiting_approval", 10_000, "approval");
		expect(await del(b, asks)).toMatchObject({ ok: false, error: expect.stringContaining("Stop the run first") });
		expect((await list(b)).some((c) => c.id === asks)).toBe(true);
		expect(await recordIdsConsistent(b)).toEqual({ missing: 0, orphan: 0 });
	});

	it("deletes every archived chat, skipping (and naming) one that is busy", async () => {
		const b = await boot();
		const a1 = await newChat(b, "old one");
		const a2 = await newChat(b, "old two");
		const live = await newChat(b, "still used");
		const archivedBusy = await newChat(b, "archived but running");
		await say(b, a1, "say one");
		await say(b, a2, "delegate lab");
		await say(b, live, "say three");
		for (const id of [a1, a2, archivedBusy]) expect((await b.client.request({ type: "conversation_update", conversationId: id, archived: true })).ok).toBe(true);
		const sql = vi.spyOn(b.app.runtime.durableDb, "exec");
		await b.client.request({ type: "submit", conversationId: archivedBusy, text: "long lab 40", requestId: "long-2" });
		await waitFor(async () => (await statusOf(b, archivedBusy)) === "running", 10_000, "running");
		const ack = (await b.client.request({ type: "conversation_delete", allArchived: true })) as unknown as { ok: boolean; data: { deleted: string[]; skipped: { id: string; reason: string }[] } };
		expect(ack.ok).toBe(true);
		expect(ack.data.skipped).toMatchObject([{ id: archivedBusy, reason: expect.stringContaining("Stop the run first") }]);
		const ids = (await list(b)).map((c) => c.id);
		expect(ids).toEqual(expect.arrayContaining([b.root, live, archivedBusy]));
		expect(ids).not.toContain(a1);
		expect(ids).not.toContain(a2);
		expect(ack.data.deleted).toHaveLength(3); // a1, a2 and a2's sub-agent
		expect(sql.mock.calls.filter(([s]) => s === "VACUUM")).toHaveLength(1); // once per request, not per chat
		expect(await recordIdsConsistent(b)).toEqual({ missing: 0, orphan: 0 });
	});

	it("a VACUUM that fails (a full disk) is reported and never undoes the delete", async () => {
		const b = await boot();
		const chat = await newChat(b, "mine");
		const db = b.app.runtime.durableDb;
		const exec = db.exec.bind(db);
		vi.spyOn(db, "exec").mockImplementation(async (statement) => {
			if (statement === "VACUUM") throw new Error("database or disk is full");
			await exec(statement);
		});
		expect((await del(b, chat)).ok).toBe(true);
		expect((await list(b)).some((c) => c.id === chat)).toBe(false);
		expect(await auditFilesText(b.dir, "cleanup problems")).toContain("database compaction: database or disk is full");
	});

	it("needs a signed-in session: an unauthenticated socket cannot delete", async () => {
		const b = await boot();
		const chat = await newChat(b, "mine");
		const result = await new Promise<{ code: number; frames: number }>((resolve) => {
			const socket = new WebSocket(`${b.app.url.replace(/^http/, "ws")}/ws`, { headers: {}, origin: b.app.url });
			let frames = 0;
			socket.on("message", () => frames++);
			socket.on("open", () => socket.send(JSON.stringify({ type: "conversation_delete", conversationId: chat, reqId: "x" })));
			socket.on("close", (code) => resolve({ code, frames }));
			socket.on("error", () => resolve({ code: -1, frames }));
		});
		expect(result.frames).toBe(0);
		expect((await list(b)).some((c) => c.id === chat)).toBe(true);
	});
});
