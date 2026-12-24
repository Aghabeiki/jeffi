import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalNotFound, ApprovalRegistry } from "../src/approvals/registry.ts";
import type { LivePromptSpec } from "../src/approvals/live.ts";
import type { AuditRecord, Guard } from "../src/guard/types.ts";

const spec = (over: Partial<LivePromptSpec> = {}): LivePromptSpec => ({
	conversationId: "7",
	tool: "browser.passkey",
	summary: "A page asked to sign in with a passkey on https://app.example.com. token=hunter2",
	arguments: { origin: "https://app.example.com" },
	verdict: { action: "ask", class: "write", rule: "browser.passkey", reason: "Needs the owner." },
	vault: { action: "passkey", text: "Use it.", items: ["Work", "Personal"], choices: [{ id: "a", label: "Work" }, { id: "b", label: "Personal" }], perUse: true },
	browser: { action: "passkey", origin: "https://app.example.com" },
	...over,
});

function rig(ttlMs = 60_000) {
	const audit: AuditRecord[] = [];
	const guard = { redact: (t: string) => t.replace("hunter2", "[redacted]"), audit: (r: AuditRecord) => audit.push(r) } as unknown as Guard;
	let now = 1_000;
	const registry = new ApprovalRegistry({} as never, guard, () => now, () => ttlMs);
	const changes: number[] = [];
	registry.onChange(() => changes.push(registry.list().length));
	return { registry, audit, changes, advance: (ms: number) => (now += ms) };
}

afterEach(() => vi.useRealTimers());

describe("live approvals (a page's passkey request)", () => {
	it("appears in the registry like any approval, redacted, with an id no task can have, and is answered through approve", async () => {
		const { registry, audit, changes } = rig();
		const pending = registry.live.ask(spec());
		const [request] = registry.list("7");
		expect(request).toMatchObject({ id: "live:1", callId: "live:1", conversationId: "7", tool: "browser.passkey", expiresAt: 61_000, vault: { action: "passkey", perUse: true }, browser: { action: "passkey" } });
		expect(request!.summary).toContain("[redacted]");
		expect(registry.list("8")).toEqual([]);
		expect(registry.get("live:1")).toBe(request);
		expect(await registry.answer("live:1", "allow_once", undefined, undefined, "b", { userId: 1, role: "admin" })).toBe("delivered");
		await expect(pending).resolves.toEqual({ kind: "approved", choice: "b" });
		expect(registry.list()).toEqual([]);
		expect(changes).toEqual([1, 0]);
		expect(audit).toEqual([expect.objectContaining({ kind: "approval", callId: "live:1", conversationId: "7", decision: "allow_once" })]);
		// Answered once: a second answer finds nothing.
		await expect(registry.answer("live:1", "deny", undefined)).rejects.toBeInstanceOf(ApprovalNotFound);
	});

	it("redacts the vault and browser display strings too (ids stay exact)", () => {
		const { registry } = rig();
		void registry.live.ask(
			spec({
				vault: { action: "passkey", text: "Use hunter2 item", items: ["Work hunter2"], choices: [{ id: "id-hunter2", label: "Work hunter2" }], perUse: true },
				browser: { action: "passkey", origin: "https://app.example.com/?t=hunter2" },
			}),
		);
		const request = registry.get("live:1")!;
		expect(JSON.stringify(request.vault)).not.toContain("Use hunter2");
		expect(request.vault).toMatchObject({ text: "Use [redacted] item", items: ["Work [redacted]"], choices: [{ id: "id-hunter2", label: "Work [redacted]" }] });
		expect(request.browser).toMatchObject({ origin: "https://app.example.com/?t=[redacted]" });
	});

	it("deny carries the owner's note; 'don't ask again' counts as once (never a standing grant)", async () => {
		const { registry, audit } = rig();
		const denied = registry.live.ask(spec());
		await registry.answer("live:1", "deny", "not now");
		await expect(denied).resolves.toEqual({ kind: "denied", note: "not now" });
		expect(audit.at(-1)).toMatchObject({ decision: "deny", note: "not now" });
		const once = registry.live.ask(spec({ vault: { action: "passkey", text: "x", items: ["Work"], perUse: true } }));
		await registry.answer("live:2", "allow_conversation", undefined);
		await expect(once).resolves.toEqual({ kind: "approved" });
		expect(registry.grants()).toEqual([]);
	});

	it("a pick that is not one of the card's choices is not accepted and leaves the card open", async () => {
		const { registry } = rig();
		const pending = registry.live.ask(spec());
		expect(await registry.answer("live:1", "allow_once", undefined, undefined, "zzz")).toBe("closed");
		expect(await registry.answer("live:1", "allow_once", undefined, undefined, undefined)).toBe("closed");
		expect(registry.list()).toHaveLength(1);
		await registry.answer("live:1", "allow_once", undefined, undefined, "a");
		await expect(pending).resolves.toEqual({ kind: "approved", choice: "a" });
	});

	it("expires with the approval timeout, audits it, and leaves no timer", async () => {
		vi.useFakeTimers();
		const { registry, audit } = rig(5_000);
		const pending = registry.live.ask(spec());
		vi.advanceTimersByTime(5_000);
		await expect(pending).resolves.toEqual({ kind: "expired" });
		expect(registry.list()).toEqual([]);
		expect(audit).toEqual([expect.objectContaining({ decision: "expired", callId: "live:1" })]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("is withdrawn when the page gives up: no answer is possible afterwards, nothing is audited, the timer is cleared", async () => {
		vi.useFakeTimers();
		const { registry, audit } = rig();
		const controller = new AbortController();
		const pending = registry.live.ask(spec(), controller.signal);
		controller.abort();
		await expect(pending).resolves.toEqual({ kind: "withdrawn" });
		expect(registry.list()).toEqual([]);
		expect(audit).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
		await expect(registry.live.ask(spec(), controller.signal)).resolves.toEqual({ kind: "withdrawn" });
		expect(registry.list()).toEqual([]);
	});

	it("only the person it was asked of (or an admin, to deny) may answer; with nobody named, admins only", async () => {
		const { registry } = rig();
		void registry.live.ask(spec());
		await expect(registry.answer("live:1", "allow_once", undefined, undefined, "a", { userId: 2, role: "member" })).rejects.toBeInstanceOf(ApprovalNotFound);
		void registry.live.ask(spec({ requestedBy: 2 }));
		await expect(registry.answer("live:2", "allow_once", undefined, undefined, "a", { userId: 3, role: "member" })).rejects.toBeInstanceOf(ApprovalNotFound);
		expect(await registry.answer("live:2", "allow_once", undefined, undefined, "a", { userId: 2, role: "member" })).toBe("delivered");
		expect(await registry.answer("live:1", "allow_once", undefined, undefined, "a", { userId: 1, role: "admin" })).toBe("delivered");
	});

	it("closing the registry withdraws what is still waiting", async () => {
		const { registry } = rig();
		const pending = registry.live.ask(spec());
		registry.live.close();
		await expect(pending).resolves.toEqual({ kind: "withdrawn" });
	});
});
