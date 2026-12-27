/**
 * Red-team tests for the multi-user API: a real runtime (the scripted dev model, the real guard) and a real socket per
 * person. A member never sees, opens, answers or deletes what is not theirs, and never receives an admin view.
 */
import type { ConversationSummary, ServerFrame } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import type { App } from "../src/app.ts";
import { assertRunIsTheirs } from "../src/api/frames.ts";
import { USER_ENTRY_KIND } from "../src/api/mapping.ts";
import { StandingGrantsDoc } from "../src/harness/docs.ts";
import { bootBrain, itemsOf, realGuard } from "./brain-helpers.ts";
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
type Request = Parameters<TestClient["request"]>[0];
const ADMIN_ONLY_FRAMES = ["hosts", "mcp", "mcp_view", "vault", "vault_settings", "browser", "memory_review", "memory_changed", "settings_view", "models"];

async function connect(cookie: string): Promise<{ client: TestClient; hello: Hello }> {
	const client = await TestClient.connect(app!.url, cookie);
	clients.push(client);
	return { client, hello: await client.next<Hello>((f) => f.type === "hello") };
}

function person(username: string): { userId: number; cookie: string } {
	const user = app!.runtime.auth.upsertHaUser({ haUserId: `ha-${username}`, username, displayName: username, isHaAdmin: false });
	return { userId: user.userId, cookie: `jeffi_session=${app!.runtime.auth.createSession(user.userId).id}` };
}

async function start() {
	dir = await tempDir("jeffi-iso-");
	app = await bootBrain({ dataDir: dir, guard: realGuard(dir) });
	const a = await connect(await sessionCookie(app.url));
	const robin = person("robin");
	const b = await connect(robin.cookie);
	return { a, b, robin };
}

const created = async (client: TestClient, frame: Request): Promise<string> => {
	const ack = await client.request(frame);
	if (!ack.ok) throw new Error(ack.error);
	return (ack.data as { conversationId: string }).conversationId;
};
const titles = (list: ConversationSummary[]) => list.map((c) => c.title);
const lists = (client: TestClient) => client.frames.filter((f): f is Extract<ServerFrame, { type: "conversations" }> => f.type === "conversations");
const approvalFrames = (client: TestClient) => client.frames.filter((f): f is Extract<ServerFrame, { type: "approvals" }> => f.type === "approvals");
const grantFrames = (client: TestClient) => client.frames.filter((f): f is Extract<ServerFrame, { type: "grants" }> => f.type === "grants");

describe("private chat isolation", () => {
	it("gives a member their own Home chat and hides everyone else's", async () => {
		const { a, b, robin } = await start();
		expect(a.hello.rootConversationId).toBe(String(app!.runtime.rootId));
		expect(b.hello.rootConversationId).not.toBe(a.hello.rootConversationId);
		expect(titles(b.hello.conversations)).toEqual(["Home"]);
		expect(b.hello.conversations[0]).toMatchObject({ visibility: "private", ownerUserId: robin.userId });
		// A second connection of the same person reuses that Home.
		const again = await connect(`jeffi_session=${app!.runtime.auth.createSession(robin.userId).id}`);
		expect(again.hello.rootConversationId).toBe(b.hello.rootConversationId);

		const adminChat = await created(a.client, { type: "new_conversation", title: "Admin private" });
		for (const id of [a.hello.rootConversationId, adminChat]) {
			for (const frame of [
				{ type: "subscribe", conversationId: id },
				{ type: "load_earlier", conversationId: id, beforeId: "99" },
				{ type: "submit", conversationId: id, text: "hi", requestId: "x" },
				{ type: "abort", conversationId: id },
				{ type: "continue", conversationId: id },
				{ type: "withdraw", conversationId: id, queuedId: "1" },
				{ type: "conversation_update", conversationId: id, title: "mine now" },
				{ type: "conversation_delete", conversationId: id },
				{ type: "compact", conversationId: id },
				{ type: "reset", conversationId: id },
			] as const) {
				const ack = await b.client.request(frame);
				expect([frame.type, ack.ok]).toEqual([frame.type, false]);
			}
		}
		expect(titles(await app!.runtime.listConversations())).toContain("Admin private");
		expect(b.client.frames.some((f) => f.type === "snapshot" || f.type === "earlier")).toBe(false);
		await b.client.next((f) => f.type === "conversations");
		for (const f of lists(b.client)) expect(titles(f.conversations)).not.toContain("Admin private");
	});

	it("lets a member delete only their own private chat", async () => {
		const { a, b } = await start();
		const scratch = await created(b.client, { type: "new_conversation", title: "scratch" });
		expect((await b.client.request({ type: "conversation_delete", conversationId: a.hello.rootConversationId })).ok).toBe(false);
		expect((await b.client.request({ type: "conversation_delete", conversationId: b.hello.rootConversationId })).ok).toBe(false);
		expect((await b.client.request({ type: "conversation_delete", conversationId: scratch })).ok).toBe(true);
		expect((await app!.runtime.listConversations()).map((c) => c.id)).toContain(a.hello.rootConversationId);
		expect((await app!.runtime.listConversations()).map((c) => c.id)).not.toContain(scratch);
	});
});

describe("admin view isolation", () => {
	it("sends a member none of the admin frames and refuses every admin frame", async () => {
		const { a, b } = await start();
		expect(a.client.frames.some((f) => f.type === "mcp_view")).toBe(true);
		expect(b.hello.hosts).toEqual([]);
		expect(b.hello.agent.vault).toBe("absent");
		// Broadcasts reach the admin only.
		for (const frame of [
			{ type: "host_update", host: "lab", remove: true },
			{ type: "settings_get", section: "general" },
			{ type: "settings_save", section: "household", value: {} },
			{ type: "vault_unlock", password: "x" },
			{ type: "vault_lock" },
			{ type: "memory_review_action", id: "1", action: "promote" },
			{ type: "models_get" },
			{ type: "prompt_get" },
		] as unknown as Request[]) {
			const ack = await b.client.request(frame);
			expect([frame.type, ack.ok, ack.ok ? "" : ack.error]).toEqual([frame.type, false, "admin access required"]);
		}
		// The refused member frame removed nothing; the admin's own removal reaches the admin only.
		expect(app!.runtime.hosts.get("lab")).toBeDefined();
		expect((await a.client.request({ type: "host_update", host: "lab", remove: true })).ok).toBe(true);
		await a.client.next((f) => f.type === "hosts" && !f.hosts.some((h) => h.name === "lab"));
		expect(b.client.frames.filter((f) => ADMIN_ONLY_FRAMES.includes(f.type)).map((f) => f.type)).toEqual([]);
		expect(app!.runtime.hosts.get("lab")).toBeUndefined();
	});
});

describe("browser routes", () => {
	it("refuses a member the browser downloads and screenshots", async () => {
		const { robin } = await start();
		for (const path of ["/api/browser/1/downloads/report.csv", "/api/browser/1/shots/latest.png"]) {
			const res = await fetch(`${app!.url}${path}`, { headers: { cookie: robin.cookie } });
			expect([path, res.status]).toEqual([path, 403]);
		}
	});
});

describe("approvals and grants between people", () => {
	it("hides an admin's pending approval from a member and refuses their answer or revoke", async () => {
		const { a, b } = await start();
		const root = a.hello.rootConversationId;
		await a.client.request({ type: "subscribe", conversationId: root });
		await a.client.request({ type: "submit", conversationId: root, text: "touch prod iso1", requestId: "r1" });
		const asked = await a.client.next<Extract<ServerFrame, { type: "approvals" }>>((f) => f.type === "approvals" && f.approvals.length > 0);
		const request = asked.approvals[0]!;
		expect(request.requestedBy).toBeDefined();
		for (const decision of ["allow_conversation", "allow_once", "deny"] as const) {
			expect([decision, (await b.client.request({ type: "approve", approvalId: request.id, decision })).ok]).toEqual([decision, false]);
		}
		expect(app!.runtime.approvals.list()).toHaveLength(1);
		expect(approvalFrames(b.client).every((f) => f.approvals.length === 0)).toBe(true);
		expect((await a.client.request({ type: "approve", approvalId: request.id, decision: "allow_conversation" })).ok).toBe(true);
		const granted = await a.client.next<Extract<ServerFrame, { type: "grants" }>>((f) => f.type === "grants" && f.grants.length === 1);
		expect(granted.grants[0]!.grantedBy).toBe(request.requestedBy);
		expect((await b.client.request({ type: "grant_revoke", grantId: granted.grants[0]!.id })).ok).toBe(false);
		expect(app!.runtime.approvals.grants()).toHaveLength(1);
		expect(grantFrames(b.client).every((f) => f.grants.length === 0)).toBe(true);
		expect((await a.client.request({ type: "grant_revoke", grantId: granted.grants[0]!.id })).ok).toBe(true);
	});

	it("shares a household chat, restricts changes to its owner or an admin, keeps a used one shared, and evicts a member when an empty one goes private", { timeout: 15_000 }, async () => {
		const { a, b } = await start();
		const family = await created(b.client, { type: "new_conversation", title: "Family", visibility: "household" });
		await a.client.next((f) => f.type === "conversations" && f.conversations.some((c) => c.id === family));
		const tom = await connect(person("tom").cookie);
		expect(titles(tom.hello.conversations)).toContain("Family");
		for (const who of [a, b, tom]) expect((await who.client.request({ type: "subscribe", conversationId: family })).ok).toBe(true);
		for (const frame of [
			{ type: "conversation_update", conversationId: family, title: "x" },
			{ type: "conversation_update", conversationId: family, visibility: "private" },
			{ type: "conversation_update", conversationId: family, archived: true },
			{ type: "conversation_delete", conversationId: family },
			{ type: "compact", conversationId: family },
			{ type: "reset", conversationId: family },
		] as const) {
			expect([frame.type, (await tom.client.request(frame)).ok]).toEqual([frame.type, false]);
		}
		// Tom may talk in it.
		expect((await tom.client.request({ type: "submit", conversationId: family, text: "hello family", requestId: "t1" })).ok).toBe(true);
		await waitFor(() => itemsOf(tom.client, family).some((i) => i.type === "user"), 10_000, "tom's message");

		// A household chat with messages stays shared: what the household wrote never lands in a private context.
		const refused = await b.client.request({ type: "conversation_update", conversationId: family, visibility: "private" });
		expect(refused.ok).toBe(false);
		expect(refused.ok ? "" : refused.error).toMatch(/stays shared/);

		// An empty household chat may still go private, and a member subscribed to it is evicted.
		const plans = await created(b.client, { type: "new_conversation", title: "Plans", visibility: "household" });
		await tom.client.next((f) => f.type === "conversations" && f.conversations.some((c) => c.id === plans));
		for (const who of [a, tom]) expect((await who.client.request({ type: "subscribe", conversationId: plans })).ok).toBe(true);
		const mark = tom.client.frames.length;
		expect((await b.client.request({ type: "conversation_update", conversationId: plans, visibility: "private" })).ok).toBe(true);
		await tom.client.next((f) => f.type === "conversations" && !f.conversations.some((c) => c.id === plans), 5_000, mark);
		expect((await tom.client.request({ type: "submit", conversationId: plans, text: "still here?", requestId: "t2" })).ok).toBe(false);
		// Admin still opens any chat; the owner too.
		expect((await a.client.request({ type: "submit", conversationId: plans, text: "admin check", requestId: "a1" })).ok).toBe(true);
		const after = tom.client.frames.length;
		await waitFor(() => itemsOf(a.client, plans).some((i) => i.type === "user" && i.text === "admin check"), 10_000, "admin message");
		expect(tom.client.frames.slice(after).some((f) => (f.type === "items" || f.type === "live") && f.conversationId === plans)).toBe(false);
	});

	it("stops streaming a household chat to a member once an admin narrows their areas", { timeout: 15_000 }, async () => {
		const { a, b, robin } = await start();
		const family = await created(a.client, { type: "new_conversation", title: "Family", visibility: "household" });
		for (const who of [a, b]) expect((await who.client.request({ type: "subscribe", conversationId: family })).ok).toBe(true);
		expect((await a.client.request({ type: "submit", conversationId: family, text: "before", requestId: "n0" })).ok).toBe(true);
		await waitFor(() => itemsOf(b.client, family).some((i) => i.type === "user" && i.text === "before"), 10_000, "robin sees the first message");
		const mark = b.client.frames.length;
		app!.runtime.auth.updateUserPolicy(robin.userId, { allowedAreas: ["kitchen"] });
		await b.client.next((f) => f.type === "conversations" && !f.conversations.some((c) => c.id === family), 5_000, mark);
		const after = b.client.frames.length;
		expect((await a.client.request({ type: "submit", conversationId: family, text: "after the change", requestId: "n1" })).ok).toBe(true);
		await waitFor(() => itemsOf(a.client, family).some((i) => i.type === "user" && i.text === "after the change"), 10_000, "admin message");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(b.client.frames.slice(after).some((f) => (f.type === "items" || f.type === "live" || f.type === "snapshot") && f.conversationId === family)).toBe(false);
		expect((await b.client.request({ type: "submit", conversationId: family, text: "still here?", requestId: "n2" })).ok).toBe(false);
	});

	it("counts a message as activity only for the person who sent it", async () => {
		const { a, b, robin } = await start();
		const family = await created(a.client, { type: "new_conversation", title: "Family", visibility: "household" });
		await b.client.request({ type: "subscribe", conversationId: family });
		const mark = Date.now();
		expect((await b.client.request({ type: "submit", conversationId: family, text: "hi", requestId: "s1" })).ok).toBe(true);
		const doc = await app!.runtime.harness.snapshot(StandingGrantsDoc, BACKGROUND_CONTEXT);
		expect(Object.keys(doc?.activity ?? {})).toEqual([`${family}:${robin.userId}`]);
		expect(doc!.activity[`${family}:${robin.userId}`]).toBeGreaterThanOrEqual(mark);
	});
});

describe("runs in a shared household chat", () => {
	const BUSY = "someone else's turn is currently running in this shared chat";

	it("keeps a member from continuing the run an admin started and that failed", async () => {
		const { a, b } = await start();
		const family = await created(a.client, { type: "new_conversation", title: "Family", visibility: "household" });
		await a.client.request({ type: "subscribe", conversationId: family });
		await b.client.request({ type: "subscribe", conversationId: family });
		expect((await a.client.request({ type: "submit", conversationId: family, text: "break", requestId: "ra" })).ok).toBe(true);
		await waitFor(async () => (await app!.runtime.listConversations()).find((c) => c.id === family)?.status === "failed", 10_000, "run failed");
		const resumed = await b.client.request({ type: "continue", conversationId: family });
		expect([resumed.ok, resumed.ok ? "" : resumed.error]).toEqual([false, BUSY]);
		// The person who started it may resume it.
		expect((await a.client.request({ type: "continue", conversationId: family })).ok).toBe(true);
	});

	it("refuses steer, follow-up, continue, withdraw and abort into another person's active run, except an admin's abort", async () => {
		const live = (first: number | undefined) => ({ harness: { snapshot: async () => ({ run: first === undefined ? undefined : { first } }) } }) as never;
		const conversation = { id: 5, entries: async () => ({ items: [{ id: 3, kind: USER_ENTRY_KIND, data: { userId: 1, requestId: "r" } }] }) } as never;
		const member = { userId: 2, role: "member" as const };
		const admin = { userId: 1, role: "admin" as const };
		for (const action of ["submit", "continue", "withdraw", "abort"] as const) {
			await expect(assertRunIsTheirs(live(3), conversation, member, action)).rejects.toThrow(BUSY);
		}
		await expect(assertRunIsTheirs(live(3), conversation, { userId: 3, role: "admin" }, "abort")).resolves.toBeUndefined();
		for (const action of ["submit", "continue", "withdraw", "abort"] as const) {
			await expect(assertRunIsTheirs(live(3), conversation, admin, action)).resolves.toBeUndefined();
		}
		for (const action of ["submit", "withdraw", "abort"] as const) {
			await expect(assertRunIsTheirs(live(undefined), conversation, member, action)).resolves.toBeUndefined();
		}
	});

	it("gives a run that names no user message to the author of the newest one", async () => {
		const admin = { userId: 1, role: "admin" as const };
		const member = { userId: 2, role: "member" as const };
		const message = { id: 3, kind: USER_ENTRY_KIND, data: { userId: 1, requestId: "r" } };
		const answer = { id: 4, kind: "pi.assistant" };
		const conversation = { id: 5, entries: async (range: { minEntryId?: number }) => ({ items: range.minEntryId === 4 ? [answer] : [answer, message] }) } as never;
		const snapshot = (doc: object) => ({ harness: { snapshot: async () => doc } }) as never;
		// A continued run without `first`, one whose `first` is an answer, and the failure either leaves behind.
		for (const run of [{}, { first: 4 }]) {
			for (const action of ["submit", "continue", "withdraw", "abort"] as const) {
				await expect(assertRunIsTheirs(snapshot({ run }), conversation, member, action)).rejects.toThrow(BUSY);
				await expect(assertRunIsTheirs(snapshot({ run }), conversation, admin, action)).resolves.toBeUndefined();
			}
			await expect(assertRunIsTheirs(snapshot({ runFailure: run }), conversation, member, "continue")).rejects.toThrow(BUSY);
			await expect(assertRunIsTheirs(snapshot({ runFailure: run }), conversation, admin, "continue")).resolves.toBeUndefined();
		}
	});

	it("keeps a member from continuing an admin's answered chat, also after the admin's continue failed", async () => {
		const { a, b } = await start();
		const family = await created(a.client, { type: "new_conversation", title: "Family", visibility: "household" });
		await a.client.request({ type: "subscribe", conversationId: family });
		await b.client.request({ type: "subscribe", conversationId: family });
		const status = async () => (await app!.runtime.listConversations()).find((c) => c.id === family)?.status;
		expect((await a.client.request({ type: "submit", conversationId: family, text: "hello", requestId: "ra" })).ok).toBe(true);
		await waitFor(async () => itemsOf(a.client, family).some((i) => i.type === "assistant") && (await status()) === "idle", 10_000, "answered");
		const refused = async () => {
			const resumed = await b.client.request({ type: "continue", conversationId: family });
			expect([resumed.ok, resumed.ok ? "" : resumed.error]).toEqual([false, BUSY]);
		};
		await refused();
		// Nothing to answer: the admin's continued run ends without an answer and names no first entry.
		expect((await a.client.request({ type: "continue", conversationId: family })).ok).toBe(true);
		const ended = async () => (await app!.runtime.harness.snapshot(LiveDoc, Number(family) as ConversationId, BACKGROUND_CONTEXT))?.runFailure;
		await waitFor(async () => (await ended())?.reason === "nothing_to_answer", 10_000, "continued run ended");
		expect((await ended())?.first).toBeUndefined();
		await refused();
	});
});

describe("household tool sandbox", () => {
	it("refuses sharing a chat that already has messages, and refuses bash for an admin in a household chat", async () => {
		const { a } = await start();
		const root = a.hello.rootConversationId;
		const used = await created(a.client, { type: "new_conversation", title: "Used" });
		await a.client.request({ type: "subscribe", conversationId: used });
		expect((await a.client.request({ type: "submit", conversationId: used, text: "hello", requestId: "u1" })).ok).toBe(true);
		await waitFor(() => itemsOf(a.client, used).some((i) => i.type === "user"), 10_000, "message");
		const flipped = await a.client.request({ type: "conversation_update", conversationId: used, visibility: "household" });
		expect([flipped.ok, flipped.ok ? "" : flipped.error]).toEqual([false, "only an empty chat can be shared with the household; start a new household chat instead"]);
		expect(root).toBeDefined();

		const empty = await created(a.client, { type: "new_conversation", title: "Empty" });
		expect((await a.client.request({ type: "conversation_update", conversationId: empty, visibility: "household" })).ok).toBe(true);
		await a.client.request({ type: "subscribe", conversationId: empty });
		expect((await a.client.request({ type: "submit", conversationId: empty, text: 'call bash {"host":"lab","command":"touch /tmp/iso-household"}', requestId: "h1" })).ok).toBe(true);
		const result = await waitFor(() => itemsOf(a.client, empty).find((i) => i.type === "tool_result"), 20_000, "tool result");
		expect(result).toMatchObject({ type: "tool_result", name: "bash", isError: true });
		expect(app!.runtime.approvals.list()).toEqual([]);
	});
});

describe("member-mode runtime", () => {
	it("blocks bash in a member's chat: the guard refuses it before anything runs or is asked", async () => {
		const { b } = await start();
		const home = b.hello.rootConversationId;
		await b.client.request({ type: "subscribe", conversationId: home });
		const ack = await b.client.request({ type: "submit", conversationId: home, text: 'call bash {"host":"lab","command":"touch /tmp/iso-member"}', requestId: "m1" });
		expect(ack.ok).toBe(true);
		const result = await waitFor(() => itemsOf(b.client, home).find((i) => i.type === "tool_result" && i.name === "bash"), 20_000, "tool result");
		expect(result).toMatchObject({ type: "tool_result", name: "bash", isError: true });
		expect(app!.runtime.approvals.list()).toEqual([]);
	});
});
