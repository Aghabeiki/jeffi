/**
 * The browser live view's pointer input without the DOM or noVNC (live-view.test.ts covers it): the pointer button bits
 * and the touch/trackpad gesture state machine.
 */

/** Pointer button bits, the DOM `MouseEvent.buttons` convention. */
export const BTN = { left: 1, middle: 4, right: 2 } as const;
/** Gesture button (0 = left, 1 = middle, 2 = right) -> bit. */
export function btnBit(button: number): number {
	return button === 2 ? BTN.right : button === 1 ? BTN.middle : BTN.left;
}

/** Bits that changed between two button masks: which went down and which came up. */
export function buttonChanges(prev: number, next: number): { down: number[]; up: number[] } {
	const down: number[] = [];
	const up: number[] = [];
	for (const [button, bit] of [
		[0, BTN.left],
		[1, BTN.middle],
		[2, BTN.right],
	] as const) {
		if (!(prev & bit) && next & bit) down.push(button);
		if (prev & bit && !(next & bit)) up.push(button);
	}
	return { down, up };
}

// ------------------------------------------------------------------ touch gestures

/**
 * The pure touch-gesture state machine (no DOM, time passed in): pointer downs/moves/ups in frame px -> actions. The
 * component applies them (pan/zoom the view, or pointer input to noVNC).
 *
 *  style      1 finger drag      tap             long-press      2 fingers                 2-finger tap
 *  view       pan (momentum)     double-tap zoom  -              pinch zoom + pan          -
 *  direct     pan                click at finger  right click;    pinch zoom | scroll wheel right click
 *                                                 then drag =
 *                                                 left drag
 *  trackpad   move the cursor    click at cursor  -              pinch zoom | scroll wheel right click
 *             (tap, then touch and drag = left drag at the cursor)
 */
export type InputStyle = "view" | "direct" | "trackpad";
export interface Pt {
	id: number;
	x: number;
	y: number;
	t: number;
}
export type Action =
	| { k: "stop" } // a touch landed: stop any momentum
	| { k: "pan"; dx: number; dy: number }
	| { k: "zoom"; factor: number; fx: number; fy: number }
	| { k: "release"; vx: number; vy: number } // pan ended, px/ms
	| { k: "doubleTap"; x: number; y: number }
	| { k: "hold"; x: number; y: number } // direct: long-press armed (UI feedback)
	// mouse; x/y are frame px (direct) or absent = at the cursor (trackpad)
	| { k: "click"; button: 0 | 2; x?: number; y?: number }
	| { k: "down"; x?: number; y?: number }
	| { k: "move"; x?: number; y?: number }
	| { k: "up"; x?: number; y?: number }
	| { k: "cursor"; dx: number; dy: number } // trackpad: move the cursor by frame px
	| { k: "scroll"; dx: number; dy: number; x: number; y: number }; // wheel px (+ = down/right) at frame px x/y (where the fingers began)

export const SLOP = 8;
export const LONG_PRESS_MS = 500;
export const TAP_MS = 350;
export const DOUBLE_MS = 320;
const DOUBLE_DIST = 40;
const PINCH_PX = 24; // finger distance change that makes a 2-finger gesture a pinch (control modes)
const SCROLL_GAIN = 1.5;

type Phase = "idle" | "pending" | "pan" | "held" | "drag" | "cursor" | "two" | "pinch" | "scroll" | "done";

/** Trackpad pointer acceleration: slow = precise, fast = covers the screen. */
export function accel(dist: number, dt: number): number {
	const speed = dist / Math.max(1, dt);
	if (speed < 0.15) return 0.7;
	return Math.min(3, 1 + (speed - 0.15) * 2.5);
}

export class Gestures {
	style: InputStyle;
	private pts = new Map<number, { x: number; y: number }>();
	private phase: Phase = "idle";
	private start = { x: 0, y: 0, t: 0 };
	private last = { x: 0, y: 0, t: 0 };
	private samples: { x: number; y: number; t: number }[] = [];
	private lastTap: { x: number; y: number; t: number } | null = null;
	private tapDrag = false;
	private two = { d0: 0, d: 0, mx: 0, my: 0, mx0: 0, my0: 0, t: 0, max: 2 };

	constructor(style: InputStyle) {
		this.style = style;
	}

	get active() {
		return this.phase !== "idle";
	}

	private pair() {
		const pts = [...this.pts.values()];
		const a = pts[0]!;
		const b = pts[1]!;
		return { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
	}
	private velocity(): { vx: number; vy: number } {
		const s = this.samples;
		if (s.length < 2) return { vx: 0, vy: 0 };
		const a = s[0]!;
		const b = s[s.length - 1]!;
		const dt = b.t - a.t;
		if (dt <= 0) return { vx: 0, vy: 0 };
		return { vx: (b.x - a.x) / dt, vy: (b.y - a.y) / dt };
	}
	private sample(p: Pt) {
		this.samples.push({ x: p.x, y: p.y, t: p.t });
		while (this.samples.length > 2 && p.t - this.samples[0]!.t > 100) this.samples.shift();
	}
	private beginTwo(t: number) {
		const { d, mx, my } = this.pair();
		this.two = { d0: d, d, mx, my, mx0: mx, my0: my, t, max: 2 };
		this.phase = "two";
	}

	down(p: Pt): Action[] {
		const out: Action[] = [{ k: "stop" }];
		this.pts.set(p.id, { x: p.x, y: p.y });
		const n = this.pts.size;
		if (n === 1) {
			this.phase = "pending";
			this.start = { x: p.x, y: p.y, t: p.t };
			this.last = { ...this.start };
			this.samples = [{ ...this.start }];
			this.tapDrag = this.style === "trackpad" && !!this.lastTap && p.t - this.lastTap.t < DOUBLE_MS && Math.hypot(p.x - this.lastTap.x, p.y - this.lastTap.y) < DOUBLE_DIST * 2;
		} else if (n === 2 && this.phase !== "done") {
			if (this.phase === "drag") out.push(this.style === "direct" ? { k: "up", x: this.last.x, y: this.last.y } : { k: "up" });
			this.lastTap = null;
			this.beginTwo(p.t);
		} else {
			if (this.phase === "drag") out.push(this.style === "direct" ? { k: "up", x: this.last.x, y: this.last.y } : { k: "up" });
			this.phase = "done";
			this.two.max = Math.max(this.two.max, n);
		}
		return out;
	}

	move(p: Pt): Action[] {
		const prev = this.pts.get(p.id);
		if (!prev) return [];
		this.pts.set(p.id, { x: p.x, y: p.y });
		const out: Action[] = [];
		const ph = this.phase;
		if (ph === "pending" || ph === "held") {
			if (Math.hypot(p.x - this.start.x, p.y - this.start.y) <= SLOP) return out;
			if (ph === "held") {
				// direct: long-press then drag = left-button drag from where the finger went down
				this.phase = "drag";
				out.push({ k: "down", x: this.start.x, y: this.start.y }, { k: "move", x: p.x, y: p.y });
			} else if (this.style === "trackpad") {
				this.phase = this.tapDrag ? "drag" : "cursor";
				if (this.tapDrag) out.push({ k: "down" });
				const dx = p.x - this.start.x;
				const dy = p.y - this.start.y;
				out.push({ k: "cursor", dx, dy });
			} else {
				this.phase = "pan";
				out.push({ k: "pan", dx: p.x - this.start.x, dy: p.y - this.start.y });
			}
			this.lastTap = null;
		} else if (ph === "pan") {
			out.push({ k: "pan", dx: p.x - this.last.x, dy: p.y - this.last.y });
		} else if (ph === "cursor" || (ph === "drag" && this.style === "trackpad")) {
			const dx = p.x - this.last.x;
			const dy = p.y - this.last.y;
			const g = accel(Math.hypot(dx, dy), p.t - this.last.t);
			out.push({ k: "cursor", dx: dx * g, dy: dy * g });
		} else if (ph === "drag") {
			out.push({ k: "move", x: p.x, y: p.y });
		} else if ((ph === "two" || ph === "pinch" || ph === "scroll") && this.pts.size === 2) {
			const { d, mx, my } = this.pair();
			const t = this.two;
			if (ph === "two") {
				const pinchy = this.style === "view" ? Math.abs(d - t.d0) > SLOP || Math.hypot(mx - t.mx0, my - t.my0) > SLOP : Math.abs(d - t.d0) > PINCH_PX;
				const scrolly = this.style !== "view" && Math.hypot(mx - t.mx0, my - t.my0) > SLOP * 1.5;
				if (pinchy) this.phase = "pinch";
				else if (scrolly) this.phase = "scroll";
				else return out;
			}
			if (this.phase === "pinch") {
				if (t.d > 0 && d > 0) out.push({ k: "zoom", factor: d / t.d, fx: mx, fy: my });
				out.push({ k: "pan", dx: mx - t.mx, dy: my - t.my });
			} else {
				out.push({ k: "scroll", dx: -(mx - t.mx) * SCROLL_GAIN, dy: -(my - t.my) * SCROLL_GAIN, x: t.mx0, y: t.my0 });
			}
			t.d = d;
			t.mx = mx;
			t.my = my;
		}
		if (this.pts.size === 1) {
			this.last = { x: p.x, y: p.y, t: p.t };
			this.sample(p);
		}
		return out;
	}

	up(p: Pt): Action[] {
		if (!this.pts.has(p.id)) return [];
		this.pts.delete(p.id);
		const left = this.pts.size;
		const out: Action[] = [];
		const ph = this.phase;
		if (ph === "pending" && left === 0) {
			const quick = p.t - this.start.t < LONG_PRESS_MS;
			if (this.style === "view") {
				const lt = this.lastTap;
				if (quick && lt && p.t - lt.t < DOUBLE_MS && Math.hypot(p.x - lt.x, p.y - lt.y) < DOUBLE_DIST) {
					out.push({ k: "doubleTap", x: p.x, y: p.y });
					this.lastTap = null;
				} else this.lastTap = quick ? { x: p.x, y: p.y, t: p.t } : null;
			} else if (this.style === "direct") {
				out.push({ k: "click", button: 0, x: this.start.x, y: this.start.y });
			} else {
				out.push({ k: "click", button: 0 });
				this.lastTap = { x: p.x, y: p.y, t: p.t };
			}
		} else if (ph === "held" && left === 0) {
			out.push({ k: "click", button: 2, x: this.start.x, y: this.start.y });
		} else if (ph === "drag") {
			out.push(this.style === "direct" ? { k: "up", x: this.last.x, y: this.last.y } : { k: "up" });
			this.phase = "done";
		} else if (ph === "pan" && left === 0) {
			this.sample(p);
			const { vx, vy } = this.velocity();
			out.push({ k: "release", vx, vy });
		} else if (ph === "two") {
			if (left === 0 && this.two.max === 2 && p.t - this.two.t < TAP_MS && this.style !== "view") {
				out.push(this.style === "direct" ? { k: "click", button: 2, x: this.two.mx0, y: this.two.my0 } : { k: "click", button: 2 });
			}
		} else if (ph === "pinch" || ph === "scroll") {
			this.phase = "done";
		}
		if (left === 0) {
			this.phase = "idle";
			this.samples = [];
		}
		return out;
	}

	cancel(): Action[] {
		const out: Action[] = [];
		if (this.phase === "drag") out.push(this.style === "direct" ? { k: "up", x: this.last.x, y: this.last.y } : { k: "up" });
		this.pts.clear();
		this.phase = "idle";
		this.lastTap = null;
		return out;
	}

	/** Call periodically while a pointer is down: arms the direct-touch long-press. */
	tick(t: number): Action[] {
		if (this.phase === "pending" && this.style === "direct" && this.pts.size === 1 && t - this.start.t >= LONG_PRESS_MS) {
			this.phase = "held";
			return [{ k: "hold", x: this.start.x, y: this.start.y }];
		}
		return [];
	}
}
