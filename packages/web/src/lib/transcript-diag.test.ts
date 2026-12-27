import { beforeEach, expect, test, vi } from "vitest";
import {
	BOTTOM_THRESHOLD_PX,
	buildCrashDetails,
	scrubDiagnostic,
	chatFacts,
	clearTransitions,
	createLatch,
	followScroll,
	noteRowCount,
	recentTransitions,
	RING_SIZE,
	recordTransition,
	stickAfterBottomReport,
} from "./transcript-diag.ts";

beforeEach(() => {
	clearTransitions();
	vi.restoreAllMocks();
});

test("the ring keeps the last transitions only, with milliseconds since the first", () => {
	for (let i = 0; i < RING_SIZE + 25; i++) recordTransition(`onRange(${i},${i + 3})`, 1000 + i * 2);
	const log = recentTransitions();
	expect(log).toHaveLength(RING_SIZE);
	expect(log[0]?.what).toBe("onRange(25,28)");
	expect(log.at(-1)?.what).toBe(`onRange(${RING_SIZE + 24},${RING_SIZE + 27})`);
	expect(log.at(-1)?.t).toBe((RING_SIZE + 24) * 2);
});

test("switching chats clears the ring and restarts its clock", () => {
	recordTransition("setStick(false)", 5000);
	clearTransitions();
	expect(recentTransitions()).toHaveLength(0);
	recordTransition("chat opened", 9000);
	expect(recentTransitions()[0]?.t).toBe(0);
});

test("a latch applies a value only when it differs, so a replayed callback cannot re-render", () => {
	const apply = vi.fn();
	const stick = createLatch<boolean>(true, apply);
	stick.set(true);
	stick.set(true);
	expect(apply).not.toHaveBeenCalled();
	stick.set(false);
	stick.set(false);
	expect(apply).toHaveBeenCalledTimes(1);
	expect(stick.get()).toBe(false);
});

const at = (top: number, height = 10_000) => ({ top, height });

test("a move up past the bottom threshold at the same height takes the reader away from the bottom, whatever made it", () => {
	expect(followScroll(at(9000), 8000, 10_000, 1000)).toEqual({ mark: at(8000), away: true });
	// Small steps add up from where the way up started.
	const step = followScroll(at(9000), 8960, 10_000, 100);
	expect(step).toEqual({ mark: at(9000), away: false });
	expect(followScroll(step.mark, 8920, 10_000, 140)).toEqual({ mark: at(8920), away: true });
});

test("the list's own moves do not take the reader away", () => {
	// A few px up while new content has already put the bottom far off.
	expect(followScroll(at(9274), 9270, 10_000, 404).away).toBe(false);
	// Far up but still at the bottom: a tall row folded, or the viewport grew.
	expect(followScroll(at(9000), 8500, 10_000, BOTTOM_THRESHOLD_PX)).toEqual({ mark: at(8500), away: false });
	// Down, as "Jump to latest" goes; not at all, as when the viewport shrinks; a new list.
	expect(followScroll(at(8000), 9000, 10_000, 500)).toEqual({ mark: at(9000), away: false });
	expect(followScroll(at(9000), 9000, 10_000, 500)).toEqual({ mark: at(9000), away: false });
	expect(followScroll(at(0, 0), 0, 10_000, 500)).toEqual({ mark: at(0), away: false });
});

test("a move up with a changed height is the list's own correction, and the way up is measured anew from there", () => {
	// Recorded while rows above got their contents: [top before, height before, top, height, gap].
	for (const [from, was, top, height, gap] of [
		[1939, 2656, 1546, 2837, 574],
		[1939, 2656, 1546, 2861, 598],
		[1851, 2420, 1683, 2656, 236],
		[1919, 2656, 1313, 2884, 854],
		[2097, 2930, 1980, 3154, 457],
	] as const) {
		expect(followScroll(at(from, was), top, height, gap)).toEqual({ mark: at(top, height), away: false });
	}
	// A list that got shorter, too.
	expect(followScroll(at(2000, 3000), 1500, 2800, 500).away).toBe(false);
	// At the new height the reader can leave as ever.
	expect(followScroll(at(1546, 2837), 1400, 2837, 720).away).toBe(true);
});

test("a bottom report re-arms stick, and releases it only right after a gesture", () => {
	expect(stickAfterBottomReport(true, 99_999)).toBe(true);
	expect(stickAfterBottomReport(false, 300)).toBe(false);
	expect(stickAfterBottomReport(false, 5000)).toBeUndefined();
	const apply = vi.fn();
	const stick = createLatch<boolean>(true, apply);
	for (let i = 0; i < 50; i++) {
		const next = stickAfterBottomReport(true, 5000);
		if (next !== undefined) stick.set(next);
	}
	expect(apply).not.toHaveBeenCalled();
});

const env = { version: "1.0.8", userAgent: "UA/1", viewport: "375x812", pixelRatio: 3, iframe: true, theme: "jeffi", liveViewOpen: false, liveViewFullscreen: false };

test("the details carry the environment, the error, the stacks, the chat's counts and the transitions, and no chat text", () => {
	const conv = {
		id: "c1",
		items: [{ type: "user", id: "u1", at: 1, text: "my wifi password is hunter2", source: "owner" }],
		hasEarlier: true,
		loadingEarlier: false,
		epoch: 2,
		prependedRows: 4,
		emptyPages: 1,
		revealSeq: 3,
		jumpTo: { itemId: "u1", n: 1 },
		live: { status: "running" },
	};
	noteRowCount(7);
	recordTransition("onBottom(true)", 10);
	const facts = chatFacts({ conv, approvals: [{ conversationId: "c1" }, { conversationId: "other" }] } as never);
	const text = buildCrashDetails(
		{ message: "Minified React error #185", stack: "Error\n at https://h/assets/a.js?token=abc:1:2", componentStack: "\n at Transcript\n at App" },
		env,
		facts,
	);
	for (const want of ["1.0.8", "UA/1", "375x812", "iframe: true", "theme: jeffi", "#185", "at Transcript", "a.js:1:2", "chatId: c1", "rows: 7", "items: 1", "hasEarlier: true", "detached: false", "epoch: 2", "prependedRows: 4", "emptyPages: 1", "jumpTo: true", "revealSeq: 3", "activeApprovals: 1", "runStatus: running", "+0ms onBottom(true)"]) {
		expect(text).toContain(want);
	}
	expect(text).not.toContain("hunter2");
	expect(text).not.toContain("token=abc");
});

test("the crash text carries no origin, userinfo, query, fragment or Ingress token, in the message and both stacks", () => {
	const ingress = "https://ha.example:8123/api/hassio_ingress/SECRETTOKEN123/assets/index-abc.js";
	const text = buildCrashDetails(
		{
			message: `Failed to load ${ingress}?origin=https://x:8123&token=hunter2#frag`,
			stack: `Error\n    at f (${ingress}:10:20)\n    at g (https://user:pw@h.example/a.js?origin=https://x:8123&token=hunter2:3:4)`,
			componentStack: `\n    at Transcript (${ingress}:5:6)\n    at App (https://h.example/assets/app.js?v=1:7:8)`,
		},
		env,
		{},
	);
	for (const leak of ["SECRETTOKEN123", "hunter2", "ha.example", "user:pw", "origin=", "x:8123", "#frag", "?v=1", "https://"]) expect(text).not.toContain(leak);
	for (const kept of ["index-abc.js:10:20", "at Transcript (index-abc.js:5:6)", "app.js:7:8", "a.js:3:4"]) expect(text).toContain(kept);
});

test("scrubDiagnostic redacts a bare Ingress path and cuts a query that contains colons", () => {
	expect(scrubDiagnostic("GET /api/hassio_ingress/abc-DEF_1/ws failed")).toBe("GET /api/hassio_ingress/<token>/ws failed");
	expect(scrubDiagnostic("at x (/p/a.js?o=https://x:8123&t=1:3:4)")).toBe("at x (/p/a.js:3:4)");
});
