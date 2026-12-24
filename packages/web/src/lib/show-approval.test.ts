import { describe, expect, it } from "vitest";
import { createApprovalShower, FRAMES, type ShowApprovalEnv, type ShowApprovalView } from "./show-approval.ts";
import { awaitsOwner, resumeStep } from "./fill-vault.ts";

/** A fake shell: records what was done, and runs the per-frame steps by hand. */
function setup(over: Partial<ShowApprovalView> = {}) {
	const log: string[] = [];
	const view: ShowApprovalView = { approvals: [{ conversationId: "c1" }], currentId: "c1", detached: false, loaded: true, ...over };
	let card: HTMLElement | null = null;
	let step: (() => boolean) | undefined;
	let cancelled = 0;
	const el = { focus: () => log.push("focus") } as unknown as HTMLElement;
	const env: ShowApprovalEnv = {
		read: () => view,
		select: (id) => {
			log.push(`select ${id}`);
			view.currentId = id;
			view.loaded = false;
		},
		latest: () => log.push("latest"),
		reveal: () => log.push("reveal"),
		findCard: (id) => {
			log.push(`find ${id}`);
			return card;
		},
		everyFrame: (s) => {
			step = s;
			return () => cancelled++;
		},
		openList: () => log.push("list"),
		collapse: async () => {
			log.push("collapse");
		},
	};
	return { shower: createApprovalShower(env), view, log, mount: () => (card = el), frame: () => step?.(), cancelled: () => cancelled };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("showApproval", () => {
	it("collapses what hides the chat, reveals the row once, focuses the card once it is mounted", async () => {
		const t = setup();
		t.shower.show("c1");
		await settle();
		expect(t.log).toEqual(["collapse"]);
		expect(t.frame()).toBe(false);
		expect(t.log).toEqual(["collapse", "reveal", "find c1"]);
		t.mount();
		expect(t.frame()).toBe(true);
		expect(t.log.filter((l) => l === "reveal")).toHaveLength(1);
		expect(t.log.at(-1)).toBe("focus");
	});

	it("looks for the card of the conversation it switched to, never the previous one", async () => {
		const t = setup({ currentId: "c2", approvals: [{ conversationId: "c1" }] });
		t.shower.show("c1");
		await settle();
		expect(t.log).toEqual(["collapse", "select c1"]);
		expect(t.frame()).toBe(false); // not loaded yet: nothing revealed, no card searched
		expect(t.log).toEqual(["collapse", "select c1"]);
		t.view.loaded = true;
		t.mount();
		expect(t.frame()).toBe(true);
		expect(t.log).toEqual(["collapse", "select c1", "reveal", "find c1", "focus"]);
	});

	it("comes back from a detached window to the latest items before revealing", async () => {
		const t = setup({ detached: true });
		t.shower.show("c1");
		await settle();
		expect(t.log).toEqual(["collapse", "latest"]);
		expect(t.frame()).toBe(false);
		expect(t.log).toEqual(["collapse", "latest"]); // still detached: wait
		t.view.detached = false;
		t.frame();
		expect(t.log).toContain("reveal");
	});

	it("with a conversation, another chat's approval is ignored (no dialog, no switch, no collapse)", async () => {
		const t = setup({ approvals: [{ conversationId: "other" }] });
		t.shower.show("c1");
		await settle();
		expect(t.log).toEqual([]);
	});

	it("without one: the open chat's card even when other chats also wait; the list when none is here", async () => {
		const a = setup({ approvals: [{ conversationId: "other" }, { conversationId: "c1" }] });
		a.shower.show();
		await settle();
		expect(a.log).toEqual(["collapse"]);
		const b = setup({ approvals: [{ conversationId: "other" }] });
		b.shower.show();
		expect(b.log).toEqual(["list"]);
		const c = setup({ approvals: [] });
		c.shower.show();
		expect(c.log).toEqual([]);
	});

	it("gives up after a bounded number of frames when the card never mounts", async () => {
		const t = setup();
		t.shower.show("c1");
		await settle();
		let done = false;
		for (let i = 0; i < FRAMES && !done; i++) done = t.frame() === true;
		expect(done).toBe(true);
	});

	it("one wait at a time: a repeated call stops the first; cancel stops it on unmount", async () => {
		const t = setup();
		t.shower.show("c1");
		await settle();
		t.shower.show("c1");
		expect(t.cancelled()).toBe(1);
		await settle();
		t.shower.cancel();
		expect(t.cancelled()).toBe(2);
		expect(t.frame()).toBe(true); // a stale step ends itself
	});

	it("a call replaced while the live view is still collapsing never starts", async () => {
		const t = setup();
		t.shower.show("c1");
		t.shower.cancel();
		await settle();
		expect(t.log).toEqual(["collapse"]);
		expect(t.frame()).toBeUndefined();
	});

	it("stops when the owner opens another conversation meanwhile", async () => {
		const t = setup();
		t.shower.show("c1");
		await settle();
		t.view.currentId = "c3";
		expect(t.frame()).toBe(true);
		expect(t.log).toEqual(["collapse"]);
	});
});

describe("awaitsOwner", () => {
	it("is true while a fill or a passkey card waits", () => {
		expect(awaitsOwner({ fill: "approval" })).toBe(true);
		expect(awaitsOwner({ passkey: "approval" })).toBe(true);
		expect(awaitsOwner({ passkey: "locked" })).toBe(false);
		expect(awaitsOwner({})).toBe(false);
	});
});

describe("resumeStep", () => {
	const mine = (extra: object = {}) => ({ conversationId: "c1", ...extra });
	it("comes back to watching only for the same conversation, once nothing waits", () => {
		expect(resumeStep(null, mine())).toBe("idle");
		expect(resumeStep("c1", mine({ fill: "approval" }))).toBe("wait");
		expect(resumeStep("c1", mine())).toBe("watch");
	});
	it("drops after the browser stopped or in another chat (never watches there)", () => {
		expect(resumeStep("c1", undefined)).toBe("drop");
		expect(resumeStep("c1", { conversationId: "c2" })).toBe("drop");
	});
});
