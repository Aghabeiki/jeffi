import { CLOSE_UNAUTHORIZED, VNC_CLOSE } from "@jeffi/shared/protocol";
import { describe, expect, it, vi } from "vitest";
import {
	type Size,
	type View,
	atStop,
	clamp,
	clampZoom,
	currentStop,
	doubleTapZoom,
	fitZoom,
	fillZoom,
	follow,
	momentumStep,
	pan,
	relayout,
	scaleLabel,
	stepZoom,
	stopZoom,
	toFrame,
	toRemote,
	zoomAt,
	isPhoneLike,
} from "./live-view.ts";
import {
	type Action,
	accel,
	btnBit,
	buttonChanges,
	Gestures,
} from "./live-gestures.ts";
import {
	NO_MODS,
	SENTINEL,
	consumeMods,
	diffInput,
	fKey,
	KEYBAR,
	KEYSYM,
	COMBOS,
	keysymFor,
	tapMod,
} from "./live-keys.ts";
import {
	backoffMs,
	closeAction,
	createRefreshTracker,
	goOnIfSignedIn,
	vncUrl,
} from "./live-socket.ts";

const FRAME: Size = { w: 1000, h: 1000 };
const FB: Size = { w: 1280, h: 887 };

describe("live view: viewport math", () => {
	it("computes fit, fill, and named-stop zooms", () => {
		expect(fitZoom(FRAME, FB)).toBeCloseTo(0.78125);
		expect(fillZoom(FRAME, FB)).toBeCloseTo(1000 / 887);
		expect(fitZoom({ w: 0, h: 100 }, FB)).toBe(1);
		expect(stopZoom("fit", FRAME, FB)).toBeCloseTo(0.78125);
		expect(stopZoom("fill", FRAME, FB)).toBeCloseTo(1000 / 887);
		expect(stopZoom("one", FRAME, FB)).toBe(1);
		// A 1:1 remote: all stops coincide at 1.
		expect(stopZoom("fit", FRAME, FRAME)).toBe(1);
		expect(stopZoom("fill", FRAME, FRAME)).toBe(1);
		expect(stopZoom("one", FRAME, FRAME)).toBe(1);
	});

	it("steps through zoom levels and clamps", () => {
		expect(stepZoom(1, 1)).toBe(1.25);
		expect(stepZoom(1, -1)).toBe(0.9);
		expect(stepZoom(0.6, 1)).toBe(0.67);
		expect(stepZoom(0.6, -1)).toBe(0.5);
		expect(stepZoom(4, 1)).toBe(4);
		expect(stepZoom(0.25, -1)).toBe(0.25);
		expect(stepZoom(Number.NaN, 1)).toBe(1.25);
		expect(clampZoom(Number.NaN)).toBe(1);
		expect(clampZoom(10)).toBe(4);
		expect(clampZoom(0.1)).toBe(0.25);
		expect(scaleLabel(0.666)).toBe("67%");
		expect(scaleLabel(1)).toBe("100%");
	});

	it("clamps the view: zoom into bounds, centred where it fits, no gaps otherwise", () => {
		// Content 1280x887 in a 1000x1000 frame: no x room, y centred.
		expect(clamp({ z: 1, x: 500, y: -900 }, FRAME, FB)).toEqual({ z: 1, x: 0, y: 56.5 });
		// Zoom clamped to the bounds.
		expect(clamp({ z: 10, x: 0, y: 0 }, FRAME, FB).z).toBe(4);
		// Whole remote smaller than the frame: centred on both axes.
		expect(clamp({ z: 0.5, x: 100, y: 100 }, { w: 640, h: 1000 }, FB)).toEqual({ z: 0.5, x: 0, y: 278.25 });
	});

	it("shows a stop centred on the current centre, and zooms about a point", () => {
		expect(atStop("fit", FRAME, FB)).toEqual({ z: 0.78125, x: 0, y: 153.515625 });
		// Zooming in about the frame centre keeps that remote point under the centre.
		const v = zoomAt({ z: 1, x: 0, y: 0 }, 2, 500, 500, { w: 1000, h: 1000 }, FRAME);
		expect(v).toEqual({ z: 2, x: -500, y: -500 });
		expect(toRemote(v, 500, 500)).toEqual({ x: 500, y: 500 });
	});

	it("converts between frame and remote coordinates", () => {
		const v: View = { z: 0.5, x: 10, y: 20 };
		expect(toFrame(v, 100, 100)).toEqual({ x: 60, y: 70 });
		expect(toRemote(v, 60, 70)).toEqual({ x: 100, y: 100 });
	});

	it("pans within the bounds", () => {
		expect(pan({ z: 1, x: 0, y: 0 }, 100, 50, FRAME, FB)).toEqual({ z: 1, x: 0, y: 56.5 });
	});

	it("follows a remote point, panning only when it nears the edge", () => {
		const v: View = { z: 1, x: 0, y: 0 };
		expect(follow(v, 100, 100, 50, FRAME, FB)).toBe(v);
		// Point at frame (-290, -290) is outside the 50 px margin: pan right/down until clamped.
		const v2: View = { z: 1, x: -300, y: -300 };
		expect(follow(v2, 10, 10, 50, FRAME, { w: 1200, h: 1200 })).toEqual({ z: 1, x: 0, y: 0 });
	});

	it("names the current stop", () => {
		expect(currentStop({ z: 0.78125, x: 0, y: 0 }, FRAME, FB)).toBe("fit");
		expect(currentStop({ z: 1, x: 0, y: 0 }, FRAME, FB)).toBe("one");
		expect(currentStop({ z: 1.5, x: 0, y: 0 }, FRAME, FB)).toBeNull();
	});

	it("double-tap zooms to a readable scale, or back to fit when zoomed in", () => {
		const fit = fitZoom(FRAME, FB);
		expect(doubleTapZoom({ z: 1, x: 0, y: 0 }, FRAME, FB)).toBeCloseTo(fit);
		// Zoomed out: fill (it is 1.2x fit or more).
		expect(doubleTapZoom({ z: 0.5, x: 0, y: 0 }, FRAME, FB)).toBeCloseTo(fillZoom(FRAME, FB));
		// Nearly square remote: fit*2.5 instead of fill.
		expect(doubleTapZoom({ z: 0.5, x: 0, y: 0 }, FRAME, FRAME)).toBe(2.5);
	});

	it("relayouts on resize: keeps a named stop, else the centre point", () => {
		const v: View = { z: 1, x: -100, y: -100 };
		expect(relayout(v, "fit", FRAME, FRAME, FB)).toEqual(atStop("fit", FRAME, FB, v));
		// Centre of the old frame was remote (600, 600); the new view keeps it at the new centre (clamped).
		expect(relayout(v, null, FRAME, FRAME, { w: 1200, h: 1200 })).toEqual({ z: 1, x: -100, y: -100 });
	});

	it("decays momentum exponentially", () => {
		const s = momentumStep(1, 0, 1000);
		expect(s.dx).toBeCloseTo(1000);
		expect(s.vx).toBeCloseTo(Math.exp(-3.5));
		expect(s.done).toBe(false);
		expect(momentumStep(1, 0, 2000).done).toBe(true);
		expect(momentumStep(0, 0, 16).done).toBe(true);
	});
});

describe("live view: pointer buttons", () => {
	it("maps gesture buttons to DOM bits and diffs button masks", () => {
		expect(btnBit(0)).toBe(1);
		expect(btnBit(1)).toBe(4);
		expect(btnBit(2)).toBe(2);
		expect(buttonChanges(0, 1)).toEqual({ down: [0], up: [] });
		expect(buttonChanges(1, 0)).toEqual({ down: [], up: [0] });
		expect(buttonChanges(1, 3)).toEqual({ down: [2], up: [] });
		expect(buttonChanges(7, 0)).toEqual({ down: [], up: [0, 1, 2] });
		expect(buttonChanges(1, 1)).toEqual({ down: [], up: [] });
	});
});

describe("live view: touch gestures", () => {
	const pt = (id: number, x: number, y: number, t: number) => ({ id, x, y, t });

	it("view: pans with momentum and releases the velocity", () => {
		const g = new Gestures("view");
		expect(g.down(pt(1, 100, 100, 0))).toEqual([{ k: "stop" }]);
		expect(g.move(pt(1, 120, 110, 50))).toEqual([{ k: "pan", dx: 20, dy: 10 }]);
		expect(g.move(pt(1, 160, 120, 100))).toEqual([{ k: "pan", dx: 40, dy: 10 }]);
		// Velocity from the recent samples: (170-120, 122-110) over 60 ms.
		expect(g.up(pt(1, 170, 122, 110))).toEqual([{ k: "release", vx: 50 / 60, vy: 0.2 }]);
		expect(g.active).toBe(false);
	});

	it("view: a quick second tap is a double tap", () => {
		const g = new Gestures("view");
		g.down(pt(1, 100, 100, 0));
		expect(g.up(pt(1, 100, 100, 100))).toEqual([]);
		g.down(pt(1, 105, 105, 200));
		expect(g.up(pt(1, 105, 105, 300))).toEqual([{ k: "doubleTap", x: 105, y: 105 }]);
	});

	it("view: two fingers pinch about their midpoint", () => {
		const g = new Gestures("view");
		g.down(pt(1, 100, 100, 0));
		g.down(pt(2, 200, 100, 10));
		expect(g.move(pt(1, 60, 100, 50))).toEqual([
			{ k: "zoom", factor: 140 / 100, fx: 130, fy: 100 },
			{ k: "pan", dx: -20, dy: 0 },
		]);
		// Lifting the fingers ends the gesture without extra actions.
		expect(g.up(pt(1, 60, 100, 60))).toEqual([]);
		expect(g.up(pt(2, 200, 100, 70))).toEqual([]);
	});

	it("direct: a tap is a left click at the finger", () => {
		const g = new Gestures("direct");
		g.down(pt(1, 100, 100, 0));
		expect(g.up(pt(1, 100, 100, 100))).toEqual([{ k: "click", button: 0, x: 100, y: 100 }]);
	});

	it("direct: a drag pans the view", () => {
		const g = new Gestures("direct");
		g.down(pt(1, 100, 100, 0));
		expect(g.move(pt(1, 130, 110, 50))).toEqual([{ k: "pan", dx: 30, dy: 10 }]);
		expect(g.up(pt(1, 130, 110, 100))).toEqual([{ k: "release", vx: 0.3, vy: 0.1 }]);
	});

	it("direct: a 500 ms hold is a right click", () => {
		const g = new Gestures("direct");
		g.down(pt(1, 100, 100, 0));
		expect(g.tick(499)).toEqual([]);
		expect(g.tick(500)).toEqual([{ k: "hold", x: 100, y: 100 }]);
		expect(g.up(pt(1, 100, 100, 600))).toEqual([{ k: "click", button: 2, x: 100, y: 100 }]);
	});

	it("direct: hold then move is a left-button drag from the hold point", () => {
		const g = new Gestures("direct");
		g.down(pt(1, 100, 100, 0));
		g.tick(500);
		expect(g.move(pt(1, 120, 110, 600))).toEqual([{ k: "down", x: 100, y: 100 }, { k: "move", x: 120, y: 110 }]);
		expect(g.move(pt(1, 130, 115, 700))).toEqual([{ k: "move", x: 130, y: 115 }]);
		expect(g.up(pt(1, 130, 115, 800))).toEqual([{ k: "up", x: 130, y: 115 }]);
	});

	it("direct: two fingers scroll unless the distance changes (pinch)", () => {
		const g = new Gestures("direct");
		g.down(pt(1, 100, 100, 0));
		g.down(pt(2, 180, 100, 10));
		// Parallel move: same distance, midpoint moves down -> scroll up.
		const s = g.move(pt(1, 100, 130, 50))[0] as Extract<Action, { k: "scroll" }>;
		expect(s).toMatchObject({ k: "scroll", dy: -22.5, x: 140, y: 100 });
		expect(s.dx).toBeCloseTo(0);
	});

	it("direct: a two-finger spread is a pinch", () => {
		const g = new Gestures("direct");
		g.down(pt(1, 100, 100, 0));
		g.down(pt(2, 180, 100, 10));
		expect(g.move(pt(1, 60, 100, 50))).toEqual([
			{ k: "zoom", factor: 120 / 80, fx: 120, fy: 100 },
			{ k: "pan", dx: -20, dy: 0 },
		]);
	});

	it("direct: a quick two-finger tap is a right click", () => {
		const g = new Gestures("direct");
		g.down(pt(1, 100, 100, 0));
		g.down(pt(2, 180, 100, 10));
		expect(g.up(pt(1, 100, 100, 50))).toEqual([]);
		expect(g.up(pt(2, 180, 100, 80))).toEqual([{ k: "click", button: 2, x: 140, y: 100 }]);
	});

	it("trackpad: moves the cursor with acceleration", () => {
		expect(accel(5, 100)).toBe(0.7); // slow = precise
		expect(accel(10, 50)).toBeCloseTo(1.125);
		expect(accel(100, 10)).toBe(3); // capped
		const g = new Gestures("trackpad");
		g.down(pt(1, 100, 100, 0));
		expect(g.move(pt(1, 110, 100, 50))).toEqual([{ k: "cursor", dx: 10, dy: 0 }]);
		expect(g.move(pt(1, 120, 100, 100))).toEqual([{ k: "cursor", dx: 11.25, dy: 0 }]);
		expect(g.up(pt(1, 120, 100, 150))).toEqual([]);
	});

	it("trackpad: a tap clicks at the cursor", () => {
		const g = new Gestures("trackpad");
		g.down(pt(1, 100, 100, 0));
		expect(g.up(pt(1, 100, 100, 100))).toEqual([{ k: "click", button: 0 }]);
	});

	it("trackpad: tap then touch-and-drag is a left drag at the cursor", () => {
		const g = new Gestures("trackpad");
		g.down(pt(1, 100, 100, 0));
		g.up(pt(1, 100, 100, 100));
		g.down(pt(1, 102, 100, 200));
		expect(g.move(pt(1, 130, 100, 250))).toEqual([{ k: "down" }, { k: "cursor", dx: 28, dy: 0 }]);
		expect(g.up(pt(1, 130, 100, 300))).toEqual([{ k: "up" }]);
	});

	it("trackpad: two fingers scroll, and a two-finger tap is a right click", () => {
		const g = new Gestures("trackpad");
		g.down(pt(1, 100, 100, 0));
		g.down(pt(2, 180, 100, 10));
		const s = g.move(pt(1, 100, 130, 50))[0] as Extract<Action, { k: "scroll" }>;
		expect(s).toMatchObject({ k: "scroll", dy: -22.5, x: 140, y: 100 });
		expect(s.dx).toBeCloseTo(0);
		g.up(pt(1, 100, 130, 60));
		g.up(pt(2, 180, 130, 70));
		g.down(pt(1, 100, 100, 100));
		g.down(pt(2, 180, 100, 110));
		g.up(pt(1, 100, 100, 150));
		expect(g.up(pt(2, 180, 100, 180))).toEqual([{ k: "click", button: 2 }]);
	});
});

describe("live view: keys", () => {
	it("maps characters to keysyms", () => {
		expect(keysymFor("a")).toBe(0x61);
		expect(keysymFor("é")).toBe(0xe9);
		expect(keysymFor("€")).toBe(0x01000000 + 0x20ac);
		expect(keysymFor("\n")).toBe(KEYSYM.Return);
		expect(keysymFor("\t")).toBe(KEYSYM.Tab);
	});

	it("diffs the sentinel field into backspaces and typed text", () => {
		expect(SENTINEL).toBe("\u200b\u200b");
		expect(diffInput(SENTINEL, SENTINEL + "hi")).toEqual({ back: 0, text: "hi" });
		expect(diffInput(SENTINEL + "hi", SENTINEL)).toEqual({ back: 2, text: "" });
		// Double backspace: the second delete eats one sentinel char.
		expect(diffInput(SENTINEL + "hi", "\u200b")).toEqual({ back: 3, text: "" });
		// Replacement: one backspace, then the new char.
		expect(diffInput(SENTINEL + "ab", SENTINEL + "ac")).toEqual({ back: 1, text: "c" });
		// Zero-width chars in the typed text are stripped.
		expect(diffInput(SENTINEL, SENTINEL + "a\u200b")).toEqual({ back: 0, text: "a" });
	});

	it("taps modifiers: once, locked, off", () => {
		let m = tapMod(NO_MODS, "ctrl", 1000);
		expect(m.ctrl).toBe("once");
		let c = consumeMods(m);
		expect(c.held).toEqual(["ctrl"]);
		expect(c.after.ctrl).toBe("off");
		// A quick second tap locks; the lock survives consuming.
		m = tapMod(m, "ctrl", 1200);
		expect(m.ctrl).toBe("lock");
		expect(consumeMods(m).after.ctrl).toBe("lock");
		// A third tap turns it off.
		expect(tapMod(m, "ctrl", 2000).ctrl).toBe("off");
		// A slow second tap does not lock.
		expect(tapMod(tapMod(NO_MODS, "alt", 0), "alt", 400).alt).toBe("off");
	});

	it("has the key bar (with Backspace) and the combos page", () => {
		expect(KEYBAR.map((k) => k.label)).toEqual(expect.arrayContaining(["Esc", "Tab", "Enter", "←", "↑", "↓", "→", "⌫"]));
		expect(KEYBAR.find((k) => k.label === "⌫")).toMatchObject({ title: "Backspace", keysym: KEYSYM.BackSpace });
		expect(COMBOS).toContainEqual(["Ctrl+C", [KEYSYM.Control_L, 0x63]]);
		expect(COMBOS).toContainEqual(["Alt+F4", [KEYSYM.Alt_L, fKey(4)]]);
		expect(COMBOS).toContainEqual(["F1", [fKey(1)]]);
		expect(COMBOS).toContainEqual(["F12", [fKey(12)]]);
	});
});

describe("live view: the VNC socket", () => {
	it("builds the URL on the page's own origin", () => {
		expect(vncUrl({ protocol: "https:", host: "ops.example.net" }, "12", "view")).toBe("wss://ops.example.net/ws/browser-vnc?conversation=12&mode=view");
		expect(vncUrl({ protocol: "http:", host: "127.0.0.1:7420" }, "3", "control")).toBe("ws://127.0.0.1:7420/ws/browser-vnc?conversation=3&mode=control");
	});

	it("keeps the Home Assistant Ingress base path", () => {
		const ingress = { protocol: "https:", host: "ha.example.net", pathname: "/api/hassio_ingress/tok123/" };
		expect(vncUrl(ingress, "7", "view")).toBe("wss://ha.example.net/api/hassio_ingress/tok123/ws/browser-vnc?conversation=7&mode=view");
		expect(vncUrl({ protocol: "http:", host: "192.168.1.5:7420", pathname: "/" }, "7", "view")).toBe("ws://192.168.1.5:7420/ws/browser-vnc?conversation=7&mode=view");
	});

	it("maps close codes to what the view does next", () => {
		expect(closeAction(VNC_CLOSE.paused).action).toBe("paused");
		expect(closeAction(VNC_CLOSE.noScreen).action).toBe("stop");
		expect(closeAction(VNC_CLOSE.noBrowser).action).toBe("stop");
		expect(closeAction(VNC_CLOSE.busy).action).toBe("stop");
		expect(closeAction(VNC_CLOSE.protocol).action).toBe("stop");
		expect(closeAction(CLOSE_UNAUTHORIZED).action).toBe("login");
		expect(closeAction(1000).action).toBe("stop");
		expect(closeAction(1001).action).toBe("stop");
		expect(closeAction(1006).action).toBe("retry");
		expect(closeAction(VNC_CLOSE.upstream).action).toBe("retry");
		expect(closeAction(undefined).action).toBe("retry");
		expect([0, 1, 2, 5, 20].map(backoffMs)).toEqual([500, 1000, 2000, 15_000, 15_000]);
	});

	it("reconnects after the page was hidden long enough", () => {
		const t = createRefreshTracker(30_000);
		expect(t.visible(1000)).toBe(false); // never hidden
		t.hidden(0);
		expect(t.visible(29_000)).toBe(false);
		t.hidden(0);
		expect(t.visible(30_001)).toBe(true);
		expect(t.visible(40_000)).toBe(false); // already consumed
	});

	it("detects phone-like environments", () => {
		expect(isPhoneLike({ coarsePointer: true, width: 1200 })).toBe(true);
		expect(isPhoneLike({ coarsePointer: false, width: 390 })).toBe(true);
		expect(isPhoneLike({ coarsePointer: false, width: 1440 })).toBe(false);
	});
});

describe("a refused live view", () => {
	it("goes on once the sign-in check says the person is still signed in, and only then", async () => {
		const goOn = vi.fn();
		goOnIfSignedIn(async () => false, goOn);
		await Promise.resolve();
		expect(goOn).not.toHaveBeenCalled();
		goOnIfSignedIn(async () => true, goOn);
		await vi.waitFor(() => expect(goOn).toHaveBeenCalledTimes(1));
	});
});
