import type { Item, ServerFrame } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { createScriptedGuard } from "./fallback-guard.ts";
import { answer, boot, fauxModels, removeDir, tempDir, waitFor } from "./helpers.ts";
import type { App } from "../src/app.ts";
import { submitInput } from "../src/api/frames.ts";
import { authorsFor, CallIndex, entriesToItems } from "../src/api/mapping.ts";
import { loadEarlier } from "../src/api/transcript-page.ts";
import { ConversationHub } from "../src/api/hub.ts";
import { updateConversation } from "../src/api/conversation-update.ts";
import { createPromptExtension } from "../src/harness/prompt.ts";

let app: App | undefined;
let dir: string | undefined;
afterEach(async () => {
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
});

/** The text of every user message the model was asked about, per request. */
type Seen = string[][];

async function start() {
	dir = await tempDir("jeffi-household-speaker-");
	const faux = fauxModels();
	const seen: Seen = [];
	const factory: FauxResponseFactory = (context) => {
		faux.faux.appendResponses([factory]);
		seen.push(context.messages.filter((m) => m.role === "user").map((m) => (typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join(""))));
		return answer("ok");
	};
	faux.faux.setResponses([factory]);
	app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux });
	const auth = app.runtime.auth;
	const admin = auth.upsertHaUser({ haUserId: "ha-1", username: "alex", displayName: "Alex", isHaAdmin: true });
	const robin = auth.upsertHaUser({ haUserId: "ha-2", username: "robin", displayName: "Robin", isHaAdmin: false });
	const ben = auth.upsertHaUser({ haUserId: "ha-3", username: "ben", displayName: "", isHaAdmin: false });
	return { app, seen, admin, robin, ben };
}

const say = async (a: App, conversation: Awaited<ReturnType<App["runtime"]["createConversation"]>>, text: string, userId: number, answers: number) => {
	await submitInput(a.runtime, conversation, { text, requestId: `r-${Math.random()}` }, userId);
	await waitFor(async () => (await conversation.entries({}, 200, undefined, BACKGROUND_CONTEXT)).items.filter((e) => e.kind === "pi.assistant").length >= answers, 20_000, "an answer");
};

describe("who is talking in a household chat", () => {
	it("the model hears `Name: text` for each sender, the stored message and the screen keep the original, and a later request does not double it", async () => {
		const { app: a, seen, admin, robin, ben } = await start();
		const owner = { userId: robin.userId, role: robin.role, canAutomations: false, visibility: "household" as const };
		const chat = await a.runtime.createConversation({ kind: "chat", title: "Family", owner });
		await say(a, chat, "turn off the kitchen lights", robin.userId, 1);
		await say(a, chat, "and the porch", admin.userId, 2);
		await say(a, chat, "good night", ben.userId, 3);
		// The last request carries every message, each with its own sender (a username stands in for an empty display name).
		expect(seen.at(-1)).toEqual(["Robin: turn off the kitchen lights", "Alex: and the porch", "ben: good night"]);
		expect(seen[0]).toEqual(["Robin: turn off the kitchen lights"]);

		// Stored text is what the person typed; the transcript item says who sent it.
		const entries = (await chat.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items;
		const users = entries.filter((e) => e.kind === "jeffi.user");
		expect(JSON.stringify(users.map((e) => e.model))).not.toContain("Robin:");
		const authors = new Map([[robin.userId, "Robin"], [admin.userId, "Alex"], [ben.userId, "ben"]]);
		const lookup = (userId: number) => ({ userId, name: authors.get(userId) ?? "former member" });
		const items = entriesToItems(entries, new CallIndex(), a.runtime.guard, lookup).filter((i): i is Extract<Item, { type: "user" }> => i.type === "user");
		expect(items.map((i) => [i.text, i.author?.name])).toEqual([["turn off the kitchen lights", "Robin"], ["and the porch", "Alex"], ["good night", "ben"]]);

		// A page loaded later (`load_earlier`) is mapped with authors too,.
		const page = await loadEarlier(a.runtime, chat, { beforeId: String(Number(entries.at(-1)!.id) + 1), limit: 50 }, new CallIndex(), authorsFor({ visibility: "household" }, a.runtime.auth));
		const paged = (page as { items: Item[] }).items.filter((i): i is Extract<Item, { type: "user" }> => i.type === "user");
		expect(paged.map((i) => i.author?.name)).toEqual(["Robin", "Alex", "ben"]);
	});

	it("a private chat is unchanged: the model hears the plain text and the item has no author", async () => {
		const { app: a, seen, robin } = await start();
		const chat = await a.runtime.createConversation({ kind: "chat", title: "Mine", owner: { userId: robin.userId, role: robin.role, canAutomations: false, visibility: "private" } });
		await say(a, chat, "turn off the kitchen lights", robin.userId, 1);
		expect(seen.at(-1)).toEqual(["turn off the kitchen lights"]);
		const entries = (await chat.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items;
		const user = (await loadEarlier(a.runtime, chat, { beforeId: String(Number(entries.at(-1)!.id) + 1), limit: 50 }, new CallIndex())) as { items: Item[] };
		expect(user.items.find((i) => i.type === "user")).not.toHaveProperty("author");
	});
	it("two members sending the identical text in the same millisecond each get their own name", async () => {
		const { app: a, seen, admin, robin } = await start();
		const chat = await a.runtime.createConversation({ kind: "chat", title: "Family", owner: { userId: robin.userId, role: robin.role, canAutomations: false, visibility: "household" } });
		await say(a, chat, "yes", robin.userId, 1);
		await say(a, chat, "yes", admin.userId, 2);
		expect(seen.at(-1)).toEqual(["Robin: yes", "Alex: yes"]);
	});

	it("an edited message keeps its sender", async () => {
		const { app: a, seen, admin, robin } = await start();
		const chat = await a.runtime.createConversation({ kind: "chat", title: "Family", owner: { userId: robin.userId, role: robin.role, canAutomations: false, visibility: "household" } });
		await say(a, chat, "lights on", robin.userId, 1);
		await say(a, chat, "porch", admin.userId, 2);
		const first = (await chat.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items.find((e) => e.kind === "jeffi.user")!;
		await chat.submit({ type: "write", requestId: "edit-1", entry: { kind: "test.edit", edits: [{ target: first.id, action: "replace", messages: [{ role: "user", content: "lights off", timestamp: 1 }] }] } }, BACKGROUND_CONTEXT);
		await say(a, chat, "thanks", robin.userId, 3);
		expect(seen.at(-1)).toEqual(["Robin: lights off", "Alex: porch", "Robin: thanks"]);
	});

	it("after a compaction the later messages are named and the summary is not", async () => {
		const { app: a, seen, admin, robin } = await start();
		const chat = await a.runtime.createConversation({ kind: "chat", title: "Family", owner: { userId: robin.userId, role: robin.role, canAutomations: false, visibility: "household" } });
		await say(a, chat, "first", robin.userId, 1);
		await say(a, chat, "second", admin.userId, 2);
		const users = (await chat.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items.filter((e) => e.kind === "jeffi.user");
		await chat.submit({ type: "write", requestId: "compact-1", entry: { kind: "pi.compaction", head: users[1]!.id, model: [{ role: "user", content: "summary of first", timestamp: Date.now() }], data: { reason: "manual" } } }, BACKGROUND_CONTEXT);
		await say(a, chat, "third", robin.userId, 3);
		expect(seen.at(-1)).toEqual(["summary of first", "Alex: second", "Robin: third"]);
	});

	it("a chat with more than 1,000 entries keeps the active messages named", async () => {
		const { app: a, seen, admin, robin } = await start();
		const chat = await a.runtime.createConversation({ kind: "chat", title: "Family", owner: { userId: robin.userId, role: robin.role, canAutomations: false, visibility: "household" } });
		await say(a, chat, "early", robin.userId, 1);
		for (let i = 0; i < 1100; i++) await chat.submit({ type: "write", requestId: `fill-${i}`, entry: { kind: "test.note" } }, BACKGROUND_CONTEXT);
		await submitInput(a.runtime, chat, { text: "late", requestId: "late-1" }, admin.userId);
		await waitFor(() => seen.length >= 2, 20_000, "the second request");
		expect(seen.at(-1)).toEqual(["Robin: early", "Alex: late"]);
	}, 60_000);

	it("a count that does not line up prefixes nothing", async () => {
		const { app: a, robin } = await start();
		const chat = await a.runtime.createConversation({ kind: "chat", title: "Family", owner: { userId: robin.userId, role: robin.role, canAutomations: false, visibility: "household" } });
		await say(a, chat, "hello", robin.userId, 1);
		const handlers = createPromptExtension({ hosts: () => [], ownerOf: (id) => (id === robin.userId ? { role: "member", canAutomations: false, displayName: "Robin", username: "robin" } : undefined) }).hooks![0]!.handlers as { beforeRequest(request: { messages: unknown[] }, api: unknown, context: unknown): Promise<unknown> };
		const api = {
			conversationId: chat.id,
			snapshot: async () => ({ visibility: "household" }),
			entries: (query: unknown, limit: number, cursor: unknown) => chat.entries(query as never, limit, cursor as never, BACKGROUND_CONTEXT),
		};
		const user = (text: string) => ({ role: "user", content: text, timestamp: 1 });
		expect(await handlers.beforeRequest({ messages: [user("hello")] }, api, BACKGROUND_CONTEXT)).toMatchObject({ messages: [{ content: "Robin: hello" }] });
		// The request holds a user message the history does not: no name rather than a wrong one.
		expect(await handlers.beforeRequest({ messages: [user("hello"), user("extra")] }, api, BACKGROUND_CONTEXT)).toBeUndefined();
	});

	it("a chat switched to private before its first message shows no names", async () => {
		const { app: a, admin } = await start();
		const chat = await a.runtime.createConversation({ kind: "chat", title: "Family", owner: { userId: admin.userId, role: admin.role, canAutomations: false, visibility: "household" } });
		const hub = new ConversationHub(a.runtime, chat);
		await hub.start();
		const frames: ServerFrame[] = [];
		hub.add({ send: (frame: ServerFrame) => frames.push(frame) } as never);
		await updateConversation(a.runtime, { conversationId: String(chat.id), visibility: "private" }, { userId: admin.userId, role: admin.role });
		await say(a, chat, "hello", admin.userId, 1);
		await waitFor(() => frames.some((f) => f.type === "items"), 5_000, "items");
		const user = frames.flatMap((f) => (f.type === "items" ? f.items : [])).find((i) => i.type === "user");
		expect(user).toBeDefined();
		expect(user).not.toHaveProperty("author");
		await hub.stop();
	});
});
