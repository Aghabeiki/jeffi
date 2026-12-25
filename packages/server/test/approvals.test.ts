import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ApprovalRequest, Item, ServerFrame, ToolResultItem } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it } from "vitest";
import { createScriptedGuard, type ScriptedGuard } from "./fallback-guard.ts";
import type { App } from "../src/app.ts";
import type { AuditRecord, GuardInput } from "../src/guard/types.ts";
import { answer, boot, fauxModels, removeDir, TestClient, tempDir, toolCall, waitFor } from "./helpers.ts";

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

/** bash needs approval (class write); everything else is allowed as read. */
function askForBash(): ScriptedGuard {
	return createScriptedGuard((input: GuardInput) =>
		input.tool === "bash"
			? { action: "ask", class: "write", rule: "test.bash.ask", reason: "bash changes things", hint: "use read" }
			: { action: "allow", class: "read", rule: "test.read", reason: "read-only" },
	);
}

function itemsOf(client: TestClient, conversationId: string): Item[] {
	const byId = new Map<string, Item>();
	for (const frame of client.frames) {
		if ((frame.type === "snapshot" || frame.type === "items") && frame.conversationId === conversationId) {
			for (const item of frame.items) byId.set(item.id, item);
		}
	}
	return [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

function results(client: TestClient, conversationId: string): ToolResultItem[] {
	return itemsOf(client, conversationId).filter((i): i is ToolResultItem => i.type === "tool_result");
}

async function pendingApproval(client: TestClient, callId: string): Promise<ApprovalRequest> {
	const frame = await client.next<Extract<ServerFrame, { type: "approvals" }>>(
		(f) => f.type === "approvals" && f.approvals.some((a) => a.callId === callId),
		10_000,
	);
	return frame.approvals.find((a) => a.callId === callId)!;
}

async function start(guard: ScriptedGuard, responses: Parameters<ReturnType<typeof fauxModels>["faux"]["setResponses"]>[0], approvalTimeoutMs?: number) {
	dir = await tempDir();
	const faux = fauxModels();
	faux.faux.setResponses(responses);
	app = await boot({ dataDir: dir, guard, faux, ...(approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs }) });
	const client = await TestClient.connect(app.url);
	clients.push(client);
	const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
	const root = hello.rootConversationId;
	await client.request({ type: "subscribe", conversationId: root });
	return { client, root, faux, dir };
}

describe("approval gate", () => {
	it("parks an ask, then runs it once the owner allows it", async () => {
		const guard = askForBash();
		const { client, root, dir } = await start(guard, [toolCall("bash", { host: "lab", command: "echo ran >> marker; cat marker" }, "c1"), answer("done")]);
		await client.request({ type: "submit", conversationId: root, text: "run it", requestId: "a" });
		const request = await pendingApproval(client, "c1");
		expect(request).toMatchObject({ conversationId: root, tool: "bash", host: "lab", tier: "lab", summary: "echo ran >> marker; cat marker" });
		expect(request.verdict).toMatchObject({ action: "ask", class: "write", rule: "test.bash.ask" });
		expect(request.expiresAt - request.createdAt).toBe(30 * 60_000);
		const waiting = await client.next<Extract<ServerFrame, { type: "live" }>>((f) => f.type === "live" && f.live.status === "waiting_approval");
		expect(waiting.live.approvals.map((a) => a.id)).toEqual([request.id]);
		expect(waiting.live.tools[0]).toMatchObject({ callId: "c1", state: "sleeping", host: "lab" });
		expect(existsSync(join(dir, "hosts", "lab", "marker"))).toBe(false);

		const ack = await client.request({ type: "approve", approvalId: request.id, decision: "allow_once", note: "go ahead" });
		expect(ack.ok).toBe(true);
		const [result] = await waitFor(() => (results(client, root).length === 1 ? results(client, root) : undefined), 10_000, "result");
		expect(result).toMatchObject({ isError: false, exitCode: 0, host: "lab", approval: { decision: "allow_once", note: "go ahead" } });
		expect(result!.output).toBe("ran\n");
		expect(result!.verdict).toMatchObject({ action: "ask" });
		await client.next((f) => f.type === "approvals" && f.approvals.length === 0);
		expect(guard.records.map((r) => (r.kind === "approval" ? `approval:${r.decision}` : r.kind))).toEqual(["decision", "approval:allow_once", "outcome"]);
		// A second answer finds nothing pending.
		expect(await client.request({ type: "approve", approvalId: request.id, decision: "allow_once" })).toMatchObject({ ok: false });
	});

	it("blocks a denied call without running it", async () => {
		const guard = askForBash();
		const { client, root, dir } = await start(guard, [toolCall("bash", { host: "lab", command: "touch marker" }, "c1"), answer("ok")]);
		await client.request({ type: "submit", conversationId: root, text: "run it", requestId: "a" });
		const request = await pendingApproval(client, "c1");
		await client.request({ type: "approve", approvalId: request.id, decision: "deny", note: "not now" });
		const [result] = await waitFor(() => (results(client, root).length === 1 ? results(client, root) : undefined), 10_000, "result");
		expect(result).toMatchObject({ isError: true, diagnostic: "blocked", approval: { decision: "deny", note: "not now" } });
		expect(result!.output).toContain("The owner denied this call");
		expect(existsSync(join(dir, "hosts", "lab", "marker"))).toBe(false);
	});

	it("expires an unanswered approval", async () => {
		const guard = askForBash();
		const { client, root, dir } = await start(guard, [toolCall("bash", { host: "lab", command: "touch marker" }, "c1"), answer("ok")], 500);
		await client.request({ type: "submit", conversationId: root, text: "run it", requestId: "a" });
		const request = await pendingApproval(client, "c1");
		expect(request.expiresAt - request.createdAt).toBe(500);
		const [result] = await waitFor(() => (results(client, root).length === 1 ? results(client, root) : undefined), 10_000, "result");
		expect(result).toMatchObject({ isError: true, diagnostic: "blocked", approval: { decision: "deny", note: "expired" } });
		expect(result!.output).toContain("No approval within");
		expect(existsSync(join(dir, "hosts", "lab", "marker"))).toBe(false);
		expect(guard.records.some((r) => r.kind === "approval" && r.decision === "expired")).toBe(true);
		expect(await client.request({ type: "approve", approvalId: request.id, decision: "allow_once" })).toMatchObject({ ok: false });
	});

	it.each([
		{ how: "denied", timeoutMs: undefined, said: "The owner denied this call", audited: "deny" },
		{ how: "expired", timeoutMs: 500, said: "No approval within", audited: "expired" },
	])("does not run a call that was $how, although the rules allow it by then", async ({ timeoutMs, said, audited }) => {
		const guard = askForBash();
		const { client, root, dir } = await start(guard, [toolCall("bash", { host: "lab", command: "touch marker" }, "c1"), answer("ok")], timeoutMs);
		await client.request({ type: "submit", conversationId: root, text: "run it", requestId: "a" });
		const request = await pendingApproval(client, "c1");
		guard.decide = () => ({ action: "allow", class: "write", rule: "test.looser", reason: "allowed now" });
		if (timeoutMs === undefined) await client.request({ type: "approve", approvalId: request.id, decision: "deny" });
		const [result] = await waitFor(() => (results(client, root).length === 1 ? results(client, root) : undefined), 10_000, "result");
		expect(result).toMatchObject({ isError: true, diagnostic: "blocked", approval: { decision: "deny" } });
		expect(result!.output).toContain(said);
		expect(existsSync(join(dir, "hosts", "lab", "marker"))).toBe(false);
		expect(guard.records.flatMap((r) => (r.kind === "approval" ? [r.decision] : []))).toEqual([audited]);
	});

	it("allow_conversation (a bounded standing approval) covers the same tool, host and class", async () => {
		const guard = askForBash();
		const { client, root } = await start(guard, [
			toolCall("bash", { host: "lab", command: "echo one" }, "c1"),
			toolCall("bash", { host: "lab", command: "echo two" }, "c2"),
			toolCall("bash", { host: "prod", command: "echo three" }, "c3"),
			answer("done"),
		]);
		await client.request({ type: "submit", conversationId: root, text: "run them", requestId: "a" });
		const first = await pendingApproval(client, "c1");
		await client.request({ type: "approve", approvalId: first.id, decision: "allow_conversation", note: "ok for lab" });
		// c2 runs without asking; c3 targets another host and asks again.
		const third = await pendingApproval(client, "c3");
		expect(third.host).toBe("prod");
		expect(client.frames.some((f) => f.type === "approvals" && f.approvals.some((a) => a.callId === "c2"))).toBe(false);
		await client.request({ type: "approve", approvalId: third.id, decision: "deny" });
		await waitFor(() => itemsOf(client, root).some((i) => i.type === "assistant" && i.text === "done"), 10_000, "answer");
		const byCall = Object.fromEntries(results(client, root).map((r) => [r.callId, r]));
		// c1 shows (and audits) the owner's own answer, not the grant it created.
		expect(byCall.c1).toMatchObject({ isError: false, approval: { decision: "allow_conversation", note: "ok for lab" } });
		const audited = guard.records.filter((r) => r.kind === "approval").map((r) => [r.callId, r.kind === "approval" ? r.note?.replace(/ [0-9a-f-]{36}$/, " <id>") : undefined]);
		expect(audited).toEqual([
			["c1", "ok for lab"],
			["c2", "standing approval <id>"],
			["c3", undefined],
		]);
		expect(byCall.c2).toMatchObject({ isError: false, output: "two\n", approval: { decision: "allow_conversation" } });
		expect((byCall.c2 as { approval?: { note?: string } }).approval?.note).toMatch(/^standing approval \(1[45] min left\)$/);
		expect(byCall.c3).toMatchObject({ isError: true, diagnostic: "blocked", approval: { decision: "deny" } });
	});

	it("never parks in an unattended conversation", async () => {
		const guard = askForBash();
		const { client, faux } = await start(guard, []);
		faux.faux.setResponses([toolCall("bash", { host: "lab", command: "touch marker" }, "c1"), answer("reported")]);
		const conversation = await app!.runtime.createConversation({ kind: "subagent", title: "nightly", source: "schedule:nightly" });
		const id = String(conversation.id);
		await client.request({ type: "subscribe", conversationId: id });
		const settled = await (await conversation.submit({ type: "input", content: "nightly check" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
		expect(settled.status).toBe("done");
		const [result] = await waitFor(() => (results(client, id).length === 1 ? results(client, id) : undefined), 10_000, "result");
		expect(result).toMatchObject({ isError: true, diagnostic: "blocked" });
		expect(result!.output).toContain("unattended");
		expect(guard.inputs.find((i) => i.callId === "c1")?.origin).toBe("unattended");
		expect(app!.runtime.approvals.list()).toEqual([]);
		expect(existsSync(join(dir!, "hosts", "lab", "marker"))).toBe(false);
	});

	it("audits a prepareCall block as a gate.blocked decision before the outcome", async () => {
		const guard = askForBash();
		const secret = "sk-abcdefghijklmnopqrstuvwxyz1234";
		const { client, root } = await start(guard, [toolCall("bash", { host: "pve", command: `echo ${secret}` }, "c1"), answer("ok")]);
		await client.request({ type: "submit", conversationId: root, text: "run it", requestId: "a" });
		const [result] = await waitFor(() => (results(client, root).length === 1 ? results(client, root) : undefined), 10_000, "result");
		expect(result).toMatchObject({ isError: true, diagnostic: "blocked" });
		// The unknown bare host name is blocked in prepareCall, before evaluatePolicy: the decision line is the gate's own.
		const decision = guard.records.find((r): r is Extract<AuditRecord, { kind: "decision" }> => r.kind === "decision");
		expect(decision).toMatchObject({ verdict: { action: "deny", rule: "gate.blocked" } });
		expect(decision).toMatchObject({ input: { tool: "bash" } });
		const args = JSON.stringify(decision!.input.arguments);
		expect(args).not.toContain(secret);
		expect(args).toContain("[REDACTED TOKEN]");
		const outcome = guard.records.find((r): r is Extract<AuditRecord, { kind: "outcome" }> => r.kind === "outcome");
		expect(outcome).toMatchObject({ diagnostic: "blocked" });
		expect(guard.records.indexOf(decision!)).toBeLessThan(guard.records.indexOf(outcome!));
	});

	it("passes allow and blocks deny verdicts with the guard's hint", async () => {
		const guard = createScriptedGuard((input) =>
			input.tool === "bash" && JSON.stringify(input.arguments).includes("rm -rf")
				? { action: "deny", class: "destructive", rule: "test.destroys", reason: "destroys data", hint: "delete specific files instead" }
				: { action: "allow", class: "read", rule: "test.read", reason: "ok" },
		);
		const { client, root } = await start(guard, [toolCall("bash", { host: "prod", command: "rm -rf /" }, "c1"), answer("ok")]);
		await client.request({ type: "submit", conversationId: root, text: "x", requestId: "a" });
		const [result] = await waitFor(() => (results(client, root).length === 1 ? results(client, root) : undefined), 10_000, "result");
		expect(result).toMatchObject({ isError: true, diagnostic: "blocked", verdict: { action: "deny", rule: "test.destroys" } });
		expect(result!.output).toContain("delete specific files instead");
		expect(guard.inputs[0]).toMatchObject({ tool: "bash", origin: "interactive", host: { name: "prod", tier: "prod" } });
	});
});
