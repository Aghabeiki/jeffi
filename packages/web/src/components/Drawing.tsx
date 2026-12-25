/**
 * A drawing of the `show` tool in the transcript: title, picture and Maximise; the full view adds Rotate and Save. Its
 * own chunk, loaded by the first one a chat shows. The picture is mounted only while the card is on screen, so an
 * animation nobody sees does not run.
 */
import "./drawing.css";
import { type Drawing, drawingFrom } from "@jeffi/shared/drawing";
import { type DrawingBox, drawingBox } from "@jeffi/shared/drawing-size";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useReducedMotion } from "../hooks.ts";
import { type DrawingColors, frameDocument, imageUrl, savedFile } from "../lib/drawing-document.ts";
import { getThemePref, resolveTheme, subscribeTheme, THEMES } from "../lib/theme.ts";
import { boxPad, DrawingSize, DrawingWait } from "./DrawingSize.tsx";
import { FullView, ViewHead } from "./Lightbox.tsx";

const themeName = () => resolveTheme(getThemePref());

function useColors(): DrawingColors {
	const { text, bg, scheme } = THEMES[useSyncExternalStore(subscribeTheme, themeName)];
	return useMemo(() => ({ text, bg, scheme }), [text, bg, scheme]);
}

/** Whether the element is on screen (or the browser cannot tell). */
function useOnScreen(): [React.RefObject<HTMLDivElement | null>, boolean] {
	const ref = useRef<HTMLDivElement>(null);
	const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
	useEffect(() => {
		const el = ref.current;
		if (!el || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver((entries) => setSeen(entries.at(-1)!.isIntersecting));
		observer.observe(el);
		return () => observer.disconnect();
	}, []);
	return [ref, seen];
}

function Picture({ drawing, colors, inert, frameRef }: { drawing: Drawing; colors: DrawingColors; inert?: boolean; frameRef?: React.RefObject<HTMLIFrameElement | null> }) {
	const reduced = useReducedMotion();
	const shown = useMemo(
		() => (drawing.kind === "svg" ? imageUrl(drawing, colors, reduced) : frameDocument(drawing.source, colors, reduced)),
		[drawing, colors, reduced],
	);
	if (drawing.kind === "svg") return <img className="drawing-picture" src={shown} alt={drawing.alt} />;
	// Without scripts the empty sandbox also stops meta refresh, forms, popups and navigating the app. In the card the frame
	// takes no pointer and no focus: a finger scrolls the chat, and a click opens the full view.
	return <iframe ref={frameRef} className={`drawing-picture ${inert ? "drawing-inert" : ""}`} sandbox="" srcDoc={shown} title={drawing.alt} tabIndex={inert ? -1 : 0} />;
}

function FullDrawing({ drawing, colors, onClose }: { drawing: Drawing; colors: DrawingColors; onClose: () => void }) {
	const box = useRef<HTMLDivElement>(null);
	const frame = useRef<HTMLIFrameElement>(null);
	const [turned, setTurned] = useState(false);
	const file = useMemo(() => savedFile(drawing, colors), [drawing, colors]);
	// Keys pressed inside a frame never reach the app. After a click in it (to scroll), focus comes back so Escape still
	// closes; a keyboard user who tabs in keeps it, wherever the pointer rests, and tabs out again.
	useEffect(() => {
		let pending = 0;
		// Set by a Tab, until the pointer moves: a click in the frame comes after it moved there.
		let tabbed = false;
		const key = (e: KeyboardEvent) => (tabbed ||= e.key === "Tab");
		const pointer = () => (tabbed = false);
		const back = () => {
			if (!tabbed && frame.current?.matches(":hover")) pending = requestAnimationFrame(() => box.current?.focus({ preventScroll: true }));
		};
		window.addEventListener("keydown", key, true);
		window.addEventListener("pointerover", pointer, true);
		window.addEventListener("blur", back);
		return () => {
			window.removeEventListener("keydown", key, true);
			window.removeEventListener("pointerover", pointer, true);
			window.removeEventListener("blur", back);
			cancelAnimationFrame(pending);
		};
	}, []);
	return (
		<FullView
			ref={box}
			title={drawing.title}
			save={file}
			onClose={onClose}
			actions={
				// Shown on a phone held upright (drawing.css): a wide drawing fills the screen lying down.
				<button type="button" className="btn btn-ghost view-button drawing-turn" aria-pressed={turned} onClick={() => setTurned((t) => !t)}>
					Rotate
				</button>
			}
		>
			<div className={`drawing-stage ${drawing.kind === "svg" ? "drawing-pad" : ""} ${turned ? "drawing-turned" : ""}`}>
				<Picture drawing={drawing} colors={colors} frameRef={frame} />
			</div>
			{/* The end of the dialog: a Tab out of the frame would leave for the app behind it. Shift+Tab from the dialog lands
			here on its way to the frame. */}
			{drawing.kind === "html" && <span tabIndex={0} onFocus={(e) => (e.relatedTarget === box.current ? frame.current : box.current)?.focus()} />}
		</FullView>
	);
}

const MaximiseIcon = () => (
	<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
		<path d="M12 3h5v5M8 17H3v-5M17 3l-6 6M3 17l6-6" />
	</svg>
);

function Card({ drawing, box }: { drawing: Drawing; box: DrawingBox }) {
	const colors = useColors();
	const [frameRef, onScreen] = useOnScreen();
	const [full, setFull] = useState(false);
	return (
		<figure className="drawing" aria-label={drawing.title} data-testid="drawing">
			<ViewHead title={drawing.title}>
				<button type="button" className="btn btn-ghost view-button drawing-max" onClick={() => setFull(true)} aria-label={`Maximise ${drawing.title}`}>
					<MaximiseIcon />
					<span>Maximise</span>
				</button>
			</ViewHead>
			{/* The pointer's shortcut; the keyboard has the Maximise button. */}
			<div ref={frameRef} className={`drawing-open ${boxPad(box)}`} onClick={() => setFull(true)}>
				<DrawingSize box={box}>{onScreen && !full ? <Picture drawing={drawing} colors={colors} inert /> : null}</DrawingSize>
			</div>
			{full && <FullDrawing drawing={drawing} colors={colors} onClose={() => setFull(false)} />}
		</figure>
	);
}

export default function DrawingCard({ args }: { args: unknown }) {
	const parsed = useMemo(() => drawingFrom(args), [args]);
	const box = useMemo(() => drawingBox(args), [args]);
	// A page of history that starts between a call and its result has no arguments until the older page is there.
	if (Object.keys(args ?? {}).length === 0) return <DrawingWait box={box} />;
	if ("problem" in parsed) return <div className="tool-note red">This drawing cannot be shown: {parsed.problem}.</div>;
	return <Card drawing={parsed} box={box} />;
}
