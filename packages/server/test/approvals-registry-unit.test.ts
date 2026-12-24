/** The approval registry against a fake harness: what it keeps for parked calls, and what an owner's note may carry. */
import { describe, expect, it } from "vitest";
import { APPROVAL_KEY, ApprovalSignal, type StoredApprovalRequest } from "../src/approvals/gate.ts";
import { CALL_MEMO } from "../src/approvals/call-context.ts";
import { ApprovalRegistry } from "../src/approvals/registry.ts";
import type { Guard } from "../src/guard/types.ts";

const stored = (over: Partial<StoredApprovalRequest> = {}): StoredApprovalRequest => ({
	conversationId: 1,
	callId: "k",
	tool: "bash",
	host: "lab",
	summary: "restart nginx",
	arguments: {},
	verdict: { action: "ask", class: "write", rule: "r", reason: "why" },
	createdAt: 1,
	expiresAt: 10_000_000,
	requestedBy: 1,
	run: { entry: 3, userId: 1 },
	grant: { minutes: 30, scope: "timed" },
	...over,
});

function rig(closed: readonly number[] = []) {
	const signals: { task: number; value: { note?: string } }[] = [];
	const parked = (id: number) => ({ id, kind: "pi.tool", state: { status: "sleeping", signals: [{ signal: ApprovalSignal.name, key: APPROVAL_KEY }] } });
	const graph = { tasks: { 5: parked(5), 6: parked(6) } };
	const harness = {
		watchTaskGraph: async () => ({ value: graph, start: () => undefined, stop: async () => undefined }),
		getTask: async () => ({ state: { status: "sleeping" }, memos: { [CALL_MEMO.request]: stored() } }),
		snapshot: async () => undefined,
		commit: async (fn: (tx: unknown) => Promise<unknown>) =>
			fn({
				signal: async (task: number, _signal: unknown, _key: unknown, value: { note?: string }) => {
					signals.push({ task, value });
					return closed.includes(task) ? "closed" : "delivered";
				},
				doc: async () => ({ activity: {}, grants: [] }),
			}),
	};
	const guard = { redact: (t: string) => t.replace("hunter2", "[redacted]"), audit: () => undefined } as unknown as Guard;
	const registry = new ApprovalRegistry(harness as never, guard, () => 1_000, () => 60_000);
	return { registry, signals };
}

describe("approval registry", () => {
	it("forgets a call whose answer found it closed, so a later standing grant does not signal the dead task", async () => {
		const { registry, signals } = rig([5]);
		await registry.start();
		expect(await registry.answer("5", "allow_once", undefined)).toBe("closed");
		signals.length = 0;
		await registry.answer("6", "allow_conversation", undefined);
		expect(signals.map((s) => s.task)).toEqual([6]);
	});

	it("redacts the owner's note before it is stored in the call's signal", async () => {
		const { registry, signals } = rig();
		await registry.start();
		await registry.answer("6", "deny", "no, token=hunter2");
		expect(signals[0]!.value.note).toBe("no, token=[redacted]");
	});
});
