import type { UserItem } from "@jeffi/shared/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type ListRange, Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { useAppState, useController, useReducedMotion } from "../hooks.ts";
import { BOTTOM_THRESHOLD_PX, clearTransitions, createLatch, followScroll, noteRowCount, recordTransition, stickAfterBottomReport } from "../lib/transcript-diag.ts";
import { buildRows, type EmptyPagerMark, emptyPagerStep, FIRST_ITEM_INDEX, type Row, rowIndexOfApproval, rowIndexOfItem, showsWelcome, transcriptShowsList, visibleEntryRange } from "../lib/transcript.ts";
import { useAuth } from "../state/auth.ts";
import { approvalsFor, isCurrentPrimary } from "../state/store.ts";
import { Mark } from "./bits.tsx";
import { EpisodeMinimap } from "./EpisodeMinimap.tsx";
import "./episode.css";
import { SetupPanel } from "./GetStarted.tsx";
import { ImportLink } from "./settings/DataImport.tsx";
import { RewindDialog } from "./RewindDialog.tsx";
import { RowView } from "./TranscriptRows.tsx";

/** The list edges read the conversation through Virtuoso's `context`, so the (constant) components never remount. */
interface ListContext {
	loadingEarlier: boolean;
	hasEarlier: boolean;
	detached: boolean;
}

const LIST_COMPONENTS = {
	Header: ({ context }: { context?: ListContext }) =>
		context?.loadingEarlier ? (
			<div className="list-edge dim">loading earlier…</div>
		) : context?.hasEarlier ? (
			<div className="list-edge dim">↑ scroll for earlier</div>
		) : (
			<div className="list-edge dim">beginning of conversation</div>
		),
	Footer: ({ context }: { context?: ListContext }) => <div className={context?.detached ? "list-foot list-foot-pill" : "list-foot"} />,
};

/** One object for the mount-at-bottom case: a new one per render re-feeds Virtuoso's input. */
const INITIAL_BOTTOM = { index: "LAST", align: "end" } as const;
const VIEWPORT_MARGIN = { top: 800, bottom: 400 };
const rowKey = (_i: number, row: { key: string }) => row.key;

const ADMIN_STARTERS = [
	{ title: "Clean up dead entities", prompt: "Audit unavailable entities, duplicate names, and devices missing an area." },
	{ title: "Why did something trigger?", prompt: "Inspect recent automation traces and logbook events to explain the latest trigger." },
	{ title: "Design a room dashboard", prompt: "Help me design a clean Lovelace dashboard view for one of our rooms." },
	{ title: "Energy & climate summary", prompt: "Summarize today's temperature, climate, and power trends across the home." },
];

const MEMBER_STARTERS = [
	{ title: "What's on right now?", prompt: "Show which lights, climate, and media devices are currently on in my rooms." },
	{ title: "Room temperatures", prompt: "Check the current temperature and climate status in my rooms." },
	{ title: "Available scenes", prompt: "List the scenes and controls available in my rooms." },
	{ title: "Today's room activity", prompt: "Summarize how lights and temperature changed in my rooms today." },
];

/** What the empty-state subtitle says about Home Assistant (and, for an admin, the homelab hosts). */
export function homeSubtitle(ha: { entityCount: number; areaCount: number }, hostCount: number, isAdmin: boolean): string {
	const base = `Connected to Home Assistant · ${ha.entityCount} entities across ${ha.areaCount} area${ha.areaCount === 1 ? "" : "s"}`;
	return isAdmin && hostCount > 0 ? `${base} · ${hostCount} homelab host${hostCount === 1 ? "" : "s"}` : base;
}

function EmptyState() {
	const ctl = useController();
	const auth = useAuth();
	const hosts = useAppState((s) => s.hosts);
	const ha = useAppState((s) => s.agent?.ha);
	const ready = useAppState((s) => s.agent?.modelReady);
	const ownModel = useAppState((s) => s.conversations.find((c) => c.id === s.currentId)?.ownModel);
	const isMain = useAppState(isCurrentPrimary);
	const isAdmin = auth.role === "admin";
	const warning = ready === false && !ownModel && <p className="amber">No model credentials configured — messages will fail with no_model.</p>;
	if (ha?.connected) {
		const starters = isAdmin ? ADMIN_STARTERS : MEMBER_STARTERS;
		return (
			<div className="empty">
				<Mark size={44} animated />
				<h1 className="empty-title">{ha.locationName || "Jeffi"}</h1>
				<p className="dim">{homeSubtitle(ha, hosts.length, isAdmin)}</p>
				{warning}
				<div className="empty-starters" data-testid="empty-starters">
					{starters.map((st) => (
						<button key={st.title} type="button" className="empty-starter" onClick={() => ctl.submit(st.prompt)}>
							<span className="empty-starter-title">{st.title}</span>
							<span className="empty-starter-text dim">{st.prompt}</span>
						</button>
					))}
				</div>
				{isAdmin && isMain && <ImportLink />}
				{isAdmin && isMain && <SetupPanel />}
			</div>
		);
	}
	if (!isAdmin) {
		return (
			<div className="empty">
				<Mark size={44} animated />
				<h1 className="empty-title">Jeffi</h1>
				<p className="dim">Home Assistant is currently offline — ask your home admin to check Settings → Home Assistant.</p>
				{warning}
			</div>
		);
	}
	return (
		<div className="empty">
			<Mark size={44} animated />
			<h1 className="empty-title">Jeffi</h1>
			<p className="dim">
				Your home and homelab agent. Connect Home Assistant in Settings → Home Assistant
				{hosts.length > 0 ? <>; {hosts.length} homelab host{hosts.length === 1 ? "" : "s"} in inventory{hosts.some((h) => h.tier === "prod") ? <>, including <span className="tier tier-prod">PROD</span></> : null}</> : <>, or add homelab hosts in Settings → Hosts</>}.
			</p>
			{warning}
			<ul className="empty-tips">
				<li>
					<span className="dim">try</span> why is the api slow since lunch?
				</li>
				<li>
					<span className="dim">type</span> / <span className="dim">for commands ·</span> ? <span className="dim">for help</span>
				</li>
			</ul>
			{isMain && <ImportLink />}
			{isMain && <SetupPanel />}
		</div>
	);
}

export function Transcript() {
	const ctl = useController();
	const conv = useAppState((s) => s.conv);
	const outboxAll = useAppState((s) => s.outbox);
	const approvalsAll = useAppState((s) => s.approvals);
	const phase = useAppState((s) => s.conn.phase);
	const unreachable = useAppState((s) => !s.conn.everConnected && s.conn.attempt > 0);
	const reduced = useReducedMotion();
	const primary = useAppState(isCurrentPrimary);
	const ref = useRef<VirtuosoHandle>(null);
	const [atBottom, setAtBottom] = useState(true);
	// Every Virtuoso event callback runs on each render (the wrapper re-subscribes them and a stateful stream replays at
	// once), so each writes through a latch that ignores a value equal to the current one: that is what ends a feedback
	// loop. A latch holds the applied value, so every write to its state goes through it and it resets with the state.
	const stick = useMemo(() => createLatch<boolean>(true, setAtBottom), []);

	const convId = conv?.id;
	const detached = conv?.detached === true;
	const outbox = useMemo(() => outboxAll.filter((m) => m.conversationId === convId), [outboxAll, convId]);
	const liveApprovals = conv?.live.approvals;
	const approvals = useMemo(() => approvalsFor(conv, approvalsAll, convId), [liveApprovals, approvalsAll, convId]); // eslint-disable-line react-hooks/exhaustive-deps
	const rows = useMemo(
		() => (conv ? buildRows(conv.items, detached ? undefined : conv.live, detached ? [] : approvals, detached ? [] : outbox) : []),
		[conv, approvals, outbox, detached],
	);
	const firstItemIndex = FIRST_ITEM_INDEX - (conv?.prependedRows ?? 0);
	const activeApprovalId = approvals[0]?.id;
	noteRowCount(rows.length);
	// The ring of recent transitions belongs to one chat: declared first, so it clears before this chat's first record.
	useEffect(() => {
		clearTransitions();
		recordTransition("chat opened");
	}, [convId]);

	/*
	 * Stick-to-bottom follows the user's intent, not just the list's geometry:
	 * it is released by a user gesture (wheel/touch/keys/scrollbar) or by the
	 * list moving up, away from the bottom, at an unchanged height, and re-armed
	 * when the list reaches the bottom again. A viewport that shrinks (banner,
	 * phone keyboard) or a growing last row moves nothing up, so never releases it.
	 */
	const lastGesture = useRef(0);
	const gesture = useCallback(() => {
		lastGesture.current = Date.now();
	}, []);
	const setStick = useCallback(
		(b: boolean) => {
			recordTransition(`setStick(${b})`);
			stick.set(b);
		},
		[stick],
	);
	const onBottom = useCallback(
		(b: boolean) => {
			recordTransition(`onBottom(${b})`);
			const next = stickAfterBottomReport(b, Date.now() - lastGesture.current);
			if (next !== undefined) setStick(next);
		},
		[setStick],
	);

	const scrollerEl = useRef<HTMLElement | null>(null);
	const scrollMark = useRef({ top: 0, height: 0 });
	const onScroll = (e: React.UIEvent) => {
		const el = scrollerEl.current;
		if (!el || e.target !== el) return; // a box inside a row scrolled
		const next = followScroll(scrollMark.current, el.scrollTop, el.scrollHeight, el.scrollHeight - el.clientHeight - el.scrollTop);
		scrollMark.current = next.mark;
		if (next.away && stick.get()) setStick(false);
	};
	const canScroll = () => {
		const el = scrollerEl.current;
		return !!el && el.scrollHeight > el.clientHeight + 1;
	};
	/** Follow the live end. A window around an older episode has none, though its list may start out short enough to sit "at the bottom". */
	const pin = useCallback(() => {
		const el = scrollerEl.current;
		if (el && stick.get() && !detached) el.scrollTop = el.scrollHeight;
	}, [stick, detached]);

	const touchY = useRef(0);
	const trackTouch = useCallback(
		(e: React.TouchEvent) => {
			touchY.current = e.touches[0]?.clientY ?? 0;
			gesture();
		},
		[gesture],
	);
	const releaseOnTouch = useCallback(
		(e: React.TouchEvent) => {
			gesture();
			const y = e.touches[0]?.clientY ?? 0;
			if (y > touchY.current + 4 && canScroll()) setStick(false); // finger moving down = content scrolling up
			touchY.current = y;
		},
		[gesture, setStick],
	);

	/** Whoever opens something reads it there: a growing answer must not pull it away. Still at the bottom after it: nothing changed. */
	const releaseOnOpen = (e: React.MouseEvent) => {
		if (!stick.get() || !(e.target as Element).closest('[aria-expanded="false"]')) return;
		gesture();
		setStick(false);
		requestAnimationFrame(() => {
			const el = scrollerEl.current;
			if (el && el.scrollHeight - el.clientHeight - el.scrollTop <= BOTTOM_THRESHOLD_PX) setStick(true);
		});
	};

	// Keep pinned while the last row grows (streaming text, live output).
	useEffect(() => {
		const id = requestAnimationFrame(pin);
		return () => cancelAnimationFrame(id);
	}, [rows, pin]);

	const shown = transcriptShowsList(conv, outbox);
	const hasList = shown && rows.length > 0;
	// Stay at the bottom when the viewport shrinks (banner appears, phone keyboard opens).
	const boxRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const el = boxRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => requestAnimationFrame(pin));
		ro.observe(el);
		return () => ro.disconnect();
	}, [hasList, pin]);

	const jump = useCallback(() => {
		if (detached) {
			// The list is a window around an older episode: a fresh snapshot brings the latest back (the list remounts at the bottom).
			setStick(true);
			ctl.latest();
			return;
		}
		setStick(true);
		recordTransition("scroll jump-to-latest");
		ref.current?.scrollToIndex({ index: "LAST", align: "end", behavior: reduced ? "auto" : "smooth" });
	}, [reduced, detached, ctl, setStick]);

	// Episode jumps: scroll to the target row once per request; a window loaded around it already mounted there. Smooth only
	// to rows near the rendered range: a smooth scroll across unmeasured rows stalls when Virtuoso corrects their sizes.
	const jumpTo = conv?.jumpTo;
	const jumpRow = rowIndexOfItem(rows, jumpTo?.itemId);
	const jumped = useRef<object | undefined>(undefined);
	const rendered = useRef({ start: 0, end: -1 });
	const convEpoch = conv?.epoch;
	const restickSeq = conv?.restickSeq;

	// Re-stick to the bottom whenever a fresh conversation/epoch mounts (unless mounting on a jump target) or the user submits / clicks Back to latest.
	useEffect(() => {
		if (!jumpTo?.mount) {
			setStick(true);
			if (!detached && restickSeq !== undefined && restickSeq > 0) {
				recordTransition("scroll restick");
				ref.current?.scrollToIndex({ index: "LAST", align: "end", behavior: "auto" });
			}
		}
	}, [convId, convEpoch, restickSeq]); // eslint-disable-line react-hooks/exhaustive-deps

	// "Show the card": the active approval's row goes to the top of the view, and the list stops following the bottom
	// (otherwise the re-pin below the card pulls it away again). Once per request, when the row is there.
	const revealSeq = conv?.revealSeq ?? 0;
	const revealed = useRef("");
	const approvalRow = rowIndexOfApproval(rows, activeApprovalId);
	useEffect(() => {
		const request = `${convId}:${convEpoch}:${revealSeq}`;
		// Only once the list is mounted (not over the loading skeleton), so the request is not spent on nothing.
		if (revealSeq === 0 || revealed.current === request || approvalRow < 0 || detached || !hasList || ref.current === null) return;
		revealed.current = request;
		setStick(false);
		recordTransition(`scroll reveal(${approvalRow})`);
		ref.current.scrollToIndex({ index: approvalRow, align: "start", behavior: "auto" });
	}, [revealSeq, approvalRow, detached, convId, convEpoch, setStick, hasList]);

	useEffect(() => {
		if (!jumpTo || jumpRow < 0 || jumped.current === jumpTo) return;
		jumped.current = jumpTo;
		setStick(false);
		if (jumpTo.mount) {
			const id = requestAnimationFrame(() => ctl.store.dispatch({ type: "jump", itemId: undefined }));
			return () => cancelAnimationFrame(id);
		}
		recordTransition(`scroll jump(${jumpRow})`);
		const near = jumpRow >= rendered.current.start - 12 && jumpRow <= rendered.current.end + 12;
		// An episode's divider closes it: centre it, with the sealed work above (not under the jump pill at the bottom).
		const align = rows[jumpRow]?.kind === "episode" ? "center" : "start";
		ref.current?.scrollToIndex({ index: jumpRow, align, behavior: reduced || !near ? "auto" : "smooth" });
		ctl.store.dispatch({ type: "jump", itemId: undefined });
	}, [jumpTo, jumpRow, rows, reduced, setStick, ctl]);

	// The minimap: only on the primary timeline with kept episodes; follows the rendered range (offset by firstItemIndex).
	const timeline = primary && (conv?.episodes.length ?? 0) > 0;
	const [range, setRange] = useState<{ start: number; end: number } | null>(null);
	const [scrolling, setScrolling] = useState(false);
	const scrollingLatch = useMemo(() => createLatch<boolean>(false, setScrolling), []);
	const onScrolling = useCallback(
		(b: boolean) => {
			recordTransition(`setScrolling(${b})`);
			scrollingLatch.set(b);
		},
		[scrollingLatch],
	);
	useEffect(() => {
		rendered.current = { start: 0, end: -1 };
		setRange(null);
		scrollingLatch.set(false); // the list remounts idle: a stale `true` would swallow its first report
	}, [convId, convEpoch, scrollingLatch]);
	const onRange = useCallback(
		(r: ListRange) => {
			recordTransition(`onRange(${r.startIndex - firstItemIndex},${r.endIndex - firstItemIndex})`);
			const next = { start: r.startIndex - firstItemIndex, end: r.endIndex - firstItemIndex };
			if (next.start === rendered.current.start && next.end === rendered.current.end) return;
			rendered.current = next;
			setRange(next);
		},
		[firstItemIndex],
	);
	// Virtuoso fires `startReached` only when the reader scrolls to the top. A page that brought items but no visible row
	// leaves the list at the top without a scroll, so ask again. Only a successful page counts (`emptyPages` moves on an
	// `earlier` frame with older items), never a failure or a dropped connection, so this cannot spin.
	const connected = useAppState((s) => s.conn.phase === "connected");
	const emptyPages = conv?.emptyPages ?? 0;
	const emptyPager = useRef<EmptyPagerMark>({ id: convId, count: emptyPages });
	useEffect(() => {
		const step = emptyPagerStep(emptyPager.current, convId, emptyPages, connected);
		emptyPager.current = step.mark;
		recordTransition(`emptyPager(${emptyPages},${step.loadEarlier ? "load" : "wait"})`);
		if (step.loadEarlier) ctl.loadEarlier();
	}, [convId, emptyPages, connected, ctl]);
	// The card the run waits for is on screen ("Show the card", or the reader scrolled to it): no pill over it.
	const cardInView = approvalRow >= 0 && range !== null && approvalRow >= range.start && approvalRow <= range.end;
	const onStartReached = useCallback(() => {
		recordTransition("startReached");
		ctl.loadEarlier();
	}, [ctl]);
	const setScroller = useCallback((el: HTMLElement | Window | null) => {
		scrollerEl.current = el instanceof HTMLElement ? el : null;
		scrollMark.current = { top: 0, height: 0 }; // a new list (another chat) has not moved yet
	}, []);
	// The rewind dialog is the list's, not its row's: the list removes rows that scroll far away. It closes with its chat.
	const [rewinding, setRewinding] = useState<UserItem | null>(null);
	useEffect(() => setRewinding(null), [convId]);
	const itemContent = useCallback((_i: number, row: Row) => <RowView row={row} activeApprovalId={activeApprovalId} onRewind={setRewinding} />, [activeApprovalId]);
	const listContext = useMemo<ListContext>(
		() => ({ loadingEarlier: conv?.loadingEarlier === true, hasEarlier: conv?.hasEarlier === true, detached }),
		[conv?.loadingEarlier, conv?.hasEarlier, detached],
	);
	const visible = useMemo(
		() => (timeline && range ? visibleEntryRange(rows, range.start, range.end) : null),
		[timeline, rows, range],
	);

	if (unreachable && !shown) {
		return (
			<div className="transcript transcript-empty">
				<div className="empty">
					<Mark size={44} />
					<h1 className="empty-title">Can't reach Jeffi</h1>
					<p className="dim">
						Nothing answered at <code>{location.host}/ws</code>. Is the daemon running, and is this the right address? The app keeps retrying with backoff; anything you
						type is sent once it connects.
					</p>
				</div>
			</div>
		);
	}

	if (!conv || !shown) {
		return (
			<div className="transcript transcript-loading" aria-busy="true">
				<div className="loading-col">
					<div className="skeleton w60" />
					<div className="skeleton w90" />
					<div className="skeleton w75" />
					<div className="dim loading-label">{phase === "connected" ? "loading conversation…" : phase === "offline" ? "can't reach the agent" : "connecting…"}</div>
				</div>
			</div>
		);
	}

	if (rows.length === 0 && !detached && conv.hasEarlier) {
		return (
			<div className="transcript transcript-empty">
				<div className="list-edge dim" data-testid="transcript-earlier-edge">
					{conv.loadingEarlier ? (
						"loading earlier…"
					) : (
						<button type="button" className="link-btn" onClick={() => ctl.loadEarlier()}>
							↑ load earlier messages
						</button>
					)}
				</div>
			</div>
		);
	}

	if (showsWelcome(rows.length, detached, conv.hasEarlier)) {
		return (
			<div className="transcript transcript-empty">
				<EmptyState />
			</div>
		);
	}

	return (
		<>
			<div
				ref={boxRef}
				className={`transcript${timeline ? " transcript-timeline" : ""}`}
				role="log"
				aria-live="off"
				aria-label="Conversation"
				// Release the stick-to-bottom as soon as the user moves up, before the list reports it.
				onWheel={(e) => {
					gesture();
					if (e.deltaY < 0 && canScroll()) setStick(false);
				}}
				onMouseDown={gesture}
				onClickCapture={releaseOnOpen}
				onTouchMove={releaseOnTouch}
				onTouchStart={trackTouch}
				onScrollCapture={onScroll}
				onKeyDown={(e) => {
					gesture();
					if ((e.key === "PageUp" || e.key === "Home" || e.key === "ArrowUp") && canScroll()) setStick(false);
				}}
			>
				<Virtuoso
					key={`${conv.id}:${conv.epoch}`}
					ref={ref}
					scrollerRef={setScroller}
					className="scroller"
					data={rows}
					firstItemIndex={firstItemIndex}
					initialTopMostItemIndex={jumpTo?.mount && jumpRow >= 0 ? { index: jumpRow, align: "start" } : INITIAL_BOTTOM}
					computeItemKey={rowKey}
					// Not `followOutput`: it scrolls up to 100 ms after the reader let go of the bottom, and so takes it back.
					totalListHeightChanged={pin}
					atBottomStateChange={onBottom}
					atBottomThreshold={BOTTOM_THRESHOLD_PX}
					startReached={onStartReached}
					rangeChanged={onRange}
					isScrolling={onScrolling}
					increaseViewportBy={VIEWPORT_MARGIN}
					itemContent={itemContent}
					context={listContext}
					components={LIST_COMPONENTS}
				/>
				{((!atBottom && !cardInView) || detached) && (
					<button type="button" className="jump-pill" onClick={jump}>
						{detached ? "↓ Back to latest" : "↓ Jump to latest"}
					</button>
				)}
				{timeline && <EpisodeMinimap episodes={conv.episodes} visible={visible} scrolling={scrolling} onJump={(ep) => void ctl.jumpToEpisode(ep)} />}
			</div>
			{rewinding && <RewindDialog item={rewinding} conversationId={conv.id} onClose={() => setRewinding(null)} />}
		</>
	);
}
