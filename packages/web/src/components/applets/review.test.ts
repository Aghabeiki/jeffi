import type { AppletDetail, AppletSettings, AppletVersion } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { compareBase, draftOf, type WatchedApplet } from "../../state/applets-state.ts";
import { codeLines } from "./code-lib.ts";
import { Said } from "./CodeView.tsx";
import { type Diff, diffLines, endMarks, rawLines } from "./line-diff.ts";
import { approvedText, approveNote, cardState, codeStats, linesBelow, plainText, pressCounts, readyAfter, rejectQuestion, secretState, settingsReview } from "./review-lib.ts";

const SETTINGS: AppletSettings = {
	name: "Bin day",
	description: "Which bin goes out next.",
	change: "First version",
	triggers: [{ kind: "schedule", at: "18:00" }, { kind: "button", key: "go", name: "Go" }, { kind: "event", event: "zha", data: { a: 1 } }, { kind: "call", input: { type: "object" } }],
	reads: ["input_text.postcode"],
	sensors: [{ kind: "sensor", key: "next", name: "Next bin" }],
	inputs: [{ type: "number", key: "hours", name: "Hours", default: 3, unit: "h" }],
	personalFields: [{ type: "text", key: "station", name: "Station" }],
	followUps: [{ key: "again", name: "Try again" }],
	secrets: ["city_key"],
	steps: ["Read", "Tell"],
	limits: { timeoutMs: 10_000, memoryMb: 128, aiCalls: 5, aiTokens: 20_000 },
};

const version = (n: number, more: Partial<AppletVersion> = {}): AppletVersion => ({ version: n, settings: SETTINGS, run: "return 1;", hash: `h${n}`, revision: n, approvedAt: n, pinned: false, ...more });
const detail = (versions: AppletVersion[], more: Partial<AppletDetail> = {}) => ({ id: 1, slug: "bin_day", on: false, versions, ...more }) as AppletDetail;
const watched = (d: AppletDetail | undefined, seq = 5, more: Partial<WatchedApplet> = {}): WatchedApplet => ({ seq, detail: d, ...more });
const draft = (n: number, revision = n) => version(n, { approvedAt: undefined, revision });

describe("where the draft of a card stands", () => {
	const card = { id: 1, version: 2, revision: 2 };

	it("needs approval, then is approved, by the applet as it is now", () => {
		expect(cardState(card, watched(detail([draft(2), version(1)])), 1).kind).toBe("needs");
		expect(cardState(card, watched(detail([version(2), version(1)])), 1).kind).toBe("approved");
	});

	it("of two cards of one draft, only the newer can be acted on", () => {
		const applet = watched(detail([draft(2, 3), version(1)]));
		expect(cardState(card, applet, 1).kind).toBe("replaced");
		expect(cardState({ ...card, revision: 3 }, applet, 1).kind).toBe("needs");
	});

	it("is rejected when the version is not there, and no longer kept when enough newer ones are approved", () => {
		expect(cardState(card, watched(detail([version(1)])), 1).kind).toBe("rejected");
		expect(cardState(card, watched(detail([draft(3), version(1)])), 1).kind).toBe("rejected");
		expect(cardState(card, watched(detail([version(5), version(4), version(3)])), 1).kind).toBe("old");
	});

	it("says deleted of an applet that is gone, and of a first version that it cannot tell", () => {
		const gone = watched(undefined, 5, { gone: true });
		expect(cardState(card, gone, 1)).toEqual({ kind: "gone", text: "This applet was deleted." });
		expect(cardState({ ...card, version: 1 }, gone, 1)).toEqual({ kind: "gone", text: "This applet was rejected or deleted." });
	});

	it("judges nothing by what was read before the card was there, unless that already knows the draft", () => {
		const before = watched(detail([version(1)]), 2);
		expect(cardState(card, before, 3).kind).toBe("loading");
		expect(cardState(card, watched(detail([draft(2), version(1)]), 2), 3).kind).toBe("needs");
		expect(cardState(card, undefined, 3).kind).toBe("loading");
		expect(cardState(card, { ...before, error: "offline" }, 3)).toEqual({ kind: "failed", error: "offline" });
	});
});

describe("what a draft is compared with", () => {
	it("is the active version, else the newest approved one, else nothing", () => {
		const versions = [draft(4), version(3), version(2)];
		expect(compareBase(detail(versions, { activeVersion: 2 }))?.version).toBe(2);
		expect(compareBase(detail(versions))?.version).toBe(3);
		expect(compareBase(detail([draft(1)]))).toBeUndefined();
		expect(draftOf(detail(versions))?.version).toBe(4);
		expect(draftOf(detail([version(1)]))).toBeUndefined();
	});
});

const marked = (diff: Diff, a: string[], b: string[]) => diff.rows.map((r) => `${r.kind === "add" ? "+" : r.kind === "del" ? "-" : " "}${r.kind === "del" ? a[r.a!] : b[r.b!]}`);
const compare = (before: string, after: string) => {
	const [a, b] = [rawLines(before), rawLines(after)];
	const diff = diffLines(a, b);
	const marks = endMarks(diff.rows, a, b);
	return marked(diff, a, b).map((line, i) => `${line.replace(/\n$/, "")}${marks.get(i) ?? ""}`);
};

describe("the line diff", () => {
	it("shows a moved line as removed and added, with every line of both", () => {
		expect(compare("a\nb\nc\n", "b\nc\na\n")).toEqual(["-a", " b", " c", "+a"]);
	});

	it("finds no change in equal texts, and all of it against an empty one", () => {
		expect(compare("a\nb\n", "a\nb\n")).toEqual([" a", " b"]);
		expect(diffLines([], rawLines("a\nb\n"))).toMatchObject({ added: 2, removed: 0 });
		expect(diffLines(rawLines("a\nb"), [])).toMatchObject({ added: 0, removed: 2 });
	});

	it("shows an invisible character as a change, with its mark in the view", () => {
		expect(compare("const a = 1;\n", "const a = 1;\u200b\n")).toEqual(["-const a = 1;", "+const a = 1;\u200b"]);
		expect(codeLines("const a = 1;\u200b\n")[0]!.at(-1)).toEqual({ kind: "mark", text: "⟨U+200B⟩" });
	});

	it("says it when only the line end differs", () => {
		expect(compare("a\nreturn 1;", "a\nreturn 1;\n")).toEqual([" a", "-return 1;⟨no line end⟩", "+return 1;⟨LF⟩"]);
		expect(compare("a\r\nb", "a\nb")).toEqual(["-a\r⟨CRLF⟩", "+a⟨LF⟩", " b"]);
	});

	it("splits lines where the view does", () => {
		for (const code of ["", "a", "a\n", "a\n\n", "a\r\nb\rc\u2028d\u2029", "'x\r\ny'\n// c\r\n`t\r\n`", '"\\\r\n" + 1']) expect([code, rawLines(code).length]).toEqual([code, codeLines(code).length]);
	});

	it("does not compare two long, different bodies line by line, and leaves no line out", () => {
		const a = Array.from({ length: 3000 }, (_, i) => `a${i}`);
		const b = Array.from({ length: 3000 }, (_, i) => `b${i}`);
		const diff = diffLines(a, b);
		expect([diff.whole, diff.removed, diff.added, diff.rows.length]).toEqual([true, 3000, 3000, 6000]);
		// Equal ends are not part of what has to be compared.
		expect(diffLines(a, [...a.slice(0, 1500), "new", ...a.slice(1500)])).toMatchObject({ whole: false, added: 1, removed: 0 });
	});
});

describe("the settings of a draft", () => {
	const lines = (next: Partial<AppletSettings>, more: Partial<AppletVersion> = {}) =>
		settingsReview(version(2, { settings: { ...SETTINGS, ...next }, ...more }), version(1), "bin_day")
			.lines.filter((l) => l.kind !== "same")
			.map((l) => `${l.kind} ${l.group}: ${l.text}`);

	it("shows a change of any declared thing", () => {
		const changes: Partial<AppletSettings>[] = [
			{ name: "Bins" },
			{ description: "Another." },
			{ triggers: [{ kind: "schedule", at: "19:00" }] },
			{ triggers: [...SETTINGS.triggers.slice(0, 1), { kind: "button", key: "go", name: "Now" }, ...SETTINGS.triggers.slice(2)] },
			{ triggers: [...SETTINGS.triggers.slice(0, 2), { kind: "event", event: "zha", data: { a: 2 } }, SETTINGS.triggers[3]!] },
			{ triggers: [...SETTINGS.triggers.slice(0, 3), { kind: "call", input: { type: "string" } }] },
			{ triggers: [...SETTINGS.triggers.slice(0, 3), { kind: "call", input: { type: "object" }, output: { type: "string" } }] },
			{ reads: ["input_text.other"] },
			{ sensors: [{ kind: "sensor", key: "next", name: "Bin" }] },
			{ inputs: [{ type: "number", key: "hours", name: "Hours", default: 4, unit: "h" }] },
			{ personalFields: [{ type: "weekdays", key: "station", name: "Station" }] },
			{ followUps: [{ key: "later", name: "Try again" }] },
			{ secrets: ["city_key", "other_key"] },
			{ steps: ["Tell", "Read"] },
			{ limits: { ...SETTINGS.limits, timeoutMs: 20_000 } },
			{ limits: { ...SETTINGS.limits, memoryMb: 256 } },
		];
		for (const change of changes) expect([change, lines(change).length > 0]).toEqual([change, true]);
		expect(lines({})).toEqual([]);
	});

	it("shows every change, also one that reads much the same, and never says that there is no AI", () => {
		const limits = (change: Partial<AppletSettings["limits"]>) => lines({ limits: { ...SETTINGS.limits, ...change } });
		// The code here calls no AI by name: it can still do so.
		expect(limits({ aiCalls: 500 })).toEqual(["del Limits: 10 s · 128 MB · AI at most 5 calls / 20k tokens per run", "add Limits: 10 s · 128 MB · AI at most 500 calls / 20k tokens per run"]);
		expect(limits({ aiTokens: 20_499 }).join()).toContain("20499 tokens");
		expect(lines({}, { forPerson: "return 1;" })).toEqual(["add Limits: each person's part gets the same time and memory again, and adds up to 2 AI calls / 5k tokens"]);
		const select = (options: string[]) => version(1, { settings: { ...SETTINGS, inputs: [{ type: "select", key: "s", name: "S", default: "c", options }] } });
		expect(settingsReview(select(["a, b", "c"]), select(["a", "b", "c"]), "bin_day").changes).toBe(1);
		const state = (ends: { from?: string; to?: string }) => version(1, { settings: { ...SETTINGS, triggers: [{ kind: "state", entity: "sun.sun", ...ends }] } });
		for (const ends of [{ from: "any" }, { to: "any" }, { from: "" }]) expect([ends, settingsReview(state({ to: "on", ...ends }), state({ to: "on" }), "x").changes]).toEqual([ends, 1]);
	});

	it("of a new applet has the declared things, without the name that heads the sheet", () => {
		const review = settingsReview(version(1), undefined, "bin_day");
		expect(review.changes).toBe(0);
		expect(review.lines.map((l) => l.group)).not.toContain("Name");
		expect(review.lines.map((l) => l.text)).toEqual(expect.arrayContaining(["Schedule daily 18:00", 'adds sensor.applet_bin_day_next "Next bin"', 'Follow-up "Try again" · key again', "10 s · 128 MB · AI at most 5 calls / 20k tokens per run"]));
	});

	it("counts the lines of the bodies that differ", () => {
		expect(codeStats(version(2, { run: "return 2;", forPerson: "return 3;" }), version(1))).toEqual({ added: 2, removed: 1, bodies: ["run(ctx)", "forPerson(ctx, person, shared)"] });
	});
});

describe("what the agent wrote", () => {
	const said = (text: string) => renderToStaticMarkup(createElement(Said, { children: text }));

	it("has what would not show marked, in a name as in an event value", () => {
		expect(said("Plant \u202e(v2)")).toBe('Plant <span class="code-mark">⟨U+202E⟩</span>(v2)');
		const data = (value: string) => version(1, { settings: { ...SETTINGS, triggers: [{ kind: "event", event: "zha", data: { command: value } }] } });
		const [row] = settingsReview(data("o\u200bn"), undefined, "x").lines.filter((l) => l.group === "Triggers");
		expect(said(row!.text)).toContain('o<span class="code-mark">⟨U+200B⟩</span>n');
	});
});

describe("Approve", () => {
	it("counts a press that began on the ready draft, or a click with no press, and nothing while off", () => {
		expect([pressCounts(false, 3, 3), pressCounts(false, undefined, 3)]).toEqual([true, true]);
		expect([pressCounts(false, null, 3), pressCounts(false, 2, 3), pressCounts(true, undefined, 3), pressCounts(true, 3, 3)]).toEqual([false, false, false, false]);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	function page() {
		const listeners = new Set<() => void>();
		const document = { visibilityState: "visible", addEventListener: (_: string, l: () => void) => listeners.add(l), removeEventListener: (_: string, l: () => void) => listeners.delete(l) };
		vi.stubGlobal("document", document);
		const turn = (state: string) => {
			document.visibilityState = state;
			for (const listener of listeners) listener();
		};
		return { turn, listeners };
	}

	it("is ready for a draft one second after it came, and starts again for the next one", () => {
		vi.useFakeTimers();
		const { listeners } = page();
		let ready: number | undefined;
		const set = (r: number | undefined) => (ready = r);
		let stop = readyAfter(3, set);
		vi.advanceTimersByTime(999);
		expect(ready).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(ready).toBe(3);
		stop();
		stop = readyAfter(13, set);
		vi.advanceTimersByTime(999);
		expect(ready).not.toBe(13);
		vi.advanceTimersByTime(1);
		expect(ready).toBe(13);
		stop();
		expect(listeners.size).toBe(0);
	});

	it("does not count the time the page is hidden", () => {
		vi.useFakeTimers();
		const { turn } = page();
		let ready: number | undefined;
		const stop = readyAfter(3, (r) => (ready = r));
		turn("hidden");
		vi.advanceTimersByTime(5000);
		expect(ready).toBeUndefined();
		turn("visible");
		vi.advanceTimersByTime(999);
		expect(ready).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(ready).toBe(3);
		stop();
	});
});

describe("the words beside the buttons", () => {
	it("says of a replaced draft whether the newer one is approved", () => {
		expect(plainText("replaced", draft(2, 3))).toBe("A newer draft replaced this one.");
		expect(plainText("replaced", version(2))).toBe("A newer draft replaced this one. That one is approved.");
		expect(plainText("rejected", undefined)).toBe("This draft was rejected. Nothing of it runs.");
	});

	it("says what approving does", () => {
		expect(approveNote({ on: true, activeVersion: 2 }, 3)).toBe("v2 stays on until you start v3.");
		expect(approveNote({ on: false, activeVersion: 2 }, 3)).toBe("Approving does not start it.");
		expect(approvedText({ on: false }, 1)[0]).toBe("Approved. Not started yet.");
		expect(approvedText({ on: true, activeVersion: 2 }, 3)).toEqual(["Approved.", "v2 is still on."]);
	});

	it("says that rejecting the only draft removes the applet", () => {
		expect(rejectQuestion(detail([draft(1)]), 1)).toBe("Reject v1? The applet moves to Recently removed.");
		expect(rejectQuestion(detail([draft(2), version(1)]), 2)).toBe("Reject the draft v2?");
	});

	it("says of a secret set or not set, and nothing while that is not known", () => {
		const list = [{ name: "a", set: true, usedBy: [] }];
		expect([secretState("a", list), secretState("b", list), secretState("a", undefined)]).toEqual(["set", "not set", undefined]);
	});

	it("counts the lines that end below the view", () => {
		const bottom = (i: number) => (i + 1) * 10;
		expect([linesBelow(5, bottom, 20), linesBelow(5, bottom, 50), linesBelow(5, bottom, 0), linesBelow(0, bottom, 10)]).toEqual([3, 0, 5, 0]);
	});
});
