import { describe, expect, it } from "vitest";
import { SLASH_COMMANDS } from "../lib/slash.ts";
import { CHECKLIST_COPY } from "./content.ts";
import {
	type ChecklistInput,
	boxShown,
	deriveChecklist,
	markTourSeen,
	placeCard,
	resolveTarget,
	setSetupHidden,
	setupHidden,
	shouldAutoStartTour,
	TOUR_KEY,
	TOUR_STEPS,
} from "./tour-lib.ts";

function memStorage(init: Record<string, string> = {}) {
	const m = new Map(Object.entries(init));
	return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
}

describe("tour steps", () => {
	it("covers the topics in order, each with a title, a short body and a target", () => {
		expect(TOUR_STEPS.map((s) => s.id)).toEqual(["chat", "hosts", "approvals", "vault", "settings", "policy", "account", "chat-menu"]);
		for (const s of TOUR_STEPS) {
			expect(s.title.trim()).not.toBe("");
			expect(s.targets.length).toBeGreaterThan(0);
			// One or two sentences: plain and short.
			const sentences = s.body.split(/[.!?](?:\s|$)/).filter((x) => x.trim() !== "");
			expect(sentences.length, s.id).toBeLessThanOrEqual(2);
			expect(s.body.length, s.id).toBeLessThan(330);
		}
		expect(new Set(TOUR_STEPS.map((s) => s.id)).size).toBe(TOUR_STEPS.length);
	});

	it("says what a host is, where runtime hosts live and what each tier allows", () => {
		const hosts = TOUR_STEPS.find((s) => s.id === "hosts")!;
		const text = [hosts.body, ...(hosts.details ?? [])].join(" ");
		expect(hosts.body).toContain("A host is a machine the agent can SSH into and run commands on");
		expect(text).toContain("Settings → Hosts");
		expect(text).toContain("not in a config file");
		for (const tier of ["prod", "staging", "lab"]) expect(text).toContain(tier);
		expect(text).toMatch(/starts empty/);
	});

	it("opens the sidebar for steps that point into it, not for the chat or approval steps", () => {
		const side = TOUR_STEPS.filter((s) => s.sidebar).map((s) => s.id);
		expect(side).toEqual(["hosts", "vault", "settings", "policy", "account", "chat-menu"]);
	});

	it("can be replayed with /tour", () => {
		expect(SLASH_COMMANDS.some((c) => c.name === "tour")).toBe(true);
	});
});

describe("missing targets", () => {
	const dom: Record<string, { id: string; visible: boolean }> = {
		"[data-tour=notifications]": { id: "push", visible: true },
		"[data-tour=hidden]": { id: "hidden", visible: false },
	};
	const query = (sel: string) => dom[sel] ?? null;
	const shown = (el: { visible: boolean }) => el.visible;

	it("returns null when nothing matches, so the card is shown centred", () => {
		expect(resolveTarget({ targets: [".approval-active"] }, query, shown)).toBeNull();
		expect(placeCard(null, { width: 390, height: 844 }, { width: 380, height: 200 })).toEqual({ top: 322, left: 12, width: 366, placement: "center" });
	});

	it("skips elements that exist but are not shown, and falls through to the next selector", () => {
		expect(resolveTarget({ targets: ["[data-tour=hidden]"] }, query, shown)).toBeNull();
		expect(resolveTarget({ targets: ["[data-tour=hidden-first]", "[data-tour=hidden]", "[data-tour=notifications]"] }, query, shown)?.id).toBe("push");
	});

	it("treats zero-size and off-screen boxes (a closed drawer) as absent", () => {
		const vp = { width: 390, height: 844 };
		expect(boxShown({ top: 10, left: 10, width: 0, height: 20 }, vp)).toBe(false);
		expect(boxShown({ top: 10, left: -340, width: 300, height: 20 }, vp)).toBe(false);
				expect(boxShown({ top: 900, left: 10, width: 300, height: 20 }, vp)).toBe(true); // below: scrolled into view
		expect(boxShown({ top: 10, left: 10, width: 300, height: 20 }, vp)).toBe(true);
	});
});

describe("card placement", () => {
	const card = { width: 380, height: 220 };
	it("phone: full width, docked away from the target, never overflowing", () => {
		const vp = { width: 390, height: 844 };
		const top = placeCard({ top: 100, left: 0, width: 330, height: 120 }, vp, card);
		expect(top).toMatchObject({ placement: "dock-bottom", left: 12, width: 366 });
		expect(top.top + card.height).toBeLessThanOrEqual(vp.height - 12);
				expect(placeCard({ top: 780, left: 0, width: 390, height: 50 }, vp, card).placement).toBe("dock-top");
		// Too tall to dodge: keep its heading (top) visible.
		expect(placeCard({ top: 60, left: 0, width: 330, height: 700 }, vp, card).placement).toBe("dock-bottom");
		expect(placeCard({ top: 500, left: 0, width: 330, height: 340 }, vp, { width: 380, height: 520 }).placement).toBe("dock-top");
	});

	it("desktop: to the right of a sidebar item, above the composer", () => {
		const vp = { width: 1440, height: 900 };
		expect(placeCard({ top: 700, left: 8, width: 276, height: 36 }, vp, card)).toMatchObject({ placement: "right", left: 298 });
		const above = placeCard({ top: 800, left: 300, width: 900, height: 60 }, vp, card);
		expect(above.placement).toBe("above");
		expect(above.left + above.width).toBeLessThanOrEqual(vp.width - 12);
	});
});

describe("first-run flag", () => {
	it("starts once per browser: on a fresh storage, not after it was shown", () => {
		const s = memStorage();
		expect(shouldAutoStartTour(s)).toBe(true);
		markTourSeen(s);
		expect(s.m.get(TOUR_KEY)).toBe("done");
		expect(shouldAutoStartTour(s)).toBe(false);
	});

	it("never auto-starts without storage, or when storage throws", () => {
		expect(shouldAutoStartTour(null)).toBe(false);
		const broken = {
			getItem: () => {
				throw new Error("SecurityError");
			},
			setItem: () => {
				throw new Error("SecurityError");
			},
		};
		expect(shouldAutoStartTour(broken)).toBe(false);
		expect(() => markTourSeen(broken)).not.toThrow();
	});

	it("remembers that the checklist was hidden, and can show it again", () => {
		const s = memStorage();
		expect(setupHidden(s)).toBe(false);
		setSetupHidden(s, true);
		expect(setupHidden(s)).toBe(true);
		setSetupHidden(s, false);
		expect(setupHidden(s)).toBe(false);
	});
});

describe("Get started checklist", () => {
	const fresh: ChecklistInput = { agentKnown: true, modelReady: false, mcp: [], vault: "absent", hosts: 0, push: "off" };
	const byId = (input: ChecklistInput) => Object.fromEntries(deriveChecklist(input).items.map((i) => [i.id, i]));

	it("a fresh install: nothing done, every item has a button to the right screen", () => {
		const list = deriveChecklist(fresh);
		expect(list).toMatchObject({ done: 0, total: 5, allDone: false });
		expect(list.items.map((i) => [i.id, i.action?.target])).toEqual([
			["model", "models"],
			["mcp", "mcp"],
			["vault", "vault-setup"],
			["hosts", "hosts"],
			["notifications", "notifications"],
		]);
		expect(list.items[0]!.text).toBe(CHECKLIST_COPY.model.todo);
	});

	it("follows live state: model, connected MCP server, hosts, push", () => {
		const items = byId({ ...fresh, modelReady: true, mcp: [{ status: "failed" }, { status: "connected" }], hosts: 2, push: "on" });
		expect(items.model!.done).toBe(true);
		expect(items.mcp!.done).toBe(true);
		expect(items.hosts!.done).toBe(true);
		expect(items.notifications!.done).toBe(true);
		expect(items.model!.action).toBeUndefined();
		expect(byId({ ...fresh, mcp: [{ status: "connecting" }, { status: "disabled" }] }).mcp!.done).toBe(false);
	});

	it("vault: off → set up; locked → set up but offers Unlock; unlocked → done", () => {
		expect(byId(fresh).vault).toMatchObject({ done: false, action: { target: "vault-setup" } });
		expect(byId({ ...fresh, vault: "locked" }).vault).toMatchObject({ done: true, action: { target: "vault-unlock", label: "Unlock" } });
		expect(byId({ ...fresh, vault: "unlocked" }).vault).toMatchObject({ done: true });
		expect(byId({ ...fresh, vault: "unlocked" }).vault!.action).toBeUndefined();
	});

	it("push that cannot work in this browser does not block 'all done'", () => {
		for (const push of ["unsupported", "denied", "needs_install"] as const) {
			const n = byId({ ...fresh, push }).notifications!;
			expect(n).toMatchObject({ done: true, unavailable: true });
			expect(n.action).toBeUndefined();
		}
	});

	it("all done hides the panel; nothing is 'all done' before the agent said hello", () => {
		const done: ChecklistInput = { agentKnown: true, modelReady: true, mcp: [{ status: "connected" }], vault: "unlocked", hosts: 1, push: "on" };
		expect(deriveChecklist(done).allDone).toBe(true);
		expect(deriveChecklist({ ...done, agentKnown: false }).allDone).toBe(false);
		expect(deriveChecklist({ ...done, hosts: 0 }).allDone).toBe(false);
	});
});
