/**
 * The primary timeline's scroll minimap: one tick per kept episode along the transcript's right edge (oldest at the top).
 * Hovering or scrubbing the rail previews the nearest milestone; a click, a lifted finger or Enter on a tick jumps there.
 */
import type { EpisodeLandmark } from "@jeffi/shared/protocol";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { activeEpisodes, EPISODE_LABELS, episodeDate, episodeTicks, nearestTick } from "../lib/transcript.ts";

interface Props {
	episodes: readonly EpisodeLandmark[];
	/** The entry ids on screen (Virtuoso's rendered range), for highlighting where the reader is. */
	visible: { lo: number; hi: number } | null;
	/** The list is scrolling (the rail brightens on a phone). */
	scrolling: boolean;
	onJump: (ep: EpisodeLandmark) => void;
}

/** Ticks start this far below the rail's top (and end above its bottom) so the end ones are not clipped. */
const INSET = 6;

export function EpisodeMinimap({ episodes, visible, scrolling, onJump }: Props) {
	const sorted = useMemo(() => [...episodes].sort((a, b) => a.firstEntryId - b.firstEntryId || a.at - b.at), [episodes]);
	const railRef = useRef<HTMLDivElement>(null);
	const pointerJumpRef = useRef(false);
	const [height, setHeight] = useState(0);
	const [hover, setHover] = useState<number | null>(null);
	const [focused, setFocused] = useState<number | null>(null);
	const [drag, setDrag] = useState(false);

	useLayoutEffect(() => {
		const el = railRef.current;
		if (!el) return;
		const measure = () => setHeight(el.clientHeight);
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, []);

	const tops = useMemo(
		() => episodeTicks(sorted.map((e) => e.at), Math.max(0, height - 2 * INSET)).map((y) => y + INSET),
		[sorted, height],
	);
	const active = useMemo(() => activeEpisodes(sorted, visible), [sorted, visible]);
	// One tab stop: follows the focused tick while inside the minimap so Tab exits cleanly, otherwise the active tick.
	const activeIndex = sorted.findIndex((e) => active.has(e.id));
	const roving = focused !== null && focused < sorted.length ? focused : Math.max(0, activeIndex);

	const indexAt = useCallback((clientY: number) => {
		const rect = railRef.current?.getBoundingClientRect();
		return rect ? nearestTick(tops, clientY - rect.top) : -1;
	}, [tops]);

	const focusTick = (i: number) => {
		const next = Math.max(0, Math.min(sorted.length - 1, i));
		setFocused(next);
		railRef.current?.querySelectorAll<HTMLButtonElement>(".ep-tick")[next]?.focus();
	};

	const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
		if (e.pointerType === "mouse" && e.button !== 0) return;
		e.preventDefault();
		e.currentTarget.setPointerCapture?.(e.pointerId);
		setDrag(true);
		setHover(indexAt(e.clientY));
	};
	const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
		if (drag || e.pointerType === "mouse") setHover(indexAt(e.clientY));
	};
	const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
		if (!drag) return;
		setDrag(false);
		e.currentTarget.releasePointerCapture?.(e.pointerId);
		pointerJumpRef.current = true;
		queueMicrotask(() => {
			pointerJumpRef.current = false;
		});
		const rect = railRef.current?.getBoundingClientRect();
		const drifted = e.pointerType !== "mouse" && rect !== undefined && Math.abs(e.clientX - (rect.left + rect.width / 2)) > 64;
		if (!drifted) {
			const ep = sorted[indexAt(e.clientY)];
			if (ep) onJump(ep);
		}
		if (e.pointerType !== "mouse") setHover(null);
	};
	const onPointerCancel = () => {
		setDrag(false);
		setHover(null);
	};

	const preview = hover !== null ? sorted[hover] : undefined;
	const previewTop = hover !== null ? Math.min(Math.max(tops[hover] ?? 0, 28), Math.max(28, height - 28)) : 0;

	return (
		<nav
			className={`ep-map${drag ? " ep-map-drag" : ""}${scrolling || drag ? " ep-map-live" : ""}`}
			aria-label="Conversation timeline"
			data-testid="episode-minimap"
			onBlur={(e) => {
				if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(null);
			}}
		>
			<div
				ref={railRef}
				className="ep-rail"
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={onPointerUp}
				onPointerCancel={onPointerCancel}
				onLostPointerCapture={onPointerCancel}
				onPointerLeave={() => !drag && setHover(null)}
			>
				{sorted.map((ep, i) => (
					<button
						key={ep.id}
						type="button"
						className={`ep-tick ep-cat-${ep.category}${active.has(ep.id) ? " ep-tick-active" : ""}${hover === i ? " ep-tick-hover" : ""}`}
						style={{ top: `${tops[i] ?? 0}px` }}
						aria-label={`${episodeDate(ep.at)} · ${EPISODE_LABELS[ep.category]} · ${ep.hint}`}
						aria-current={active.has(ep.id) ? "location" : undefined}
						data-testid={`episode-tick-${ep.id}`}
						tabIndex={i === roving ? 0 : -1}
						onFocus={() => {
							setFocused(i);
							setHover(i);
						}}
						onBlur={() => setHover(null)}
						// Pointer jumps happen on the rail's pointerup; keyboard Enter/Space and VoiceOver double-tap fire click without rail pointerup.
						onClick={() => {
							if (!pointerJumpRef.current) onJump(ep);
						}}
						onKeyDown={(e) => {
							const to = e.key === "ArrowUp" ? i - 1 : e.key === "ArrowDown" ? i + 1 : e.key === "Home" ? 0 : e.key === "End" ? sorted.length - 1 : null;
							if (to === null) return;
							e.preventDefault();
							e.stopPropagation();
							focusTick(to);
						}}
					/>
				))}
			</div>
			{preview && (
				<div className={`ep-preview ep-cat-${preview.category}`} style={{ top: `${previewTop}px` }} aria-hidden="true">
					<div className="ep-preview-head">
						<span className="ep-dot" />
						<span>{episodeDate(preview.at)}</span>
						<span className="ep-preview-cat">{EPISODE_LABELS[preview.category]}</span>
					</div>
					<div className="ep-preview-hint">{preview.hint}</div>
				</div>
			)}
		</nav>
	);
}
