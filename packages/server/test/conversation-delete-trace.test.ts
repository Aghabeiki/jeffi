/**
 * After a chat is deleted its text is nowhere in agent.sqlite, also not in the unused part of a page still in use, where
 * SQLite can leave old copies of rows it moved (`secure_delete` does not reach those).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { App } from "../src/app.ts";
import { bootBrain, connect } from "./brain-helpers.ts";
import { removeDir, type TestClient, tempDir } from "./helpers.ts";

const WORD = "quokkaword";
let app: App | undefined;
let client: TestClient | undefined;
let dir: string | undefined;
afterEach(async () => {
	client?.close();
	await app?.close();
	if (dir !== undefined) await removeDir(dir);
});

const copies = () => ["", "-wal"].reduce((n, suffix) => n + readFileSync(join(dir!, `agent.sqlite${suffix}`), "latin1").split(WORD).length - 1, 0);

it("leaves no copy of a deleted chat's text in pages that are still in use", async () => {
	dir = await tempDir("jeffi-trace-");
	app = await bootBrain({ dataDir: dir });
	client = (await connect(app)).client;
	const make = async () => ((await client!.request({ type: "new_conversation", title: "t" })) as unknown as { data: { conversationId: string } }).data.conversationId;
	const gone = await make();
	const kept = await make();
	// Rows of the two chats side by side, some rewritten longer: SQLite moves rows about and leaves the old bytes behind.
	const db = app.runtime.durableDb;
	const ids = Array.from({ length: 40 }, (_, i) => i + 1);
	for (const i of ids) {
		const text = (i % 3 === 0 ? `${WORD} ` : "other words ").repeat(1 + ((i * 7) % 60));
		await db.run("INSERT INTO entries (id, conversation_id, commit_seq, record) VALUES (?, ?, 1, ?)", 1000 + i, Number(i % 3 === 0 ? gone : kept), JSON.stringify({ text }));
	}
	for (const i of ids.filter((n) => n % 2 === 1)) await db.run("UPDATE entries SET record = json_set(record, '$.more', record) WHERE id = ?", 1000 + i);
	await db.get("PRAGMA wal_checkpoint(TRUNCATE)");
	expect(copies()).toBeGreaterThan(0);

	expect((await client.request({ type: "conversation_delete", conversationId: gone })).ok).toBe(true);
	expect(copies()).toBe(0);
});
