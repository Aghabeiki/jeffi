/**
 * What the chat view records about itself so that a crash (or a render loop) leaves evidence: a bounded ring of the
 * Transcript's recent state transitions, the idempotent latch the Virtuoso event callbacks write through (an update equal
 * to the applied value is dropped: that ends a feedback loop), and the "Copy details" text of the crash panel.
 *
 * Nothing here holds chat text, secrets or URLs: transitions are short tags with numbers ("onRange(3,9)"), the details
 * carry counts and flags only, and the error text and stacks are scrubbed of origins, query strings and Ingress tokens.
 */
import type { AppState } from "../state/store.ts";

export const RING_SIZE = 60;

interface Transition {
	/** Milliseconds since the first transition after the last clear. */
	t: number;
	what: string;
}

let ring: Transition[] = [];
let firstAt = 0;

export function recordTransition(what: string, now: number = Date.now()): void {
	if (ring.length === 0) firstAt = now;
	ring.push({ t: now - firstAt, what });
	if (ring.length > RING_SIZE) ring.shift();
}

export function clearTransitions(): void {
	ring = [];
}

export function recentTransitions(): readonly Transition[] {
	return ring;
}

/** A value that applies a change only when it differs from the current one, so a replayed callback cannot re-render. */
export interface Latch<T> {
	set(value: T): void;
	get(): T;
}

export function createLatch<T>(initial: T, apply: (value: T) => void): Latch<T> {
	let current = initial;
	return {
		get: () => current,
		set(value) {
			if (Object.is(value, current)) return;
			current = value;
			apply(value);
		},
	};
}

/** This close to the bottom still counts as being at the bottom. */
export const BOTTOM_THRESHOLD_PX = 64;

/** Where the way up is measured from, and how high the list was there. */
export interface ScrollMark {
	top: number;
	height: number;
}

/**
 * Whether a scroll of the list takes the reader away from the bottom without a gesture having said so (focus,
 * scrollIntoView, find, a screen reader). A move up that comes with a changed height is the list's own correction: it
 * measures or loads rows above and moves itself, so the mark starts anew there. At the same height both the way up and
 * the gap to the bottom must pass the threshold: the list itself nudges up a few px while new content has already put the
 * bottom far off, and folding a tall row moves it far up while it stays at the bottom. Small steps add up from the mark.
 */
export function followScroll(mark: ScrollMark, top: number, height: number, fromBottom: number): { mark: ScrollMark; away: boolean } {
	const here = { top, height };
	if (top >= mark.top || height !== mark.height || fromBottom <= BOTTOM_THRESHOLD_PX) return { mark: here, away: false };
	return mark.top - top > BOTTOM_THRESHOLD_PX ? { mark: here, away: true } : { mark, away: false };
}

/** The new stick-to-bottom value after Virtuoso reports `atBottom`, or undefined to leave it alone. */
export function stickAfterBottomReport(atBottom: boolean, msSinceGesture: number): boolean | undefined {
	if (atBottom) return true;
	return msSinceGesture < 1200 ? false : undefined;
}

// ------------------------------------------------------------------ crash details

/** The list's shape as the last render saw it (the rows exist only inside the component). */
let shape = { rows: 0 };

export function noteRowCount(rows: number): void {
	shape = { rows };
}

export interface CaughtError {
	message: string;
	stack: string;
	componentStack: string;
}

export interface Environment {
	version: string;
	userAgent: string;
	viewport: string;
	pixelRatio: number;
	iframe: boolean;
	theme: string;
	liveViewOpen: boolean;
	liveViewFullscreen: boolean;
}

export function readEnvironment(version: string): Environment {
	const live = document.querySelector(".browser-live.open");
	let iframe = false;
	try {
		iframe = window.self !== window.top;
	} catch {
		iframe = true; // a cross-origin parent throws: that is an iframe
	}
	return {
		version,
		userAgent: navigator.userAgent,
		viewport: `${window.innerWidth}x${window.innerHeight}`,
		pixelRatio: window.devicePixelRatio,
		iframe,
		theme: document.documentElement.dataset.theme ?? "unknown",
		liveViewOpen: live !== null,
		liveViewFullscreen: live?.querySelector(".live-full") != null || document.fullscreenElement != null,
	};
}

/** Counts and flags of the open chat: never its items. */
export function chatFacts(state: Pick<AppState, "conv" | "approvals">): Record<string, string | number | boolean> {
	const conv = state.conv;
	if (!conv) return { chat: "none" };
	return {
		chatId: conv.id,
		rows: shape.rows,
		items: conv.items.length,
		hasEarlier: conv.hasEarlier,
		loadingEarlier: conv.loadingEarlier,
		detached: conv.detached === true,
		epoch: conv.epoch,
		prependedRows: conv.prependedRows,
		emptyPages: conv.emptyPages,
		jumpTo: conv.jumpTo !== undefined,
		revealSeq: conv.revealSeq ?? 0,
		activeApprovals: state.approvals.filter((a) => a.conversationId === conv.id).length,
		runStatus: conv.live.status,
	};
}

function formatTransitions(): string {
	return recentTransitions()
		.map((x) => `+${x.t}ms ${x.what}`)
		.join("\n");
}

/**
 * Makes text from a stack, a component stack or an error message safe to paste into a bug report: a URL keeps only its
 * file name and line:col (no origin, userinfo, query or fragment, so an Ingress token in any of them is gone), and an
 * Ingress path token is redacted wherever it stands alone.
 */
export function scrubDiagnostic(text: string): string {
	return text
		.replace(/\?[^\s)]*?(?=(?::\d+)*(?:[\s)]|$))/g, "") // a query may hold colons and URLs: cut it first ("#185" in a message is not a fragment)
		.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s)'"]+/gi, (url) => {
			const path = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "").replace(/#.*?(?=(?::\d+)*$)/, ""); // origin, userinfo, fragment
			const location = /(?::\d+){1,2}$/.exec(path)?.[0] ?? ""; // the line:col trail stays
			return `${path.slice(0, path.length - location.length).split("/").pop() ?? ""}${location}`;
		})
		.replace(/\/api\/hassio_ingress\/[^/\s)'":]+/g, "/api/hassio_ingress/<token>");
}

export function buildCrashDetails(error: CaughtError, env: Environment, facts: Record<string, string | number | boolean>): string {
	const lines = (title: string, body: string) => `\n## ${title}\n${body || "(none)"}\n`;
	const pairs = (o: object) =>
		Object.entries(o)
			.map(([k, v]) => `${k}: ${String(v)}`)
			.join("\n");
	return [
		"Jeffi: chat view crash details",
		lines("App", pairs(env)),
		lines("Error", scrubDiagnostic(error.message).slice(0, 300)),
		lines("Component stack", scrubDiagnostic(error.componentStack.trim())),
		lines("JS stack", scrubDiagnostic(error.stack)),
		lines("Chat", pairs(facts)),
		lines(`Last ${RING_SIZE} transitions`, formatTransitions()),
	].join("");
}
