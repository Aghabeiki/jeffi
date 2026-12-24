/** The viewport of the live view: the view (zoom and pan) drawn onto the screen element, its named stops (fit / fill / 1:1),
 * the scroll thumbs, the trackpad cursor, and the pan momentum, double-tap animation and hold ring. */
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import * as lv from "../../lib/live-view.ts";
import type { Size, Stop, View } from "../../lib/live-view.ts";
import type { InputStyle } from "../../lib/live-gestures.ts";

/** Fastest pan fling, px/ms. */
const MAX_FLING = 3;

type ViewportOptions = {
	screenRef: RefObject<HTMLDivElement | null>;
	/** Latest values for the long-lived handlers (gestures, animation frames). */
	live: RefObject<{ frame: Size; fbSize: Size; style: InputStyle }>;
	frame: Size;
	fbSize: Size;
	kbOpen: boolean;
	style: InputStyle;
};

export function useVncViewport({ screenRef, live, frame, fbSize, kbOpen, style }: ViewportOptions) {
	const cursorElRef = useRef<HTMLDivElement>(null);
	const holdRingRef = useRef<HTMLDivElement>(null);
	const barXRef = useRef<HTMLDivElement>(null);
	const barYRef = useRef<HTMLDivElement>(null);
	const [viewInfo, setViewInfo] = useState<{ z: number; stop: Stop | null }>({ z: 1, stop: null });
	const viewRef = useRef<View>({ z: 1, x: 0, y: 0 });
	const stopRef = useRef<Stop | null>("fit");
	const oldFrameRef = useRef(frame);
	const cursorRef = useRef({ set: false, x: 0, y: 0 });
	const momentumRef = useRef<number | null>(null);
	const animRef = useRef<number | null>(null);
	const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	/** Draw a view: size and place the screen, the scroll thumbs and the trackpad cursor. A zoom change drops the
	 * named stop unless `keepStop` (relayout and cursor-follow pans keep it). */
	const renderView = useCallback((v: View, keepStop = false) => {
		if (!keepStop && Math.abs(v.z - viewRef.current.z) > 1e-6) stopRef.current = null;
		viewRef.current = v;
		const screen = screenRef.current;
		if (!screen) return;
		const { frame: f, fbSize: fb, style } = live.current;
		screen.style.width = `${fb.w * v.z}px`;
		screen.style.height = `${fb.h * v.z}px`;
		screen.style.transform = `translate3d(${v.x}px, ${v.y}px, 0)`;
		screen.dataset.scale = v.z.toFixed(3);
		for (const [bar, content, pos, room, horizontal] of [
			[barXRef.current, fb.w * v.z, v.x, f.w, true],
			[barYRef.current, fb.h * v.z, v.y, f.h, false],
		] as const) {
			const thumb = bar?.firstElementChild as HTMLElement | null;
			if (!bar || !thumb) continue;
			const over = content > room + 0.5;
			bar.style.display = over ? "" : "none";
			if (!over) continue;
			thumb.style[horizontal ? "width" : "height"] = `${(room / content) * 100}%`;
			thumb.style[horizontal ? "left" : "top"] = `${(-pos / content) * 100}%`;
		}
		const cursorEl = cursorElRef.current;
		if (cursorEl) {
			const show = style === "trackpad" && cursorRef.current.set;
			cursorEl.style.display = show ? "" : "none";
			if (show) {
				const c = lv.toFrame(v, cursorRef.current.x, cursorRef.current.y);
				cursorEl.style.transform = `translate3d(${c.x}px, ${c.y}px, 0)`;
			}
		}
		const stop = lv.currentStop(v, f, fb);
		setViewInfo((s) => (Math.abs(s.z - v.z) < 1e-4 && s.stop === stop ? s : { z: v.z, stop }));
	}, []);

	// The frame, the remote size or the input style changed: keep the named stop, else the centre point and zoom.
	// With the phone keyboard open the frame shrank, so the zoom stays.
	useLayoutEffect(() => {
		const old = oldFrameRef.current;
		oldFrameRef.current = frame;
		const v = viewRef.current;
		renderView(kbOpen ? lv.clamp(v, frame, fbSize) : lv.relayout(v, stopRef.current, old, frame, fbSize), true);
	}, [frame, fbSize, kbOpen, style, renderView]);

	const applyStop = (stop: Stop) => {
		renderView(lv.atStop(stop, frame, fbSize, viewRef.current), true);
		stopRef.current = stop;
	};
	const zoomStep = (dir: 1 | -1) => renderView(lv.zoomAt(viewRef.current, lv.stepZoom(viewRef.current.z, dir), frame.w / 2, frame.h / 2, frame, fbSize));

	const stopMomentum = useCallback(() => {
		if (momentumRef.current !== null) cancelAnimationFrame(momentumRef.current);
		momentumRef.current = null;
	}, []);
	const startMomentum = useCallback(
		(vx: number, vy: number) => {
			stopMomentum();
			const k = Math.min(1, MAX_FLING / (Math.hypot(vx, vy) || 1));
			let cur = { vx: vx * k, vy: vy * k };
			let last = performance.now();
			const step = (t: number) => {
				const dt = Math.min(64, t - last);
				last = t;
				const m = lv.momentumStep(cur.vx, cur.vy, dt);
				cur = { vx: m.vx, vy: m.vy };
				const before = viewRef.current;
				const next = lv.pan(before, m.dx, m.dy, live.current.frame, live.current.fbSize);
				renderView(next, true);
				const blocked = Math.abs(next.x - before.x) < 0.01 && Math.abs(next.y - before.y) < 0.01;
				momentumRef.current = m.done || blocked ? null : requestAnimationFrame(step);
			};
			momentumRef.current = requestAnimationFrame(step);
		},
		[renderView, stopMomentum],
	);
	const animateTo = useCallback(
		(target: View) => {
			if (animRef.current !== null) cancelAnimationFrame(animRef.current);
			const from = viewRef.current;
			const t0 = performance.now();
			const step = (t: number) => {
				const p = Math.min(1, (t - t0) / 180);
				const e = 1 - (1 - p) ** 3;
				renderView({ z: from.z + (target.z - from.z) * e, x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e });
				animRef.current = p < 1 ? requestAnimationFrame(step) : null;
			};
			animRef.current = requestAnimationFrame(step);
		},
		[renderView],
	);
	const showHoldRing = useCallback((x: number, y: number) => {
		const ring = holdRingRef.current;
		if (!ring) return;
		Object.assign(ring.style, { left: `${x}px`, top: `${y}px`, display: "" });
		if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
		holdTimerRef.current = setTimeout(() => {
			ring.style.display = "none";
		}, 400);
	}, []);
	useEffect(
		() => () => {
			stopMomentum();
			if (animRef.current !== null) cancelAnimationFrame(animRef.current);
			if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
		},
		[stopMomentum],
	);

	return { viewRef, cursorRef, cursorElRef, holdRingRef, barXRef, barYRef, viewInfo, renderView, applyStop, zoomStep, stopMomentum, startMomentum, animateTo, showHoldRing };
}
