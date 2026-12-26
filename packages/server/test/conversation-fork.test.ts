/**
 * Fork and rewind (src/api/conversation-fork.ts): the copy is a chat of its own with every entry id pointing into it,
 * keeps the source's access rules and model, takes no approvals along, and shares only saved MCP results.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerFrame } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { UserMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId, type EntryDraft, type EntryId, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.ts";
import { AttachmentStaging, fileAt } from "../src/api/attachments.ts";
import { copyConversation } from "../src/api/conversation-fork.ts";
import { CallIndex, entriesToItems, textOf, USER_ENTRY_KIND } from "../src/api/mapping.ts";
import { ConversationMetaDoc } from "../src/harness/docs.ts";
import { bootBrain, itemsOf, realGuard } from "./brain-helpers.ts";
import { removeDir, sessionCookie, TestClient, tempDir, waitFor } from "./helpers.ts";

let app: App | undefined;
let dir: string;
const clients: TestClient[] = [];

async function shutDown() {
	for (const client of clients.splice(0)) client.close();
	await app?.close();
	app = undefined;
}
afterEach(async () => {
	await shutDown();
	await removeDir(dir);
});

async function connect(cookie: string): Promise<TestClient> {
	const client = await TestClient.connect(app!.url, cookie);
	clients.push(client);
	await client.next((f) => f.type === "hello");
	return client;
}

/** Start (or, with the same directory, restart) the daemon; the admin's socket. */
async function start(again = false): Promise<TestClient> {
	if (!again) dir = await tempDir("jeffi-fork-");
	app = await bootBrain({ dataDir: dir, guard: realGuard(dir) });
	return connect(await sessionCookie(app.url));
}

async function member(username: string): Promise<{ userId: number; client: TestClient }> {
	const user = app!.runtime.auth.upsertHaUser({ haUserId: `ha-${username}`, username, displayName: username, isHaAdmin: false });
	return { userId: user.userId, client: await connect(`jeffi_session=${app!.runtime.auth.createSession(user.userId).id}`) };
}

type Request = Parameters<TestClient["request"]>[0];
async function ok<T = { conversationId: string; text?: string }>(client: TestClient, frame: Request): Promise<T> {
	const ack = await client.request(frame);
	if (!ack.ok) throw new Error(ack.error);
	return ack.data as T;
}
async function refusal(client: TestClient, frame: Request): Promise<string> {
	const ack = await client.request(frame);
	return ack.ok ? "" : ack.error;
}

const newChat = async (client: TestClient, visibility?: "household") => (await ok(client, { type: "new_conversation", title: "Plans", ...(visibility ? { visibility } : {}) })).conversationId;
const fork = async (client: TestClient, conversationId: string) => (await ok(client, { type: "conversation_fork", conversationId })).conversationId;
const summaries = () => app!.runtime.listConversations();
const summaryOf = async (id: string) => (await summaries()).find((c) => c.id === id)!;
const metaOf = (id: string) => app!.runtime.harness.snapshot(ConversationMetaDoc, Number(id) as ConversationId, BACKGROUND_CONTEXT);
const conversationOf = async (id: string) => (await app!.runtime.conversation(id))!;
const entriesOf = async (id: string) => (await (await conversationOf(id)).entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT)).items;
const answers = async (id: string) => (await entriesOf(id)).filter((e) => e.kind === "pi.assistant").length;

/** Submit and wait until the chat is at rest with one more answer. */
async function say(client: TestClient, id: string, text: string): Promise<void> {
	const before = await answers(id);
	await ok(client, { type: "submit", conversationId: id, text, requestId: `r-${Math.random()}` });
	await waitFor(async () => (await answers(id)) > before && (await summaryOf(id)).status === "idle", 20_000, "run end");
}

const append = (id: string, draft: EntryDraft) => app!.runtime.harness.commit((tx) => tx.appendEntry(Number(id) as ConversationId, draft), BACKGROUND_CONTEXT);
const shotDraft = (file: string): EntryDraft => ({
	kind: "pi.tool-result",
	data: { diagnostics: [] },
	model: [{ role: "toolResult", toolCallId: file, toolName: "browser", isError: false, timestamp: 2, content: [{ type: "text", text: "shot" }], details: { info: { browser: { action: "screenshot", screenshot: file } } } }],
});
const shotPath = (id: string, file: string) => join(dir, "browser", id, "shots", file);
function writeShots(id: string, ...files: string[]): void {
	mkdirSync(join(dir, "browser", id, "shots"), { recursive: true });
	for (const file of files) writeFileSync(shotPath(id, file), "jpg");
}
const userDraft = (text: string, source = "owner"): EntryDraft => ({ kind: USER_ENTRY_KIND, data: { source, userId: 1 }, model: [{ role: "user", content: [{ type: "text", text }, { type: "image", data: "aGk=", mimeType: "image/png" }], timestamp: 1 }] });

/** A chat with tool calls, images, an episodic fold, a compaction and an edit. */
async function richChat(client: TestClient): Promise<string> {
	const id = await newChat(client);
	const first = await append(id, userDraft("before the fold"));
	await append(id, { kind: "pi.assistant", model: [fauxAssistantMessage([fauxToolCall("browser", { action: "download" }, { id: "c1" })], { stopReason: "toolUse" })] });
	const result = await append(id, {
		kind: "pi.tool-result",
		data: { diagnostics: [] },
		model: [{ role: "toolResult", toolCallId: "c1", toolName: "browser", isError: false, timestamp: 2, content: [{ type: "text", text: "done" }], details: { conversationId: 4242, exitCode: 0, info: { browser: { action: "download", screenshot: "shot.jpg", download: { name: "a.txt", bytes: 1 }, downloads: [{ name: "a.txt", bytes: 1 }] } } } }],
	});
	await append(id, { kind: "pi.reset", head: "self", data: { kind: "episode_fold", kept: true, category: "setup", hint: "the fold", episodeId: "ep-1", firstEntryId: first.id, lastEntryId: result.id, sealedAt: 3 } });
	const omitted = await append(id, userDraft("left out later"));
	const kept = await append(id, userDraft("kept by the compaction"));
	await append(id, { kind: "pi.assistant", model: [fauxAssistantMessage([fauxText("fine")])], edits: [{ target: omitted.id, action: "omit" }] });
	await append(id, { kind: "pi.compaction", head: kept.id, data: { reason: "manual" }, model: [{ role: "user", content: "summary so far", timestamp: 4 }] });
	await append(id, userDraft("after the compaction"));
	await append(id, { kind: "pi.assistant", model: [fauxAssistantMessage([fauxText("and after")])] });
	return id;
}

const contextOf = async (id: string) => (await (await conversationOf(id)).context(BACKGROUND_CONTEXT)).messages.map((m) => (m.role === "toolResult" ? { ...m, details: undefined } : m));

describe("fork", () => {
	it("copies every entry with its ids pointing into the copy, without the source's sub-agent, downloads or episode", async () => {
		const a = await start();
		const source = await richChat(a);
		const copy = await fork(a, source);
		const [from, to] = [await entriesOf(source), await entriesOf(copy)];
		expect(to.map((e) => e.kind)).toEqual(from.map((e) => e.kind));
		expect(await contextOf(copy)).toEqual(await contextOf(source));
		const own = new Map(from.map((e, i) => [e.id, to[i]!.id]));
		expect(to.map((e) => e.head)).toEqual(from.map((e) => (e.head === undefined ? undefined : own.get(e.head))));
		expect(to.flatMap((e) => e.edits ?? []).map((e) => e.target)).toEqual(from.flatMap((e) => e.edits ?? []).map((e) => own.get(e.target)));
		const reset = to.find((e) => e.kind === "pi.reset")!.data as Record<string, unknown>;
		expect(reset).toMatchObject({ hint: "the fold", firstEntryId: to[0]!.id, lastEntryId: to[2]!.id });
		expect(reset).not.toHaveProperty("episodeId");
		expect((to[2]!.model![0] as { details: unknown }).details).toEqual({ exitCode: 0, info: { browser: { action: "download", screenshot: "shot.jpg" } } });

		const [was, is] = [await summaryOf(source), await summaryOf(copy)];
		expect(is).toMatchObject({ title: "Plans (copy)", ownerUserId: was.ownerUserId, visibility: "private" });
		expect(is.isPrimary).toBeUndefined();
		expect((await metaOf(copy))!.createdAt).toBeGreaterThan((await metaOf(source))!.createdAt);
	});

	it("is independent of its source: each goes on after the other is deleted and the daemon restarted", async () => {
		let a = await start();
		const source = await newChat(a);
		await say(a, source, "touch lab one");
		const first = await fork(a, source);
		const second = await fork(a, source);
		await ok(a, { type: "conversation_delete", conversationId: source });
		await shutDown();
		a = await start(true);
		await say(a, first, "say still here");
		const third = await fork(a, first);
		await ok(a, { type: "conversation_delete", conversationId: third });
		await ok(a, { type: "conversation_delete", conversationId: second });
		await shutDown();
		a = await start(true);
		await say(a, first, "say and again");
	});

	it("forks Main into an ordinary private chat of the admin", async () => {
		const a = await start();
		const copy = await fork(a, String(app!.runtime.rootId));
		expect(await metaOf(copy)).toMatchObject({ kind: "chat", visibility: "private", ownerUserId: expect.any(Number) });
		expect((await summaryOf(copy)).isPrimary).toBeUndefined();
	});

	it("asks for an approval again in the copy", async () => {
		const a = await start();
		const source = await newChat(a);
		const ask = async (id: string, tag: string) => {
			await ok(a, { type: "submit", conversationId: id, text: `touch prod ${tag}`, requestId: tag });
			return waitFor(() => app!.runtime.approvals.list(id)[0], 20_000, "approval");
		};
		const first = await ask(source, "one");
		await ok(a, { type: "approve", approvalId: first.id, decision: "allow_conversation" });
		await waitFor(async () => (await summaryOf(source)).status === "idle", 20_000, "run end");
		const copy = await fork(a, source);
		expect(app!.runtime.approvals.grants().map((g) => g.conversationId)).toEqual([source]);
		expect((await ask(copy, "two")).conversationId).toBe(copy);
	});

	it("keeps the source's access rules: no copy of another's chat, a member's copy stays a member's", async () => {
		const a = await start();
		const robin = await member("robin");
		const theirs = await newChat(a);
		expect(await refusal(robin.client, { type: "conversation_fork", conversationId: theirs })).toBe(`unknown conversation ${theirs}`);
		expect(await refusal(robin.client, { type: "conversation_rewind", conversationId: theirs, entryId: "1" })).toBe(`unknown conversation ${theirs}`);

		const own = await newChat(robin.client);
		expect(await metaOf(await fork(robin.client, own))).toMatchObject({ ownerUserId: robin.userId, visibility: "private" });
		// The admin's copy of it is still Robin's chat, on that list and in member mode.
		const copy = await fork(a, own);
		expect(await metaOf(copy)).toMatchObject({ ownerUserId: robin.userId });
		await say(a, copy, 'call bash {"host":"lab","command":"touch /tmp/fork-member"}');
		expect((await entriesOf(copy)).find((e) => e.kind === "pi.tool-result")!.model![0]).toMatchObject({ isError: true });
		expect(app!.runtime.approvals.list()).toEqual([]);
	});

	it("gives a household chat's copy to the person who forks, who may not continue the admin's message in it", async () => {
		const a = await start();
		const robin = await member("robin");
		const family = await newChat(a, "household");
		await say(a, family, "say hello");
		const copy = await fork(robin.client, family);
		expect(await metaOf(copy)).toMatchObject({ ownerUserId: robin.userId, visibility: "household" });
		expect(await refusal(robin.client, { type: "continue", conversationId: copy })).toBe("someone else's turn is currently running in this shared chat");
	});

	it("continues a household chat in private: the person's own chat, with other people's messages as background", async () => {
		const a = await start();
		const robin = await member("robin");
		const ben = await member("ben");
		const family = await newChat(a, "household");
		await say(a, family, "say porch");
		await say(robin.client, family, "say kitchen");
		await append(family, { kind: "pi.compaction", head: "self", data: { reason: "manual" }, model: [{ role: "user", content: "summary so far", timestamp: 4 }] });
		await append(family, { kind: "pi.reset", head: "self", model: [{ role: "user", content: "go on with the porch", timestamp: 5 }] });
		const file = { kind: "text", name: "n.txt", size: 5, block: 1 };
		await append(family, { kind: USER_ENTRY_KIND, data: { source: "owner", userId: robin.userId, attachments: [file] }, model: [{ role: "user", content: [{ type: "text", text: "read this" }, { type: "text", text: "<f>\nhello\n</f>" }], timestamp: 5 }] });
		const before = await entriesOf(family);

		const { conversationId: copy } = await ok(a, { type: "conversation_fork", conversationId: family, private: true });
		const admin = (await metaOf(family))!.ownerUserId;
		expect(await metaOf(copy)).toMatchObject({ ownerUserId: admin, visibility: "private", title: "Plans (private)" });
		expect(await entriesOf(family)).toEqual(before);
		for (const other of [robin, ben]) expect(await refusal(other.client, { type: "subscribe", conversationId: copy })).toBe(`unknown conversation ${copy}`);

		// The model reads a note before what is not the owner's, and nothing before the owner's own.
		const heard = (await entriesOf(copy)).flatMap((e) => (e.model?.[0]?.role === "user" ? [textOf(e.model[0].content)] : []));
		expect(heard[0]).toBe("say porch");
		expect(heard[1]).toMatch(/^\[Background: "robin" wrote this whole message .*\]\n\nsay kitchen$/);
		expect(heard[2]).toMatch(/^\[Background: this whole message comes from .*\]\n\nsummary so far$/);
		expect(heard[3]).toMatch(/^\[Background: this whole message comes from .*\]\n\ngo on with the porch$/);
		expect(heard[4]).toMatch(/^\[Background: "robin" .*\]\n\nread this<f>/);
		// The screen shows what was typed, by whom, and the file still opens; a copy of the copy keeps all of it.
		for (const id of [copy, await fork(a, copy)]) {
			const entries = await entriesOf(id);
			const all = entriesToItems(entries, new CallIndex(), app!.runtime.guard);
			expect(all.find((i) => i.type === "notice" && i.code === "reset")).toMatchObject({ text: "Context reset. Handoff: go on with the porch" });
			const items = all.filter((i) => i.type === "user");
			expect(items.map((i) => [i.text, i.author?.name])).toEqual([["say porch", undefined], ["say kitchen", "robin"], ["read this", "robin"]]);
			const withFile = entries.at(-1)!;
			expect(fileAt((withFile.model![0] as UserMessage).content, withFile.data, 0)!.bytes.toString()).toBe("hello");
		}

		// A member's private copy stays in member mode; a private chat has no private copy.
		const { conversationId: theirs } = await ok(robin.client, { type: "conversation_fork", conversationId: family, private: true });
		expect(await metaOf(theirs)).toMatchObject({ ownerUserId: robin.userId, visibility: "private" });
		const tools = async (id: string) => (await app!.runtime.harness.snapshot(AgentDoc, Number(id) as ConversationId, BACKGROUND_CONTEXT))!.tools;
		expect(await tools(copy)).toBeUndefined();
		expect(await tools(theirs)).not.toContain("bash");
		expect(await refusal(a, { type: "conversation_fork", conversationId: copy, private: true })).toBe("This chat is private already.");
		// Robin's message is the newest in the copy: the admin can't have it answered as if it were their own.
		expect(await refusal(a, { type: "continue", conversationId: copy })).toMatch(/someone else's turn/);
	});

	it("keeps the source's own model, also after a restart", async () => {
		let a = await start();
		const source = await newChat(a);
		const ownModel = { provider: "faux", modelId: "mine", name: "Mine" };
		await app!.runtime.harness.commit(async (tx) => {
			Object.assign(await tx.doc(ConversationMetaDoc, Number(source) as ConversationId), { ownModel, ownThinking: "high" });
		}, BACKGROUND_CONTEXT);
		const copy = await fork(a, source);
		const agent = () => app!.runtime.harness.snapshot(AgentDoc, Number(copy) as ConversationId, BACKGROUND_CONTEXT);
		for (const restarted of [false, true]) {
			if (restarted) {
				await shutDown();
				a = await start(true);
			}
			expect(await metaOf(copy)).toMatchObject({ ownModel, ownThinking: "high" });
			expect(await agent()).toMatchObject({ model: { modelId: "mine" }, thinkingLevel: "high" });
		}
	});

	it("shares saved MCP results, which a delete keeps while another chat names them, and copies screenshots", async () => {
		const a = await start();
		const out = join(dir, "outputs", "mcp");
		mkdirSync(out, { recursive: true });
		const saved = join(out, "mcp-1700000000000-0123456789ab.txt");
		writeFileSync(saved, "saved result");
		const source = await newChat(a);
		await append(source, userDraft(`the result is in ${saved}`));
		await append(source, shotDraft("shot.jpg"));
		const shots = (id: string) => shotPath(id, "shot.jpg");
		writeShots(source, "shot.jpg");
		mkdirSync(join(dir, "browser", source, "files"), { recursive: true });
		const [first, second] = [await fork(a, source), await fork(a, source)];
		expect(existsSync(shots(first))).toBe(true);
		expect(existsSync(join(dir, "browser", first, "files"))).toBe(false);
		await ok(a, { type: "conversation_delete", conversationId: first });
		await ok(a, { type: "conversation_delete", conversationId: source });
		expect([existsSync(saved), existsSync(shots(second))]).toEqual([true, true]);
		await ok(a, { type: "conversation_delete", conversationId: second });
		expect(existsSync(saved)).toBe(false);
	});

	it("refuses a chat that runs, compacts, waits or has queued messages, and voice and sub-agent chats", async () => {
		const a = await start();
		const refused = async (conversationId: string) => refusal(a, { type: "conversation_fork", conversationId });
		const busy = /This chat is busy/;
		const source = await newChat(a);
		await ok(a, { type: "submit", conversationId: source, text: "long lab 40", requestId: "l1" });
		expect(await refused(source)).toMatch(busy);
		await ok(a, { type: "submit", conversationId: source, text: "say next", requestId: "l2", mode: "follow_up" });
		await ok(a, { type: "abort", conversationId: source });
		await waitFor(async () => (await summaryOf(source)).status !== "running", 20_000, "stopped");

		const asking = await newChat(a);
		await ok(a, { type: "submit", conversationId: asking, text: "touch prod busy", requestId: "w1" });
		await waitFor(() => app!.runtime.approvals.list(asking)[0], 20_000, "approval");
		expect(await refused(asking)).toMatch(busy);

		const compacting = await newChat(a);
		await app!.runtime.harness.commit(async (tx) => {
			(await tx.doc(LiveDoc, Number(compacting) as ConversationId)).compactions = [{ taskId: 1 as never, trigger: "manual", blocking: false, attempt: 1 }];
		}, BACKGROUND_CONTEXT);
		expect(await refused(compacting)).toMatch(busy);

		const queued = await newChat(a);
		await app!.runtime.harness.commit(async (tx) => {
			(await tx.doc(InboxDoc, Number(queued) as ConversationId)).items.push({ id: 1 as never, mode: "followUp", content: "later" });
		}, BACKGROUND_CONTEXT);
		expect(await refused(queued)).toMatch(busy);

		const voice = String((await app!.runtime.createConversation({ kind: "chat", title: "Voice", source: "assist", memberTools: true })).id);
		expect((await summaryOf(voice)).voice).toBe(true);
		expect(await refused(voice)).toMatch(/Voice and sub-agent chats/);
		const parent = await newChat(a);
		await say(a, parent, "delegate lab");
		const child = (await summaries()).find((c) => c.parentId === parent)!.id;
		expect(await refused(child)).toMatch(/Voice and sub-agent chats/);
	});

	it("refuses a chat whose turn ends while its entries are read", async () => {
		const a = await start();
		const source = await newChat(a);
		await ok(a, { type: "submit", conversationId: source, text: "long lab 2", requestId: "r1" });
		await waitFor(async () => (await answers(source)) > 0, 20_000, "tool call");
		const real = await conversationOf(source);
		// The read is held open until the running turn has ended.
		const held = {
			id: real.id,
			entries: async (...args: Parameters<typeof real.entries>) => {
				const page = await real.entries(...args);
				await waitFor(async () => (await summaryOf(source)).status === "idle", 20_000, "run end");
				return page;
			},
		} as unknown as typeof real;
		const actor = app!.runtime.auth.actorById((await summaryOf(source)).ownerUserId!)!;
		await expect(copyConversation(app!.runtime, held, actor, { type: "conversation_fork", conversationId: source }, new AttachmentStaging())).rejects.toThrow(/This chat is busy/);
	});

	it("stops at an entry kind it does not know and leaves nothing behind", async () => {
		const a = await start();
		const source = await newChat(a);
		await append(source, userDraft("hello"));
		await append(source, { kind: "x.unknown" });
		const before = (await summaries()).length;
		expect(await refusal(a, { type: "conversation_fork", conversationId: source })).toMatch(/holds a "x\.unknown" entry/);
		expect((await summaries()).length).toBe(before);
	});
});

describe("rewind", () => {
	it("copies up to just before a typed message and answers with its text; the source stays whole", async () => {
		const a = await start();
		const source = await newChat(a);
		await say(a, source, "say first");
		await say(a, source, "say second");
		const whole = await entriesOf(source);
		await a.request({ type: "subscribe", conversationId: source });
		const second = await waitFor(() => itemsOf(a, source).filter((i) => i.type === "user")[1], 10_000, "items");
		const rewound = await ok(a, { type: "conversation_rewind", conversationId: source, entryId: second.id });
		expect(rewound.text).toBe("say second");
		const at = whole.findIndex((e) => String(e.id) === second.id);
		expect((await entriesOf(rewound.conversationId)).map((e) => e.model)).toEqual(whole.slice(0, at).map((e) => e.model));
		expect(await entriesOf(source)).toEqual(whole);
		// Nothing was sent: the copy rests until the person does.
		expect((await summaryOf(rewound.conversationId)).status).toBe("idle");
	});

	it("leaves the screenshots of the cut-off part behind", async () => {
		const a = await start();
		const source = await newChat(a);
		await append(source, userDraft("look"));
		await append(source, shotDraft("early.jpg"));
		const later = await append(source, userDraft("look again"));
		await append(source, shotDraft("late.jpg"));
		writeShots(source, "early.jpg", "late.jpg", "unnamed.jpg");
		const copied = (id: string) => ["early.jpg", "late.jpg", "unnamed.jpg"].filter((file) => existsSync(shotPath(id, file)));
		expect(copied(await fork(a, source))).toEqual(["early.jpg", "late.jpg"]);
		const rewind = async (entryId: EntryId) => (await ok(a, { type: "conversation_rewind", conversationId: source, entryId: String(entryId) })).conversationId;
		expect(copied(await rewind(later.id))).toEqual(["early.jpg"]);
		const first = (await entriesOf(source))[0]!;
		expect(existsSync(join(dir, "browser", await rewind(first.id), "shots"))).toBe(false);
	});

	it("refuses anything but a message a person typed", async () => {
		const a = await start();
		const source = await newChat(a);
		const task = await append(source, userDraft("from the parent", "subagent:1"));
		const answer = await append(source, { kind: "pi.assistant", model: [fauxAssistantMessage([fauxText("ok")])] });
		for (const entryId of [task.id, answer.id, 999_999 as EntryId]) {
			expect(await refusal(a, { type: "conversation_rewind", conversationId: source, entryId: String(entryId) })).toBe("A chat can only be rewound to a message a person typed.");
		}
	});
});
