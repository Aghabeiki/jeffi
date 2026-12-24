/**
 * The browser live view's viewport logic without the DOM or noVNC (components/browser/useVncViewport.ts uses it;
 * live-view.test.ts covers it): the viewport math (zoom stops, pan, momentum) and the phone-layout test. The touch and
 * trackpad gestures are in live-gestures.ts, the phone keyboard in live-keys.ts, the VNC socket in live-socket.ts.
 */

// ------------------------------------------------------------------ viewport

/** How big the remote screen is drawn (z = CSS px per remote px) and where it sits in the frame (x, y = the remote's
 * top-left corner in frame px). The screen element is sized to fb*z and translated by (x, y). */
export interface Size {
	w: number;
	h: number;
}
export interface View {
	z: number;
	x: number;
	y: number;
}
/** Named zoom stops. fit: the whole remote visible. fill: no empty bars, pan along the long axis. one: 1 remote px = 1 CSS px. */
export type Stop = "fit" | "fill" | "one";
export const STOPS: Stop[] = ["fit", "fill", "one"];
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 4;
export const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 3, 4];

export function clampZoom(zoom: number): number {
	if (!Number.isFinite(zoom)) return 1;
	return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** The next zoom step in or out from the current effective scale. */
export function stepZoom(current: number, direction: 1 | -1): number {
	const c = clampZoom(current);
	if (direction > 0) return ZOOM_STEPS.find((z) => z > c + 0.001) ?? MAX_ZOOM;
	return [...ZOOM_STEPS].reverse().find((z) => z < c - 0.001) ?? MIN_ZOOM;
}

export function scaleLabel(scale: number): string {
	return `${Math.round(scale * 100)}%`;
}

const valid = (s: Size) => s.w > 0 && s.h > 0;

export function fitZoom(frame: Size, fb: Size): number {
	if (!valid(frame) || !valid(fb)) return 1;
	return Math.min(frame.w / fb.w, frame.h / fb.h);
}
export function fillZoom(frame: Size, fb: Size): number {
	if (!valid(frame) || !valid(fb)) return 1;
	return Math.max(frame.w / fb.w, frame.h / fb.h);
}
export function zoomBounds(frame: Size, fb: Size): { min: number; max: number } {
	const fit = fitZoom(frame, fb);
	return { min: Math.min(MIN_ZOOM, fit), max: Math.max(MAX_ZOOM, fit) };
}
export function stopZoom(stop: Stop, frame: Size, fb: Size): number {
	const { min, max } = zoomBounds(frame, fb);
	const z = stop === "fit" ? fitZoom(frame, fb) : stop === "fill" ? fillZoom(frame, fb) : 1;
	return Math.min(max, Math.max(min, z));
}

/** Keep the remote on screen: centred on an axis where it is smaller than the frame, else no gaps. */
export function clamp(v: View, frame: Size, fb: Size): View {
	const { min, max } = zoomBounds(frame, fb);
	const z = Math.min(max, Math.max(min, v.z));
	const axis = (pos: number, content: number, room: number) => (content <= room ? (room - content) / 2 : Math.min(0, Math.max(room - content, pos)));
	return { z, x: axis(v.x, fb.w * z, frame.w), y: axis(v.y, fb.h * z, frame.h) };
}

/** Show a stop, centred on the remote point currently at the frame centre (top-left for a fresh view). */
export function atStop(stop: Stop, frame: Size, fb: Size, prev?: View): View {
	const z = stopZoom(stop, frame, fb);
	if (!prev) return clamp({ z, x: 0, y: 0 }, frame, fb);
	return zoomAt(prev, z, frame.w / 2, frame.h / 2, frame, fb);
}

/** Zoom to z keeping the remote point under (fx, fy) (frame px) under it. */
export function zoomAt(v: View, z: number, fx: number, fy: number, frame: Size, fb: Size): View {
	const { min, max } = zoomBounds(frame, fb);
	const nz = Math.min(max, Math.max(min, z));
	const rx = (fx - v.x) / v.z;
	const ry = (fy - v.y) / v.z;
	return clamp({ z: nz, x: fx - rx * nz, y: fy - ry * nz }, frame, fb);
}

export function pan(v: View, dx: number, dy: number, frame: Size, fb: Size): View {
	return clamp({ z: v.z, x: v.x + dx, y: v.y + dy }, frame, fb);
}

/** Frame px -> remote px (may fall outside the remote; callers clamp when sending). */
export function toRemote(v: View, fx: number, fy: number): { x: number; y: number } {
	return { x: (fx - v.x) / v.z, y: (fy - v.y) / v.z };
}
export function toFrame(v: View, rx: number, ry: number): { x: number; y: number } {
	return { x: v.x + rx * v.z, y: v.y + ry * v.z };
}
export function clampPoint(p: { x: number; y: number }, fb: Size): { x: number; y: number } {
	return { x: Math.min(fb.w - 1, Math.max(0, p.x)), y: Math.min(fb.h - 1, Math.max(0, p.y)) };
}

/** Pan just enough that remote point (rx, ry) is at least `margin` frame px inside the frame. */
export function follow(v: View, rx: number, ry: number, margin: number, frame: Size, fb: Size): View {
	const p = toFrame(v, rx, ry);
	const m = Math.min(margin, frame.w / 3, frame.h / 3);
	let dx = 0;
	let dy = 0;
	if (p.x < m) dx = m - p.x;
	else if (p.x > frame.w - m) dx = frame.w - m - p.x;
	if (p.y < m) dy = m - p.y;
	else if (p.y > frame.h - m) dy = frame.h - m - p.y;
	return dx || dy ? pan(v, dx, dy, frame, fb) : v;
}

/** Which named stop (if any) the view is at, for the zoom badge. */
export function currentStop(v: View, frame: Size, fb: Size): Stop | null {
	for (const s of STOPS) if (Math.abs(stopZoom(s, frame, fb) - v.z) < 0.005) return s;
	return null;
}
/** Double-tap in View: zoomed out -> a readable zoom at the tap; zoomed in -> back to fit. */
export function doubleTapZoom(v: View, frame: Size, fb: Size): number {
	const fit = fitZoom(frame, fb);
	if (v.z > fit * 1.05) return fit;
	const fill = fillZoom(frame, fb);
	return Math.max(1, fill > fit * 1.2 ? fill : fit * 2.5);
}

/** After the frame or remote size changes: keep a named stop, else keep the centre point and zoom. */
export function relayout(v: View, stop: Stop | null, oldFrame: Size, frame: Size, fb: Size): View {
	if (stop) return atStop(stop, frame, fb, v);
	const c = toRemote(v, oldFrame.w / 2, oldFrame.h / 2);
	return clamp({ z: v.z, x: frame.w / 2 - c.x * v.z, y: frame.h / 2 - c.y * v.z }, frame, fb);
}

/** One momentum frame: velocity in px/ms decays exponentially; returns the step and the new velocity. */
export function momentumStep(vx: number, vy: number, dt: number, decayPerMs = 0.0035): { dx: number; dy: number; vx: number; vy: number; done: boolean } {
	const k = Math.exp(-decayPerMs * dt);
	return { dx: vx * dt, dy: vy * dt, vx: vx * k, vy: vy * k, done: Math.hypot(vx * k, vy * k) < 0.02 };
}

/** Whether a phone-sized layout should show the key bar and keyboard button (coarse pointer or narrow screen). */
export function isPhoneLike(env: { coarsePointer: boolean; width: number }): boolean {
	return env.coarsePointer || env.width < 700;
}
