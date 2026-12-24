/**
 * Chat lock (`conversation_update` with `locked`, src/api/conversation-update.ts; the refusal in src/api/conversation-delete.ts):
 * only a chat's own person locks or unlocks it (admins included), a locked chat can't be deleted by either path, and
 * lock changes nothing else.
 */
import type { ConversationSummary, ServerFrame } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.ts";
import { bootBrain, realGuard } from "./brain-helpers.ts";
import { removeDir, sessionCookie, TestClient, tempDir, waitFor } from "./helpers.ts";

let app: App | undefined;
let dir: string | undefined;
const clients: TestClient[] = [];
afterEach(async () => {
	for (const client of clients.splice(0)) client.close();
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
});

type Hello = Extract<ServerFrame, { type: "hello" }>;
const LOCKED_DELETE = "This chat is locked. Unlock it first, then delete.";

async function connect(cookie: string): Promise<{ client: TestClient; hello: Hello }> {
	const client = await TestClient.connect(app!.url, cookie);
	clients.push(client);
	return { client, hello: await client.next<Hello>((f) => f.type === "hello") };
}

async function start() {
	dir = await tempDir("jeffi-lock-");
	app = await bootBrain({ dataDir: dir, guard: realGuard(dir) });
	const admin = await connect(await sessionCookie(app.url));
	const user = app.runtime.auth.upsertHaUser({ haUserId: "ha-robin", username: "robin", displayName: "robin", isHaAdmin: false });
	const robin = await connect(`jeffi_session=${app.runtime.auth.createSession(user.userId).id}`);
	return { admin, robin };
}

const newChat = async (client: TestClient, title: string): Promise<string> => {
	const ack = await client.request({ type: "new_conversation", title });
	if (!ack.ok) throw new Error(ack.error);
	return (ack.data as { conversationId: string }).conversationId;
};
const find = async (id: string): Promise<ConversationSummary | undefined> => (await app!.runtime.listConversations()).find((c) => c.id === id);
const lock = (client: TestClient, conversationId: string, locked: boolean) => client.request({ type: "conversation_update", conversationId, locked });
const del = (client: TestClient, conversationId: string) => client.request({ type: "conversation_delete", conversationId });

describe("chat lock", () => {
	it("lets a person lock and unlock their own chat, shows it in the summary, and keeps rename, archive and restore working", async () => {
		const { robin } = await start();
		const mine = await newChat(robin.client, "mine");
		expect((await find(mine))?.locked).toBeUndefined();
		expect((await lock(robin.client, mine, true)).ok).toBe(true);
		expect((await find(mine))?.locked).toBe(true);
		expect((await robin.client.request({ type: "conversation_update", conversationId: mine, title: "renamed" })).ok).toBe(true);
		expect((await robin.client.request({ type: "conversation_update", conversationId: mine, archived: true })).ok).toBe(true);
		expect((await robin.client.request({ type: "conversation_update", conversationId: mine, archived: false })).ok).toBe(true);
		expect(await find(mine)).toMatchObject({ title: "renamed", locked: true });
		expect((await lock(robin.client, mine, false)).ok).toBe(true);
		expect((await find(mine))?.locked).toBeUndefined();
		expect((await lock(robin.client, mine, "yes" as never)).ok).toBe(false);
	});

	it("refuses another member and an admin: nobody locks, unlocks or overrides someone else's lock", async () => {
		const { admin, robin } = await start();
		const mine = await newChat(robin.client, "mine");
		const household = await robin.client.request({ type: "conversation_update", conversationId: mine, visibility: "household" });
		expect(household.ok).toBe(true);
		const refusal = { ok: false, error: "only the person who started this chat can lock or unlock it" };
		expect(await lock(admin.client, mine, true)).toMatchObject(refusal);
		expect((await find(mine))?.locked).toBeUndefined();
		expect((await lock(robin.client, mine, true)).ok).toBe(true);
		expect(await lock(admin.client, mine, false)).toMatchObject(refusal);
		expect((await find(mine))?.locked).toBe(true);
		// And a member can't lock the admin's chat (they can't even open it).
		const adminChat = await newChat(admin.client, "admin's");
		expect((await lock(robin.client, adminChat, true)).ok).toBe(false);
		expect((await find(adminChat))?.locked).toBeUndefined();
	});

	it("refuses the single delete while locked, for the person and for an admin; deletes after unlocking", async () => {
		const { admin, robin } = await start();
		const mine = await newChat(robin.client, "mine");
		expect((await lock(robin.client, mine, true)).ok).toBe(true);
		expect(await del(robin.client, mine)).toMatchObject({ ok: false, error: LOCKED_DELETE });
		expect(await del(admin.client, mine)).toMatchObject({ ok: false, error: LOCKED_DELETE });
		expect(await find(mine)).toBeDefined();
		expect((await lock(robin.client, mine, false)).ok).toBe(true);
		expect((await del(robin.client, mine)).ok).toBe(true);
		expect(await find(mine)).toBeUndefined();
		// An unlocked chat deletes as before.
		const plain = await newChat(robin.client, "plain");
		expect((await del(robin.client, plain)).ok).toBe(true);
	});

	it("skips a locked archived chat in the bulk delete, naming the reason, and deletes the others", async () => {
		const { robin } = await start();
		const keep = await newChat(robin.client, "locked one");
		const go = await newChat(robin.client, "plain one");
		expect((await lock(robin.client, keep, true)).ok).toBe(true);
		for (const id of [keep, go]) expect((await robin.client.request({ type: "conversation_update", conversationId: id, archived: true })).ok).toBe(true);
		const ack = (await robin.client.request({ type: "conversation_delete", allArchived: true })) as unknown as { ok: boolean; data: { deleted: string[]; skipped: { id: string; title: string; reason: string }[] } };
		expect(ack.ok).toBe(true);
		expect(ack.data.deleted).toEqual([go]);
		expect(ack.data.skipped).toEqual([{ id: keep, title: "locked one", reason: LOCKED_DELETE }]);
		expect(await find(keep)).toMatchObject({ locked: true, archived: true });
		expect(await find(go)).toBeUndefined();
	});

	it("can't lock a primary chat or a sub-agent", async () => {
		const { admin, robin } = await start();
		expect(await lock(robin.client, robin.hello.rootConversationId, true)).toMatchObject({ ok: false, error: expect.stringContaining("can't be locked") });
		expect(await lock(admin.client, admin.hello.rootConversationId, true)).toMatchObject({ ok: false, error: expect.stringContaining("can't be locked") });
		const parent = await newChat(admin.client, "parent");
		await admin.client.request({ type: "submit", conversationId: parent, text: "delegate lab", requestId: "lock-sub" });
		await waitFor(async () => (await app!.runtime.listConversations()).some((c) => c.parentId === parent), 20_000, "sub-agent");
		const kid = (await app!.runtime.listConversations()).find((c) => c.parentId === parent)!;
		expect(await lock(admin.client, kid.id, true)).toMatchObject({ ok: false, error: expect.stringContaining("can't be locked") });
		expect((await find(kid.id))?.locked).toBeUndefined();
	});
});
