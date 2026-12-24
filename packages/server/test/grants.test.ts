/**
 * Standing approvals ("don't ask again") are bounded: a time limit (default 60 min) and the owner's inactivity in the
 * conversation (default 15 min), whichever is first; never for destructive calls
 * unless given within it; limited to the current run for the privileged vault identity; listed with their end and
 * revocable; and they survive a restart with their original expiry.
 */
import type { ApprovalRequest, GrantInfo, ServerFrame, ToolResultItem } from "@jeffi/shared/protocol";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { createScriptedGuard, type ScriptedGuard } from "./fallback-guard.ts";
import type { App } from "../src/app.ts";
import { defaultGuardSettings } from "../src/guard/index.ts";
import type { GuardInput } from "../src/guard/types.ts";
import { grantCovers, grantDeadline, type StandingGrant } from "../src/harness/docs.ts";
import { answer, boot, type Faux, fauxModels, removeDir, TestClient, tempDir, toolCall, waitFor } from "./helpers.ts";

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

/** bash asks: `rm` is destructive, anything else write. Grants last 60 min, 15 min idle (the defaults). */
function guard(): ScriptedGuard {
	const g = createScriptedGuard((input: GuardInput) => {
		if (input.tool !== "bash") return { action: "allow", class: "read", rule: "test.read", reason: "read-only" };
		const command = String((input.arguments as { command?: string }).command);
		return command.startsWith("rm") ? { action: "ask", class: "destructive", rule: "test.rm", reason: "deletes" } : { action: "ask", class: "write", rule: "test.write", reason: "writes" };
	});
	return Object.assign(g, { settings: defaultGuardSettings });
}

async function start(g: ScriptedGuard, faux: Faux = fauxModels()) {
	dir ??= await tempDir();
	app = await boot({ dataDir: dir, guard: g, faux });
	const client = await TestClient.connect(app.url);
	clients.push(client);
	const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
	const root = hello.rootConversationId;
	await client.request({ type: "subscribe", conversationId: root });
	return { client, root, faux };
}

async function pending(client: TestClient, callId: string): Promise<ApprovalRequest> {
	const frame = await client.next<Extract<ServerFrame, { type: "approvals" }>>((f) => f.type === "approvals" && f.approvals.some((a) => a.callId === callId), 10_000);
	return frame.approvals.find((a) => a.callId === callId)!;
}

function result(client: TestClient, conversationId: string, callId: string): ToolResultItem | undefined {
	for (const f of [...client.frames].reverse()) {
		if ((f.type === "snapshot" || f.type === "items") && f.conversationId === conversationId) {
			const hit = f.items.find((i): i is ToolResultItem => i.type === "tool_result" && i.callId === callId);
			if (hit) return hit;
		}
	}
	return undefined;
}

const lastGrants = (client: TestClient): GrantInfo[] => {
	const frames = client.frames.filter((f): f is Extract<ServerFrame, { type: "grants" }> => f.type === "grants");
	return frames[frames.length - 1]?.grants ?? [];
};

const asked = (client: TestClient, callId: string) => client.frames.some((f) => f.type === "approvals" && f.approvals.some((a) => a.callId === callId));

describe("standing approvals", () => {
	it("are offered for 60 minutes, end at the idle limit, are listed, and can be revoked", async () => {
		const g = guard();
		const { client, root, faux } = await start(g);
		faux.faux.setResponses([toolCall("bash", { host: "lab", command: "echo one" }, "c1"), toolCall("bash", { host: "lab", command: "echo two" }, "c2"), answer("done")]);
		await client.request({ type: "submit", conversationId: root, text: "go", requestId: "r1" });
		const first = await pending(client, "c1");
		expect(first.grant).toEqual({ minutes: 60, scope: "timed", idleMinutes: 15 });
		await client.request({ type: "approve", approvalId: first.id, decision: "allow_conversation" });
		await waitFor(() => result(client, root, "c2"), 10_000, "c2 result");
		expect(asked(client, "c2")).toBe(false);
		const [grant] = await waitFor(() => (lastGrants(client).length === 1 ? lastGrants(client) : undefined), 5_000, "grants frame");
		expect(grant).toMatchObject({ conversationId: root, tool: "bash", host: "lab", class: "write" });
		expect(grant!.runOnly).toBeUndefined();
		// Ends at the idle limit (15 min after the owner was last active), before the 60-minute limit.
		expect(grant!.expiresAt - grant!.createdAt).toBe(15 * 60_000);
		// Both limits are listed: the 60-min time limit and the 15-min idle limit (the nearer one, so expiresAt).
		expect(grant!.limitAt! - grant!.createdAt).toBe(60 * 60_000);
		expect(grant!.idleMinutes).toBe(15);
		expect(app!.runtime.approvals.grants()).toHaveLength(1);

		// Revoked: gone from the list, and the next call asks again.
		expect(await client.request({ type: "grant_revoke", grantId: grant!.id })).toMatchObject({ ok: true });
		await waitFor(() => (lastGrants(client).length === 0 ? true : undefined), 5_000, "grants cleared");
		expect(await client.request({ type: "grant_revoke", grantId: grant!.id })).toMatchObject({ ok: false });
		faux.faux.setResponses([toolCall("bash", { host: "lab", command: "echo three" }, "c3"), answer("done")]);
		await client.request({ type: "submit", conversationId: root, text: "again", requestId: "r2" });
		const third = await pending(client, "c3");
		await client.request({ type: "approve", approvalId: third.id, decision: "deny" });
	});

	it("are never given for destructive calls", async () => {
		const g = guard();
		const { client, root, faux } = await start(g);
		faux.faux.setResponses([toolCall("bash", { host: "lab", command: "rm a" }, "d1"), toolCall("bash", { host: "lab", command: "rm b" }, "d2"), answer("done")]);
		await client.request({ type: "submit", conversationId: root, text: "go", requestId: "r1" });
		const first = await pending(client, "d1");
		expect(first.grant).toBeUndefined();
		await client.request({ type: "approve", approvalId: first.id, decision: "allow_conversation" });
		const second = await pending(client, "d2"); // asked again: the answer counted as once
		await client.request({ type: "approve", approvalId: second.id, decision: "deny" });
		expect(lastGrants(client)).toHaveLength(0);
		expect(result(client, root, "d1")?.approval?.decision).toBe("allow_once");
	});

	it("one answer covers every call stacked in the same turn (seven parallel calls, one question)", async () => {
		const g = guard();
		const { client, root, faux } = await start(g);
		const calls = Array.from({ length: 7 }, (_, i) => fauxToolCall("bash", { host: "lab", command: `echo p${i}` } as never, { id: `p${i}` }));
		faux.faux.setResponses([fauxAssistantMessage(calls, { stopReason: "toolUse" }), answer("done")]);
		await client.request({ type: "submit", conversationId: root, text: "go", requestId: "r1" });
		const first = await pending(client, "p0");
		await waitFor(() => (app!.runtime.approvals.list().length === 7 ? true : undefined), 10_000, "seven parked");
		await client.request({ type: "approve", approvalId: first.id, decision: "allow_conversation" });
		for (let i = 0; i < 7; i++) await waitFor(() => result(client, root, `p${i}`), 10_000, `p${i}`);
		for (let i = 1; i < 7; i++) expect(result(client, root, `p${i}`)?.approval?.decision).toBe("allow_conversation");
	});

	it("never cascade to a destructive sibling in the same turn", async () => {
		const g = guard();
		const { client, root, faux } = await start(g);
		const calls = [
			fauxToolCall("bash", { host: "lab", command: "echo a" } as never, { id: "k1" }),
			fauxToolCall("bash", { host: "lab", command: "echo b" } as never, { id: "k2" }),
			fauxToolCall("bash", { host: "lab", command: "rm c" } as never, { id: "k3" }),
		];
		faux.faux.setResponses([fauxAssistantMessage(calls, { stopReason: "toolUse" }), answer("done")]);
		await client.request({ type: "submit", conversationId: root, text: "go", requestId: "r1" });
		const k1 = await pending(client, "k1");
		await waitFor(() => (app!.runtime.approvals.list().length === 3 ? true : undefined), 10_000, "three parked");
		const k3 = app!.runtime.approvals.list().find((a) => a.callId === "k3")!;
		await client.request({ type: "approve", approvalId: k1.id, decision: "allow_conversation" });
		await waitFor(() => result(client, root, "k2"), 10_000, "k2");
		await new Promise((r) => setTimeout(r, 300));
		expect(result(client, root, "k3")).toBeUndefined();
		expect(app!.runtime.approvals.get(k3.id)).toBeDefined();
		await client.request({ type: "approve", approvalId: k3.id, decision: "deny" });
	});

	it("approvalIds answer a batch at once: allow_once and deny", async () => {
		const g = guard();
		const { client, root, faux } = await start(g);
		const batch = (prefix: string) => ["1", "2", "3"].map((n) => fauxToolCall("bash", { host: "lab", command: `echo ${prefix}${n}` } as never, { id: `${prefix}${n}` }));
		faux.faux.setResponses([fauxAssistantMessage(batch("o"), { stopReason: "toolUse" }), answer("done")]);
		await client.request({ type: "submit", conversationId: root, text: "go", requestId: "r1" });
		const once = [await pending(client, "o1"), await pending(client, "o2"), await pending(client, "o3")];
		expect(await client.request({ type: "approve", approvalId: once[0]!.id, approvalIds: once.map((a) => a.id), decision: "allow_once" })).toMatchObject({ ok: true });
		for (const id of ["o1", "o2", "o3"]) expect((await waitFor(() => result(client, root, id), 10_000, id)).approval?.decision).toBe("allow_once");
		expect(lastGrants(client)).toHaveLength(0);

		faux.faux.setResponses([fauxAssistantMessage(batch("d"), { stopReason: "toolUse" }), answer("done")]);
		await client.request({ type: "submit", conversationId: root, text: "again", requestId: "r2" });
		const denied = [await pending(client, "d1"), await pending(client, "d2"), await pending(client, "d3")];
		expect(await client.request({ type: "approve", approvalId: denied[0]!.id, approvalIds: denied.map((a) => a.id), decision: "deny" })).toMatchObject({ ok: true });
		for (const id of ["d1", "d2", "d3"]) expect((await waitFor(() => result(client, root, id), 10_000, id)).approval?.decision).toBe("deny");
	});

	it("survive a restart with their original expiry", async () => {
		const g = guard();
		const first = await start(g);
		first.faux.faux.setResponses([toolCall("bash", { host: "lab", command: "echo one" }, "c1"), answer("done")]);
		await first.client.request({ type: "submit", conversationId: first.root, text: "go", requestId: "r1" });
		await first.client.request({ type: "approve", approvalId: (await pending(first.client, "c1")).id, decision: "allow_conversation" });
		const [before] = await waitFor(() => (app!.runtime.approvals.grants().length === 1 ? app!.runtime.approvals.grants() : undefined), 5_000, "grant");
		for (const c of clients.splice(0)) c.close();
		await app!.close();

		const second = await start(g);
		expect(app!.runtime.approvals.grants()).toEqual([before]);
		second.faux.faux.setResponses([toolCall("bash", { host: "lab", command: "echo two" }, "c2"), answer("done")]);
		await second.client.request({ type: "submit", conversationId: second.root, text: "again", requestId: "r2" });
		await waitFor(() => result(second.client, second.root, "c2"), 10_000, "c2");
		expect(asked(second.client, "c2")).toBe(false);
	});
});

describe("grant deadlines", () => {
	const grant: StandingGrant = { id: "g", conversationId: 1, tool: "bash", host: "lab", class: "write", at: 0, expiresAt: 60 * 60_000, callId: "c" };
	const call = { conversationId: 1, tool: "bash", host: "lab", class: "write" as const, run: { entry: 5 } };
	const idle = 15 * 60_000;

	it("end at the time limit or after the owner's inactivity, whichever is first", () => {
		expect(grantDeadline(grant, {}, idle)).toBe(15 * 60_000);
		expect(grantDeadline(grant, { "1": 30 * 60_000 }, idle)).toBe(45 * 60_000);
		expect(grantDeadline(grant, { "1": 55 * 60_000 }, idle)).toBe(60 * 60_000);
		expect(grantCovers(grant, call, 14 * 60_000, grantDeadline(grant, {}, idle))).toBe(true);
		expect(grantCovers(grant, call, 16 * 60_000, grantDeadline(grant, {}, idle))).toBe(false);
		expect(grantCovers(grant, call, 61 * 60_000, grantDeadline(grant, { "1": 60 * 60_000 }, idle))).toBe(false);
	});

	it("cover a sub-agent of the conversation, the same MCP server's reads under a write grant, never writes under a read grant", () => {
		const d = 10 * 60_000;
		expect(grantCovers(grant, { ...call, conversationId: 7, parentConversationId: 1 }, 0, d)).toBe(true);
		expect(grantCovers(grant, { ...call, tool: "read", class: "read" }, 0, d)).toBe(true);
		const mcp: StandingGrant = { ...grant, tool: "mcp__cmdb__update", host: "mcp:cmdb", class: "unknown" };
		const mcpCall = { ...call, tool: "mcp__cmdb__search", host: "mcp:cmdb", class: "read" as const };
		expect(grantCovers(mcp, mcpCall, 0, d)).toBe(true);
		expect(grantCovers(mcp, { ...mcpCall, tool: "mcp__other__search", host: "mcp:other" }, 0, d)).toBe(false);
		expect(grantCovers({ ...mcp, class: "read" }, { ...mcpCall, class: "write" }, 0, d)).toBe(false);
	});

	it("match tool, host, class and conversation; never destructive; run-limited ones only in their run", () => {
		const d = 10 * 60_000;
		expect(grantCovers(grant, { ...call, host: "prod" }, 0, d)).toBe(false);
		expect(grantCovers(grant, { ...call, conversationId: 2 }, 0, d)).toBe(false);
		expect(grantCovers({ ...grant, class: "destructive" }, { ...call, class: "destructive" }, 0, d)).toBe(false);
		expect(grantCovers({ ...grant, run: 5 }, call, 0, d)).toBe(true);
		expect(grantCovers({ ...grant, run: 5 }, { ...call, run: { entry: 6 } }, 0, d)).toBe(false);
	});
});
