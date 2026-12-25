/**
 * A drawing is only the `show` call's arguments, so it goes where its chat goes: into a fork and a rewound copy, through
 * a data export and import, and away with a delete.
 */
import type { Item, ToolResultItem, UserItem } from "@jeffi/shared/protocol";
import { afterEach, expect, it } from "vitest";
import type { App } from "../src/app.ts";
import { applyPendingImport, DataImport } from "../src/store/data-import.ts";
import { ask, bootBrain, connect, itemsOf } from "./brain-helpers.ts";
import { all, exportOf, install, send } from "./data-import-rig.ts";
import { removeDir, TestClient, tempDir, waitFor } from "./helpers.ts";

const WORD = "quokkas";
const ARGS = { title: "Answer", alt: "The number 42", svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text x="1" y="5">${WORD}</text></svg>` };

let app: App | undefined;
const dirs: string[] = [];
const clients: TestClient[] = [];
async function stop() {
	for (const client of clients.splice(0)) client.close();
	await app?.close();
	app = undefined;
}
afterEach(async () => {
	await stop();
	for (const dir of dirs.splice(0)) await removeDir(dir);
});

async function start(dir: string): Promise<TestClient> {
	app = await bootBrain({ dataDir: dir });
	const { client } = await connect(app);
	clients.push(client);
	return client;
}
const newDir = async () => {
	const dir = await tempDir("jeffi-drawing-chat-");
	dirs.push(dir);
	return dir;
};

async function ok(client: TestClient, frame: Parameters<TestClient["request"]>[0]): Promise<string> {
	const ack = await client.request(frame);
	if (!ack.ok) throw new Error(ack.error);
	return (ack.data as { conversationId: string }).conversationId;
}

/** The chat's items, once its last message is there. */
async function chat(client: TestClient, conversationId: string, last: string): Promise<Item[]> {
	await client.request({ type: "subscribe", conversationId });
	return waitFor(
		() => {
			const items = itemsOf(client, conversationId);
			return items.some((i) => i.type === "user" && i.text === last) ? items : undefined;
		},
		10_000,
		`chat ${conversationId}`,
	);
}
const drawings = (items: Item[]) => items.filter((i): i is ToolResultItem => i.type === "tool_result" && i.name === "show").map((i) => i.arguments);
const users = (items: Item[]) => items.filter((i): i is UserItem => i.type === "user");

/** How many stored records hold the drawing. */
const stored = (dir: string) =>
	["entries", "tasks", "submissions", "documents"].reduce((n, table) => n + Number(all(dir, "agent.sqlite", `SELECT count(*) AS n FROM ${table} WHERE CAST(record AS TEXT) LIKE '%${WORD}%'`)[0]!.n), 0);

it("keeps a drawing through fork, rewind, export and import, and deletes it with its chats", async () => {
	const source = await newDir();
	let client = await start(source);
	const id = await ok(client, { type: "new_conversation", title: "Drawn" });
	for (const text of [`call show ${JSON.stringify(ARGS)}`, "say after the drawing"]) await ask(app!, text, Number(id));
	const whole = await chat(client, id, "say after the drawing");
	expect(drawings(whole)).toEqual([ARGS]);

	const fork = await ok(client, { type: "conversation_fork", conversationId: id });
	expect(drawings(await chat(client, fork, "say after the drawing"))).toEqual([ARGS]);
	const [first, second] = users(whole);
	const kept = await ok(client, { type: "conversation_rewind", conversationId: id, entryId: second!.id });
	expect(drawings(await chat(client, kept, first!.text))).toEqual([ARGS]);
	const cut = await ok(client, { type: "conversation_rewind", conversationId: id, entryId: first!.id });
	await client.request({ type: "subscribe", conversationId: cut });
	expect(drawings(itemsOf(client, cut))).toEqual([]);
	await stop();

	const target = await newDir();
	await install(target, "fresh");
	await send(new DataImport({ dataDir: target }), await exportOf(source));
	expect(applyPendingImport(target)).toBe(true);
	client = await start(target);
	for (const [copy, last] of [[id, "say after the drawing"], [fork, "say after the drawing"], [kept, first!.text]] as const) {
		expect(drawings(await chat(client, copy, last)), copy).toEqual([ARGS]);
	}
	expect(stored(target)).toBeGreaterThan(0);

	for (const conversationId of [id, fork, kept, cut]) expect((await client.request({ type: "conversation_delete", conversationId })).ok).toBe(true);
	expect(stored(target)).toBe(0);
});
