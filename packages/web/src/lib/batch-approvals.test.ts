import type { ApprovalRequest, AssistantItem, Live } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { buildRows, type ToolRow } from "./transcript.ts";

const approval = (n: number, over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
	id: `a${n}`, conversationId: "c1", callId: `call${n}`, tool: "bash", host: "web-1", summary: `cat /etc/f${n}`, arguments: {},
	verdict: { action: "ask", class: "read", rule: "r", reason: "r" }, createdAt: 0, expiresAt: 1e12, grant: { minutes: 60, scope: "timed" }, ...over,
});
const assistant = (calls: string[]): AssistantItem => ({ type: "assistant", id: "m1", at: 0, text: "", toolCalls: calls.map((callId) => ({ callId, name: "bash", arguments: {} })) } as unknown as AssistantItem);
const live = { status: "running", tools: [], queue: [], approvals: [] } as unknown as Live;
const tools = (rows: ReturnType<typeof buildRows>) => rows.filter((r): r is ToolRow => r.kind === "tool");

describe("batched approval rows", () => {
	it("7 parked reads on one host collapse to one lead card and 6 notes", () => {
		const ap = [1, 2, 3, 4, 5, 6, 7].map((n) => approval(n));
		const rows = tools(buildRows([assistant(ap.map((a) => a.callId))], live, ap, []));
		expect(rows[0]!.batch?.map((a) => a.id)).toEqual(ap.map((a) => a.id));
		expect(rows.slice(1).every((r) => r.batchedUnder === "a1" && r.batch === undefined)).toBe(true);
	});

	it("calls on different hosts are not grouped, and a single call stays a plain prompt", () => {
		const ap = [approval(1), approval(2, { host: "db-1" })];
		const rows = tools(buildRows([assistant(ap.map((a) => a.callId))], live, ap, []));
		expect(rows.every((r) => r.batch === undefined && r.batchedUnder === undefined)).toBe(true);
	});

	it("destructive, first-contact and per-use vault calls stay separate cards", () => {
		const ap = [
			approval(1),
			approval(2),
			approval(3, { verdict: { action: "ask", class: "destructive", rule: "r", reason: "r" }, grant: undefined }),
			approval(4, { firstContact: {} as ApprovalRequest["firstContact"] }),
			approval(5, { vault: { perUse: true } as ApprovalRequest["vault"] }),
		];
		const rows = tools(buildRows([assistant(ap.map((a) => a.callId))], live, ap, []));
		expect(rows[0]!.batch).toHaveLength(2);
		expect(rows[1]!.batchedUnder).toBe("a1");
		expect(rows.slice(2).every((r) => r.batch === undefined && r.batchedUnder === undefined)).toBe(true);
	});

	it("approvals whose call is not on screen group into one standalone card", () => {
		const ap = [approval(1), approval(2), approval(3)];
		const rows = buildRows([], live, ap, []).filter((r) => r.kind === "approval");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ kind: "approval" });
		expect((rows[0] as { batch?: unknown[] }).batch).toHaveLength(3);
	});
});
