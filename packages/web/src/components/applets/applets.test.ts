import type { AppletSummary, ApprovalRequest, MemberApplet } from "@jeffi/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControllerContext } from "../../hooks.ts";
import { Controller } from "../../state/controller.ts";
import { type ConvState, emptyLive } from "../../state/conv-state.ts";
import { approvalsOffScreen } from "../../state/store.ts";
import { AdminList } from "./AdminList.tsx";
import { appletsView, failingCount, fieldsToSave, hasFilledIn, lastRunText, memberTime, nextPrefill, pageKey, pendingEdits, triggerChips, valueText, whenText, withPrefill } from "./applets-lib.ts";
import { MemberList, MemberView } from "./MemberViews.tsx";

const fields = [
	{ type: "text" as const, key: "station", name: "Station" },
	{ type: "weekdays" as const, key: "gym", name: "Gym days" },
];
const member: MemberApplet = { id: 5, name: "Morning brief", description: "For the family.", sensors: [{ name: "Brief", value: "Good morning.", at: 10 }], personalFields: fields, fields: { station: "Harbour Street" }, result: { value: "Take your bag.", at: 20 } };
const summary = (extra: Partial<AppletSummary>) => ({ on: true, triggers: [], hasFollowUps: false, ...extra }) as AppletSummary;
const run = (ok: boolean | undefined) => ({ startedAt: 0, ...(ok === undefined ? {} : { ok, finishedAt: 1 }) });

describe("applet texts", () => {
	it("counts as failing only what is on and whose last run failed", () => {
		const list = [summary({ lastRun: run(false) }), summary({ on: false, lastRun: run(false) }), summary({ lastRun: run(undefined) }), summary({ lastRun: run(true) }), summary({})];
		expect(failingCount(list)).toBe(1);
	});

	it("names the triggers, two chips at most", () => {
		const texts = (extra: Partial<AppletSummary>) => triggerChips(summary(extra)).map((c) => c.text);
		expect(texts({ triggers: [{ kind: "schedule", at: "18:00" }, { kind: "button", key: "go", name: "Go" }] })).toEqual(["Daily 18:00", "Button"]);
		expect(texts({ triggers: [{ kind: "schedule", every: "1h" }, { kind: "call" }] })).toEqual(["Every hour", "Automation"]);
		expect(texts({ triggers: [{ kind: "state", entity: "binary_sensor.hall_motion" }], hasFollowUps: true })).toEqual(["State hall_motion", "Follow-up"]);
		expect(texts({ triggers: [{ kind: "schedule", every: "10m" }, { kind: "event", event: "x" }, { kind: "input", key: "length" }] })).toEqual(["Every 10 min", "+2"]);
	});

	it("says today, yesterday or the date, by calendar day in the zone asked for", () => {
		const now = Date.parse("2026-12-23T00:10:00Z");
		expect(whenText(Date.parse("2026-12-23T00:00:00Z"), now, "UTC")).toBe("Today 00:00");
		expect(whenText(Date.parse("2026-12-22T23:59:00Z"), now, "UTC")).toBe("Yesterday 23:59");
		expect(whenText(Date.parse("2026-12-21T07:00:00Z"), now, "UTC")).toBe("21 Dec 07:00");
		expect(whenText(Date.parse("2025-12-21T07:00:00Z"), now, "UTC")).toBe("21 Dec 2025 07:00");
		expect(whenText(Date.parse("2026-12-22T23:59:00Z"), now, "Europe/Amsterdam")).toBe("Today 00:59");
		expect(whenText(Date.parse("2025-12-31T12:00:00Z"), Date.parse("2026-01-01T01:00:00Z"), "UTC")).toBe("Yesterday 12:00");
	});

	it("gives a finished run its length, an unfinished one none, and no run nothing", () => {
		const now = Date.parse("2026-12-23T12:00:00Z");
		const startedAt = Date.parse("2026-12-23T11:42:00Z");
		const text = (ms?: number) => lastRunText({ startedAt, ...(ms === undefined ? {} : { finishedAt: startedAt + ms }) }, now, "UTC");
		expect(text(2600)).toBe("Today 11:42 · 2.6 s");
		expect(text(35)).toBe("Today 11:42 · 35 ms");
		expect(text(65_000)).toBe("Today 11:42 · 1m 05s");
		expect(text()).toBe("Today 11:42");
		expect(lastRunText(undefined, now)).toBeUndefined();
	});

	it("shows a string as it is and anything else as compact JSON", () => {
		expect(valueText("a\nb")).toBe("a\nb");
		expect(valueText({ a: [1, 2] })).toBe('{"a":[1,2]}');
		expect(valueText(false)).toBe("false");
	});
});

describe("a prefilled prompt", () => {
	it("goes below what is typed, with an empty line between, and stands alone without", () => {
		expect(withPrefill("my draft\n", "Create ")).toBe("my draft\n\nCreate ");
		expect(withPrefill("  \n", "Create ")).toBe("Create ");
	});

	it("replaces the one before it and keeps the draft", () => {
		const first = nextPrefill("my draft", undefined, "first");
		expect(nextPrefill(first.text, first, "second").text).toBe("my draft\n\nsecond");
	});

	it("stays when it was edited", () => {
		const first = nextPrefill("", undefined, "first");
		expect(nextPrefill(`${first.text}, please`, first, "second").text).toBe("first, please\n\nsecond");
	});

	it("stands alone in an empty input, also after the one before was sent", () => {
		const first = nextPrefill("", undefined, "first");
		expect(first.text).toBe("first");
		expect(nextPrefill("", nextPrefill("my draft", first, "first"), "second").text).toBe("second");
	});
});

describe("which applet page shows", () => {
	const listed = summary({ id: 2, name: "Bin day" });

	it("tells every page apart, also two runs of one applet", () => {
		const keys = [{ kind: "list" }, { kind: "applet", id: 2 }, { kind: "applet", id: 3 }, { kind: "run", id: 2, runId: 8 }, { kind: "run", id: 2, runId: 9 }] as const;
		expect(new Set(keys.map(pageKey)).size).toBe(keys.length);
	});
	const kind = (state: Parameters<typeof appletsView>[0], admin = true) => appletsView(state, admin);

	it("is loading until there is an answer, and failed when the answer is no", () => {
		expect(kind({})).toBeUndefined();
		expect(kind({ page: { kind: "list" } })).toEqual({ kind: "loading" });
		expect(kind({ page: { kind: "list" }, listError: "offline" })).toEqual({ kind: "failed", error: "offline" });
		expect(kind({ page: { kind: "applet", id: 2 }, open: { id: 2 } })).toEqual({ kind: "loading" });
		expect(kind({ page: { kind: "applet", id: 2 }, open: { id: 2, error: "no" } })).toEqual({ kind: "failed", error: "no" });
	});

	it("keeps what was read beside a later failure", () => {
		expect(kind({ page: { kind: "list" }, list: [listed], listError: "offline" })).toMatchObject({ kind: "admin-list", applets: [listed], error: "offline" });
		expect(kind({ page: { kind: "applet", id: 2 }, list: [listed], open: { id: 2, error: "no" } })).toEqual({ kind: "admin-applet", name: "Bin day", error: "no" });
	});

	it("says an applet the list no longer has is gone, also when it was read before", () => {
		expect(kind({ page: { kind: "applet", id: 9 }, list: [listed], open: { id: 9 } })).toEqual({ kind: "gone" });
		expect(kind({ page: { kind: "applet", id: 9 }, list: [], open: { id: 9, detail: member as never } }, false)).toEqual({ kind: "gone" });
	});

	it("picks the member's pages for someone who is not an admin", () => {
		expect(kind({ page: { kind: "list" }, list: [member] }, false)).toMatchObject({ kind: "member-list", applets: [member] });
		expect(kind({ page: { kind: "applet", id: 5 }, list: [member], open: { id: 5 } }, false)).toMatchObject({ kind: "member-applet", applet: member });
	});
});


describe("the personal form", () => {
	it("keeps what was typed when the applet is read again, until the server has it", () => {
		const edits = { station: "Harbour Street", gym: ["fri", "mon"] };
		expect(pendingEdits(fields, edits, { station: "Mill Road" })).toEqual(edits);
		expect(pendingEdits(fields, edits, { station: "Harbour Street", gym: ["mon", "fri"] })).toEqual({});
		expect(pendingEdits([fields[0]!], edits, {})).toEqual({ station: "Harbour Street" });
	});

	it("sends every declared field and no other", () => {
		expect(fieldsToSave(fields, { station: "Harbour Street", gone: "x" }, { gym: ["sun", "mon", "nope"], old: 1 })).toEqual({ station: "Harbour Street", gym: ["mon", "sun"] });
		expect(fieldsToSave(fields, {}, { station: 5 })).toEqual({ station: "", gym: [] });
	});

	it("an empty text and an empty list are not filled in", () => {
		const applet = (value: MemberApplet["fields"]) => ({ personalFields: fields, fields: value }) as unknown as MemberApplet;
		expect(hasFilledIn(applet({ station: "", gym: [] }))).toBe(false);
		expect(hasFilledIn(applet({ gym: ["mon"] }))).toBe(true);
	});
});

/** What a restricted or room-limited account is sent: the same applet without sensors. */
const own: MemberApplet = { ...member, sensors: [] };

function html(element: React.ReactElement): string {
	const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
	return renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, element));
}

describe("the admin's list", () => {
	it("says Not started of an applet without an active version, else On or Stopped", () => {
		const status = (extra: Partial<AppletSummary>) => html(createElement(AdminList, { applets: [summary({ id: 1, name: "x", waiting: 0, ...extra })] })).match(/Not started|Stopped|> On</)?.[0];
		expect(status({ on: false })).toBe("Not started");
		expect(status({ on: false, activeVersion: 1 })).toBe("Stopped");
		expect(status({ on: true, activeVersion: 1 })).toBe("> On<");
	});
});

describe("what someone who is not an admin sees", () => {
	it("shows sensors as name and value, the own result and the form", () => {
		const view = html(createElement(MemberView, { applet: member }));
		for (const text of ["For everyone", "Brief: ", "Good morning.", "Only for you", "Take your bag.", "What it knows about you", "Jeffi shows this only to you. The applet can use it and send it on.", ">Harbour Street</textarea>", "Station", 'aria-label="Mon"']) expect(view).toContain(text);
		expect(memberTime(member)).toBe(20);
	});

	it("leaves the sensors block out when the server sends none", () => {
		const view = html(createElement(MemberView, { applet: own }));
		expect(view).not.toContain("For everyone");
		expect(view).toContain("Take your bag.");
		const list = html(createElement(MemberList, { applets: [own] }));
		expect(list).toContain("Take your bag.");
		expect(list).toContain("You filled in your part");
	});

	it("says there is no result, and never widens for a long value", () => {
		expect(html(createElement(MemberView, { applet: { ...own, result: undefined } }))).toContain("No result.");
		expect(html(createElement(MemberView, { applet: { ...member, sensors: [{ name: "Bins", value: { next: "paper" } }] } }))).toContain("<code>{&quot;next&quot;:&quot;paper&quot;}</code>");
	});
});

describe("approvals while the applets show", () => {
	it("counts every chat's, also the open one's and one only its live list holds", () => {
		const card = (id: string, conversationId: string) => ({ id, conversationId }) as ApprovalRequest;
		const conv = { id: "open", live: { ...emptyLive(), approvals: [card("live-only", "open"), card("a", "open")] } } as ConvState;
		const global = [card("a", "open"), card("b", "other")];
		expect(approvalsOffScreen(global, "open", conv).map((a) => a.id)).toEqual(["b"]);
		expect(approvalsOffScreen(global, undefined, conv).map((a) => a.id)).toEqual(["live-only", "a", "b"]);
	});
});
