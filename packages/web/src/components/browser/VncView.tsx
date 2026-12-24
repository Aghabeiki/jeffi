/**
 * The VNC view of the live panel (LiveView.tsx): the touch and trackpad input wired to noVNC's canvas, the phone keyboard,
 * the clipboard, and the key bar. The noVNC session is useRfbSession, the viewport (fit / fill / 1:1, pan, zoom, momentum)
 * is useVncViewport, the toolbar is VncToolbar. The maths and the gesture machine are in lib/live-view.ts and live-gestures.ts (live-view.test.ts).
 */
import type { BrowserSessionInfo } from "@jeffi/shared/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { useController } from "../../hooks.ts";
import { useAuth } from "../../state/auth.ts";
import { copyText, readClipboardText } from "../../lib/clipboard.ts";
import * as lv from "../../lib/live-view.ts";
import type { Size } from "../../lib/live-view.ts";
import * as lg from "../../lib/live-gestures.ts";
import type { Action, Gestures as GesturesType, InputStyle } from "../../lib/live-gestures.ts";
import * as lk from "../../lib/live-keys.ts";
import type { ModName, Mods } from "../../lib/live-keys.ts";
import type { VncMode } from "../../lib/live-socket.ts";
import { PasskeyNote } from "./LiveNotes.tsx";
import { useSize } from "./live-hooks.ts";
import { useRfbSession } from "./useRfbSession.ts";
import { useVncViewport } from "./useVncViewport.ts";
import { LiveButton, VncToolbar } from "./VncToolbar.tsx";

const { BTN, Gestures } = lg;

const TOUCH_KEY = "jeffi.live-touch";
/** The touch style is per device; blocked storage just means the default. */
function readTouchStyle(): "direct" | "trackpad" {
	try {
		return localStorage.getItem(TOUCH_KEY) === "trackpad" ? "trackpad" : "direct";
	} catch {
		return "direct";
	}
}
/** Frame px the dragged finger or trackpad cursor keeps from the frame edge before the view follows. */
const FOLLOW_MARGIN = 48;
type Point = { x: number; y: number };
const keepFocus = { onPointerDown: (e: React.PointerEvent) => e.preventDefault() };

type VncViewProps = { conversationId: string; session: BrowserSessionInfo; mode: VncMode; setMode: (m: VncMode) => void; fullscreen: boolean; onToggleFullscreen: () => void; onExitFullscreen: () => Promise<void>; onShowCard: () => Promise<void>; phone: boolean };

export function VncView({ conversationId, session, mode, setMode, fullscreen, onToggleFullscreen, onExitFullscreen, onShowCard, phone }: VncViewProps) {
	const ctl = useController();
	const scrollerRef = useRef<HTMLDivElement>(null);
	const screenRef = useRef<HTMLDivElement>(null);
	const kbdRef = useRef<HTMLTextAreaElement>(null);
	const [kbOpen, setKbOpen] = useState(false);
	const [gestureActive, setGestureActive] = useState(false);
	const [mods, setMods] = useState<Mods>(lk.NO_MODS);
	const [keyPage, setKeyPage] = useState<"keys" | "combos">("keys");
	const [touchStyle, setTouchStyle] = useState<"direct" | "trackpad">(readTouchStyle);
	const [pasteOpen, setPasteOpen] = useState(false);
	const [pasteText, setPasteText] = useState("");
	const [note, setNote] = useState("");
	const control = mode === "control";
	const paused = session.paused === true;
	const style: InputStyle = !control ? "view" : phone ? touchStyle : "direct";
	const frame = useSize(scrollerRef);

	// Latest values for the long-lived handlers (socket, gestures, animation frames).
	const { recheck } = useAuth();
	const live = useRef({ mode, frame, fbSize: { w: 1280, h: 800 } as Size, style, mods, recheck });
	const gesturesRef = useRef<GesturesType | null>(null);
	const heldButtonsRef = useRef(0);
	const dragRef = useRef(false);
	const composingRef = useRef(false);

	useEffect(() => {
		if (!note) return;
		const t = setTimeout(() => setNote(""), 4000);
		return () => clearTimeout(t);
	}, [note]);

	const { rfbRef, status, fbSize, remoteClip, reconnect } = useRfbSession({ conversationId, paused, sessionScreen: session.screen, control, screenRef, kbdRef, live });
	live.current = { mode, frame, fbSize, style, mods, recheck };
	const { viewRef, cursorRef, cursorElRef, holdRingRef, barXRef, barYRef, viewInfo, renderView, applyStop, zoomStep, stopMomentum, startMomentum, animateTo, showHoldRing } = useVncViewport({ screenRef, live, frame, fbSize, kbOpen, style });

	// ------------------------------------------------------------------ input to noVNC

	/** DOM mouse/wheel events on noVNC's canvas at the client position of a remote pixel. */
	const clientAt = (canvas: HTMLCanvasElement, rx: number, ry: number) => {
		const r = canvas.getBoundingClientRect();
		return { clientX: r.left + (rx + 0.5) * (canvas.width ? r.width / canvas.width : 1), clientY: r.top + (ry + 0.5) * (canvas.height ? r.height / canvas.height : 1) };
	};
	/** `buttons` = the mask held after this event. The pointer moves first, so a press lands on the target pixel. */
	const sendPointer = useCallback((rx: number, ry: number, buttons: number) => {
		const canvas = screenRef.current?.querySelector("canvas");
		if (!canvas) return;
		const fire = (type: string, button: number, held: number) => canvas.dispatchEvent(new MouseEvent(type, { ...clientAt(canvas, rx, ry), button, buttons: held, bubbles: true, cancelable: true, view: window }));
		const { down, up } = lg.buttonChanges(heldButtonsRef.current, buttons);
		if (!down.length && !up.length) return fire("mousemove", 0, buttons);
		fire("mousemove", 0, heldButtonsRef.current);
		for (const b of down) fire("mousedown", b, buttons);
		for (const b of up) fire("mouseup", b, buttons);
		heldButtonsRef.current = buttons;
		// noVNC's full-page mouse capture only ends on a real window mouseup, which this input never makes.
		const capture = document.getElementById("noVNC_mouse_capture_elem");
		if (capture) capture.style.display = "none";
	}, []);
	const sendWheel = useCallback((p: Point, dx: number, dy: number) => {
		const canvas = screenRef.current?.querySelector("canvas");
		canvas?.dispatchEvent(new WheelEvent("wheel", { ...clientAt(canvas, p.x, p.y), deltaX: dx, deltaY: dy, deltaMode: 0, bubbles: true, cancelable: true, view: window }));
	}, []);

	/** Press all keysyms in order, release in reverse. */
	const pressRaw = (keysyms: number[]) => {
		for (const k of keysyms) rfbRef.current?.sendKey(k, null, true);
		for (const k of [...keysyms].reverse()) rfbRef.current?.sendKey(k, null, false);
	};
	/** One key with the key bar's sticky modifiers held (one-shot ones are released after it). */
	const sendKey = (keysym: number) => {
		const { held, after } = lk.consumeMods(live.current.mods);
		pressRaw([...held.map((m) => lk.MOD_KEYSYM[m]), keysym]);
		if (held.length > 0) {
			live.current.mods = after;
			setMods(after);
		}
	};

	/** The remote point an action targets: frame px (direct) converted and remembered as the cursor, else the trackpad cursor. */
	const targetOf = (a: { x?: number; y?: number }): Point => {
		const { frame: f, fbSize: fb } = live.current;
		if (a.x != null && a.y != null) {
			const p = lv.clampPoint(lv.toRemote(viewRef.current, a.x, a.y), fb);
			cursorRef.current = { ...p, set: true };
			return p;
		}
		if (!cursorRef.current.set) cursorRef.current = { ...lv.clampPoint(lv.toRemote(viewRef.current, f.w / 2, f.h / 2), fb), set: true };
		return cursorRef.current;
	};

	/** Apply one action from the gesture machine. */
	const applyAction = useCallback(
		(a: Action) => {
			const v = viewRef.current;
			const { frame: f, fbSize: fb, style } = live.current;
			switch (a.k) {
				case "stop":
					return stopMomentum();
				case "pan":
					return renderView(lv.pan(v, a.dx, a.dy, f, fb));
				case "zoom":
					return renderView(lv.zoomAt(v, v.z * a.factor, a.fx, a.fy, f, fb));
				case "release":
					return startMomentum(a.vx, a.vy);
				case "doubleTap":
					return animateTo(lv.zoomAt(v, lv.doubleTapZoom(v, f, fb), a.x, a.y, f, fb));
				case "hold":
					return showHoldRing(a.x, a.y);
				case "click": {
					const p = targetOf(a);
					sendPointer(p.x, p.y, 0);
					sendPointer(p.x, p.y, lg.btnBit(a.button));
					sendPointer(p.x, p.y, 0);
					dragRef.current = false;
					return;
				}
				case "down": {
					const p = targetOf(a);
					sendPointer(p.x, p.y, 0);
					sendPointer(p.x, p.y, BTN.left);
					dragRef.current = true;
					return;
				}
				case "move": {
					const p = targetOf(a);
					sendPointer(p.x, p.y, dragRef.current ? BTN.left : 0);
					if (style === "direct") renderView(lv.follow(v, p.x, p.y, FOLLOW_MARGIN, f, fb), true);
					return;
				}
				case "up": {
					const p = targetOf(a);
					sendPointer(p.x, p.y, 0);
					dragRef.current = false;
					return;
				}
				case "cursor": {
					const c = lv.clampPoint({ x: cursorRef.current.x + a.dx / v.z, y: cursorRef.current.y + a.dy / v.z }, fb);
					cursorRef.current = { ...c, set: true };
					sendPointer(c.x, c.y, dragRef.current ? BTN.left : 0);
					return renderView(lv.follow(v, c.x, c.y, FOLLOW_MARGIN, f, fb), true);
				}
				case "scroll":
					return sendWheel(style === "trackpad" ? targetOf({}) : lv.clampPoint(lv.toRemote(v, a.x, a.y), fb), a.dx, a.dy);
			}
		},
		[animateTo, renderView, sendPointer, sendWheel, showHoldRing, startMomentum, stopMomentum],
	);

	// The 50 ms ticker arms the direct-touch long-press while a finger is down.
	useEffect(() => {
		if (!gestureActive) return;
		const t = setInterval(() => {
			for (const a of gesturesRef.current?.tick(performance.now()) ?? []) applyAction(a);
		}, 50);
		return () => clearInterval(t);
	}, [gestureActive, applyAction]);

	// Wheel on the scroller: ctrl/pinch zooms; a plain wheel pans in view, and goes to the page in control.
	useEffect(() => {
		const scroller = scrollerRef.current;
		if (!scroller) return;
		const onWheel = (e: WheelEvent) => {
			e.preventDefault();
			const rect = scroller.getBoundingClientRect();
			const [fx, fy] = [e.clientX - rect.left, e.clientY - rect.top];
			const v = viewRef.current;
			const { frame: f, fbSize: fb } = live.current;
			const unit = e.deltaMode === 1 ? 19 : e.deltaMode === 2 ? f.h : 1;
			if (e.ctrlKey) renderView(lv.zoomAt(v, v.z * Math.exp(-e.deltaY * unit * 0.0025), fx, fy, f, fb));
			else if (!control) renderView(lv.pan(v, -e.deltaX * unit, -e.deltaY * unit, f, fb));
			else sendWheel(lv.clampPoint(lv.toRemote(v, fx, fy), fb), e.deltaX * unit, e.deltaY * unit);
		};
		scroller.addEventListener("wheel", onWheel, { passive: false });
		return () => scroller.removeEventListener("wheel", onWheel);
	}, [control, renderView, sendWheel]);

	// ------------------------------------------------------------------ pointer surface

	const onPointer = (e: React.PointerEvent<HTMLDivElement>) => {
		if (e.type === "pointerdown") {
			e.preventDefault();
			try {
				e.currentTarget.setPointerCapture(e.pointerId);
			} catch {
				/* synthetic touch */
			}
		}
		const rect = scrollerRef.current!.getBoundingClientRect();
		const local = { x: e.clientX - rect.left, y: e.clientY - rect.top };
		if (e.pointerType === "mouse" && control) {
			if (e.type === "pointerdown" && !kbOpen) rfbRef.current?.focus({ preventScroll: true });
			const p = lv.clampPoint(lv.toRemote(viewRef.current, local.x, local.y), live.current.fbSize);
			sendPointer(p.x, p.y, e.type === "pointerup" ? e.buttons & ~lg.btnBit(e.button) : e.buttons);
			e.currentTarget.style.cursor = screenRef.current?.querySelector("canvas")?.style.cursor || "default";
			return;
		}
		if (e.type === "pointerdown" && gesturesRef.current?.style !== style) gesturesRef.current = new Gestures(style);
		const g = gesturesRef.current;
		if (!g) return;
		const pt = { id: e.pointerId, ...local, t: performance.now() };
		for (const a of e.type === "pointerdown" ? g.down(pt) : e.type === "pointermove" ? g.move(pt) : g.up(pt)) applyAction(a);
		setGestureActive(g.active);
	};
	const onPointerCancel = () => {
		for (const a of gesturesRef.current?.cancel() ?? []) applyAction(a);
		setGestureActive(false);
	};

	// ------------------------------------------------------------------ the phone keyboard, paste, copy

	const resetField = (el: HTMLTextAreaElement) => {
		el.value = lk.SENTINEL;
		el.setSelectionRange(lk.SENTINEL.length, lk.SENTINEL.length);
	};
	const flushInput = (el: HTMLTextAreaElement) => {
		const { back, text } = lk.diffInput(lk.SENTINEL, el.value);
		for (let i = 0; i < back; i++) sendKey(lk.KEYSYM.BackSpace);
		for (const ch of text) sendKey(lk.keysymFor(ch));
		resetField(el);
	};
	const paste = () => {
		if (!rfbRef.current || !control || pasteText === "") return;
		rfbRef.current.clipboardPasteFrom(pasteText);
		pressRaw([lk.KEYSYM.Control_L, 0x76]); // the remote clipboard now holds the text: Ctrl+V puts it where the browser's focus is
		setPasteOpen(false);
		setPasteText("");
		setNote("Pasted into the browser.");
	};
	const openPaste = async () => {
		setPasteOpen((o) => !o);
		// "" when the browser has no clipboard read here (http:// LAN, no permission): type or paste into the box.
		const text = await readClipboardText();
		if (text) setPasteText(text.slice(0, 100_000));
	};
	const copyRemote = () => void copyText(remoteClip).then((ok) => setNote(ok ? "Copied the browser's clipboard." : "Could not copy (no permission)."));
	const setTouch = (s: "direct" | "trackpad") => {
		setTouchStyle(s);
		try {
			localStorage.setItem(TOUCH_KEY, s);
		} catch {
			// storage blocked: the choice lasts for this view
		}
	};

	return (
		<>
			<PasskeyNote state={session.passkey} fullscreen={fullscreen} onLeave={onExitFullscreen} onShowCard={onShowCard} onUnlock={() => ctl.vaultDialog(true)} />
			<VncToolbar
				session={session}
				control={control}
				phone={phone}
				fullscreen={fullscreen}
				status={status}
				viewInfo={viewInfo}
				touchStyle={touchStyle}
				pasteOpen={pasteOpen}
				remoteClip={remoteClip}
				setMode={setMode}
				onToggleFullscreen={onToggleFullscreen}
				onExitFullscreen={onExitFullscreen}
				onShowCard={onShowCard}
				onStop={applyStop}
				onZoom={zoomStep}
				onTouchStyle={setTouch}
				onOpenKeyboard={() => kbdRef.current?.focus()}
				onTogglePaste={openPaste}
				onCopyRemote={copyRemote}
				onReconnect={reconnect}
			/>
			{pasteOpen ? (
				<form className="live-paste" onSubmit={(e) => { e.preventDefault(); paste(); }}>
					<textarea value={pasteText} onChange={(e) => setPasteText(e.target.value)} placeholder="Text to paste where the browser's cursor is" aria-label="Text to paste into the browser" rows={2} data-testid="live-paste-text" />
					<button type="submit" className="live-btn" disabled={pasteText === ""}>Send</button>
				</form>
			) : null}
			{control && (phone || kbOpen) ? (
				<div className="live-keybar" data-testid="live-keybar">
					{(["ctrl", "alt", "super", "shift"] as ModName[]).map((m) => (
						<LiveButton key={m} on={mods[m] === "once"} className={mods[m] === "lock" ? "locked" : ""} title={m} aria-label={m} aria-pressed={mods[m] !== "off"} {...keepFocus} onClick={() => setMods((s) => lk.tapMod(s, m, performance.now()))}>
							{m === "super" ? "Super" : m[0]!.toUpperCase() + m.slice(1)}
						</LiveButton>
					))}
					<LiveButton on={keyPage === "combos"} onClick={() => setKeyPage((p) => (p === "keys" ? "combos" : "keys"))} aria-label="Toggle combos">{keyPage === "keys" ? "F1 · Ctrl+…" : "Keys"}</LiveButton>
					{keyPage === "keys"
						? lk.KEYBAR.map((k) => <LiveButton key={k.label} title={k.title} aria-label={k.title} {...keepFocus} onClick={() => sendKey(k.keysym)}>{k.label}</LiveButton>)
						: lk.COMBOS.map(([label, keysyms]) => <LiveButton key={label} title={label} aria-label={label} {...keepFocus} onClick={() => pressRaw(keysyms)}>{label}</LiveButton>)}
				</div>
			) : null}
			<div ref={scrollerRef} className={`live-scroller ${control ? "controlling" : ""}`} data-testid="live-scroller">
				{/* noVNC mounts its own canvas in the screen element, so React gives it no children. */}
				<div ref={screenRef} className="live-screen" data-testid="browser-live-vnc" data-fb={`${fbSize.w}x${fbSize.h}`} />
				<div className="live-gesture" onPointerDown={onPointer} onPointerMove={onPointer} onPointerUp={onPointer} onPointerCancel={onPointerCancel} onContextMenu={(e) => e.preventDefault()} />
				<div ref={cursorElRef} className="live-cursor" style={{ display: "none" }}>
					<svg width="18" height="24" viewBox="0 0 18 24">
						<path d="M1 1 L1 19 L6 14.5 L9.5 22 L12.5 20.7 L9 13.3 L15.5 13 Z" fill="white" stroke="black" strokeWidth="1.3" strokeLinejoin="round" />
					</svg>
				</div>
				<div ref={holdRingRef} className="live-hold-ring" style={{ display: "none" }} />
				<div ref={barXRef} className="live-scrollbar-x" style={{ display: "none" }}>
					<div className="live-scrollbar-thumb" />
				</div>
				<div ref={barYRef} className="live-scrollbar-y" style={{ display: "none" }}>
					<div className="live-scrollbar-thumb" />
				</div>
			</div>
			{/* The phone keyboard's target: what is typed goes to the browser as key presses, nothing stays here. */}
			<textarea
				ref={kbdRef}
				className="live-kbd"
				aria-label="Keyboard input for the browser"
				defaultValue={lk.SENTINEL}
				autoCapitalize="off"
				autoCorrect="off"
				autoComplete="off"
				spellCheck={false}
				data-testid="live-kbd"
				onFocus={(e) => { resetField(e.currentTarget); setKbOpen(true); }}
				onBlur={() => setKbOpen(false)}
				onCompositionStart={() => { composingRef.current = true; }}
				onCompositionEnd={(e) => { composingRef.current = false; flushInput(e.currentTarget); }}
				onInput={(e) => {
					if (composingRef.current || (e.nativeEvent as InputEvent).isComposing) return;
					flushInput(e.currentTarget);
				}}
				onKeyDown={(e) => {
					if (composingRef.current || e.nativeEvent.isComposing) return;
					const keysym = lk.KEYDOWN_MAP[e.key];
					if (keysym !== undefined) {
						e.preventDefault();
						sendKey(keysym);
					} else if ((e.ctrlKey || e.altKey || e.metaKey) && [...e.key].length === 1) {
						e.preventDefault();
						const held = [e.ctrlKey && lk.KEYSYM.Control_L, e.altKey && lk.KEYSYM.Alt_L, e.metaKey && lk.KEYSYM.Super_L].filter(Boolean) as number[];
						pressRaw([...held, lk.keysymFor(e.key)]);
					}
				}}
			/>
			{note ? <div className="tool-note small dim">{note}</div> : null}
		</>
	);
}

