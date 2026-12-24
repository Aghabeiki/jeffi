/**
 * The guided tour: one step at a time, spotlighting the real control, with a short card. A step whose control is not
 * on screen (no approval pending) shows its card in the middle instead. Words: tour/content.ts.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useReducedMotion } from "../hooks.ts";
import { tabTarget } from "../lib/focus.ts";
import { type Box, boxShown, placeCard, resolveTarget, TOUR_STEPS } from "../tour/tour-lib.ts";
import "./tour.css";

const CARD_WIDTH = 380;
const PAD = 6;

function viewport() {
	return { width: window.innerWidth, height: window.innerHeight };
}

function shown(el: HTMLElement): boolean {
	const r = el.getBoundingClientRect();
	if (!boxShown(r, viewport())) return false;
	const cs = getComputedStyle(el);
	return cs.visibility !== "hidden" && cs.display !== "none";
}

function sameBox(a: Box | null, b: Box | null): boolean {
	if (a === null || b === null) return a === b;
	return Math.abs(a.top - b.top) < 0.5 && Math.abs(a.left - b.left) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;
}

export function Tour({ onClose, showSidebar }: { onClose: () => void; showSidebar: (want: boolean) => void }) {
	const steps = TOUR_STEPS;
	const [index, setIndex] = useState(0);
	const [rect, setRect] = useState<Box | null>(null);
	const [vp, setVp] = useState(viewport);
	const [cardHeight, setCardHeight] = useState(240);
	const cardRef = useRef<HTMLDivElement>(null);
	const nextRef = useRef<HTMLButtonElement>(null);
	const reduced = useReducedMotion();
	const titleId = useId();
	const bodyId = useId();
	const step = steps[index]!;
	const last = index === steps.length - 1;

	const next = useCallback(() => (last ? onClose() : setIndex((i) => Math.min(steps.length - 1, i + 1))), [last, onClose, steps.length]);
	const back = useCallback(() => setIndex((i) => Math.max(0, i - 1)), []);

	// Focus the card while open; give focus back on close.
	useEffect(() => {
				const prev = document.activeElement as HTMLElement | null;
		nextRef.current?.focus();
		return () => prev?.focus?.({ preventScroll: true });
	}, []);

	// Open the sidebar (drawer on a phone) for steps that point into it.
	useEffect(() => showSidebar(step.sidebar === true), [step, showSidebar]);

	// Follow the target every frame: drawers slide, lists scroll, the window resizes.
	useEffect(() => {
		let frame = 0;
		let scrolled = false;
		let lastBox: Box | null = null;
		let lastVp = viewport();
		setRect(null);
		const tick = () => {
			const el = resolveTarget(step, (s) => document.querySelector<HTMLElement>(s), shown);
						// Scroll once the element has fully slid in (a drawer opening), so nothing scrolls sideways.
			const now = el?.getBoundingClientRect();
			if (el && now && !scrolled && now.left >= 0 && now.right <= window.innerWidth + 0.5) {
				scrolled = true;
				el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: reduced ? "auto" : "smooth" });
			}
			const r = el ? el.getBoundingClientRect() : null;
			const box = r ? { top: r.top, left: r.left, width: r.width, height: r.height } : null;
			if (!sameBox(box, lastBox)) {
				lastBox = box;
				setRect(box);
			}
			const v = viewport();
			if (v.width !== lastVp.width || v.height !== lastVp.height) {
				lastVp = v;
				setVp(v);
			}
			frame = requestAnimationFrame(tick);
		};
		tick();
		return () => cancelAnimationFrame(frame);
	}, [step, reduced]);

	useLayoutEffect(() => {
		const h = cardRef.current?.offsetHeight;
		if (h && Math.abs(h - cardHeight) > 1) setCardHeight(h);
	});

		// Keys: esc closes, ←/→ move, tab stays in the card. Everything else is inert while the tour runs, so these keys are
	// the tour's wherever focus was left (e.g. the composer that ran /tour). Capture phase: before the shell's own keys.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const card = cardRef.current;
			if (!card) return;
			if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				onClose();
			} else if (e.key === "ArrowRight" && !e.altKey && !e.ctrlKey && !e.metaKey) {
				e.preventDefault();
				e.stopPropagation();
				next();
			} else if (e.key === "ArrowLeft" && !e.altKey && !e.ctrlKey && !e.metaKey) {
				e.preventDefault();
				e.stopPropagation();
				back();
			} else if (e.key === "Tab") {
				const to = tabTarget([...card.querySelectorAll<HTMLElement>("button:not(:disabled)")], document.activeElement, card, e.shiftKey);
				if (to === undefined) return;
				e.preventDefault();
				to?.focus();
			}
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [onClose, next, back]);

	// Back is disabled on the first step: don't leave focus on a disabled button.
	useEffect(() => {
		if (index === 0 && document.activeElement instanceof HTMLButtonElement && document.activeElement.disabled) nextRef.current?.focus();
	}, [index]);

	const pos = placeCard(rect, vp, { width: CARD_WIDTH, height: cardHeight });
	const spot = rect && {
		top: Math.max(2, rect.top - PAD),
		left: Math.max(2, rect.left - PAD),
		width: Math.min(vp.width - 4, rect.width + 2 * PAD),
		height: Math.min(vp.height - 4, rect.height + 2 * PAD),
	};

	return (
		<div className="tour" data-testid="tour" data-step={step.id} data-placement={pos.placement}>
			<div className={`tour-block ${spot ? "" : "tour-dim"}`} aria-hidden="true" />
			{spot && <div className="tour-spot" aria-hidden="true" style={spot} data-testid="tour-spot" />}
			<div
				ref={cardRef}
				className="tour-card"
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
				aria-describedby={bodyId}
				style={{ top: pos.top, left: pos.left, width: pos.width }}
				data-testid="tour-card"
			>
				<div className="tour-head">
					<span className="tour-count" aria-hidden="true">
						{index + 1} / {steps.length}
					</span>
					<button type="button" className="tour-skip" onClick={onClose}>
						Skip tour
					</button>
				</div>
				<h2 id={titleId} className="tour-title">
					<span className="sr-only">
						Step {index + 1} of {steps.length}:{" "}
					</span>
					{step.title}
				</h2>
				<div id={bodyId} className="tour-body">
					<p>{step.body}</p>
					{step.details && step.details.length > 0 && (
						<ul className="tour-details">
							{step.details.map((d) => (
								<li key={d}>{d}</li>
							))}
						</ul>
					)}
				</div>
				<p className="sr-only" aria-live="polite">
					Step {index + 1} of {steps.length}: {step.title}
				</p>
				<div className="tour-foot">
					<ol className="tour-dots" aria-hidden="true">
						{steps.map((s, i) => (
							<li key={s.id} className={i === index ? "on" : i < index ? "past" : ""} />
						))}
					</ol>
					<button type="button" className="btn btn-small btn-ghost" onClick={back} disabled={index === 0}>
						Back
					</button>
					<button type="button" ref={nextRef} className="btn btn-small btn-primary" onClick={next}>
						{last ? "Done" : "Next"}
					</button>
				</div>
			</div>
		</div>
	);
}
