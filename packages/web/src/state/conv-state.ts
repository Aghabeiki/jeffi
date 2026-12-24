/**
 * One conversation's state (the open transcript window) and the pure steps that change it: the conversation actions of
 * `reduce` and the frames that carry a conversation's items (`snapshot`, `episodes`, `items`, `earlier`, `live`).
 * `state/store.ts` owns the application state around it and dispatches here.
 */
import type { EpisodeLandmark, Item, Live, ServerFrame } from "@jeffi/shared/protocol";
import { committedRowCount } from "../lib/transcript.ts";
import type { Action, AppState } from "./store.ts";

export interface ConvState {
	id: string;
	items: Item[];
	ids: ReadonlySet<string>;
	hasEarlier: boolean;
	live: Live;
	/** A snapshot has arrived for this subscription. */
	loaded: boolean;
	loadingEarlier: boolean;
	/**
	 * Rows added above the list's first row since it mounted. Virtuoso's `firstItemIndex` is `FIRST_ITEM_INDEX` minus this:
	 * it must only ever drop while a list stays mounted, so every other change that replaces the list resets it with `epoch`.
	 */
	prependedRows: number;
	/** Where the next `load_earlier` goes on when the last page was cut short with no items (`earlier.beforeId`); else the list's first item. */
	earlierBefore?: string;
	/** Plain `earlier` pages that brought items but no visible row (all merged into rows already shown): the list asks again. */
	emptyPages: number;
	/** Bumped whenever the list remounts (new window, or a snapshot that cannot keep the older items). */
	epoch: number;
	/** Kept milestones of a primary conversation (scroll minimap). */
	episodes: EpisodeLandmark[];
	/**
	 * The item the list should scroll to (an episode jump); `n` grows so jumping to the same item again scrolls again.
	 * `mount`: the list remounts on it (a window loaded around it), so it lands there without scrolling.
	 */
	jumpTo?: { itemId: string; n: number; mount?: boolean };
	/** The items are a window around a jump target that does not reach the latest item (a re-subscribe brings it back). */
	detached?: boolean;
	/** Monotonic counter incremented when the user explicitly returns to or submits at the live bottom. */
	restickSeq?: number;
	/** Incremented to ask the list to scroll the active approval card to the top of the view (and stop following the bottom). */
	revealSeq?: number;
	/** FIFO queue of in-flight `load_earlier` (`aroundId`) requests so stale responses or failures are dropped. */
	aroundQueue?: readonly { seq: number; itemId: string }[];
	/** In-flight plain `load_earlier` tickets, and how many invalidated requests are still draining on the socket. */
	earlierQueue?: readonly number[];
	droppedEarlier?: number;
	/** Count of invalidated `around` requests still draining on the socket after a snapshot or in-place jump. */
	droppedAround?: number;
}

export const emptyUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };

export function emptyLive(): Live {
	return { status: "idle", tools: [], approvals: [], queue: [], usage: { ...emptyUsage } };
}

export function newConv(id: string): ConvState {
	return { id, items: [], ids: new Set(), hasEarlier: false, live: emptyLive(), loaded: false, loadingEarlier: false, prependedRows: 0, emptyPages: 0, epoch: 0, episodes: [] };
}

/**
 * The loaded item an episode starts at: its first entry, the first item inside its entry range, or its closing fold
 * divider; `undefined` when the episode lies outside (or straddles the older edge of) the loaded window. In a detached
 * window (it stops short of the latest item) an episode whose closing divider is not loaded counts as outside too: it
 * would end mid-way, so the window around it is requested instead.
 */
export function episodeTarget(items: readonly Item[], ep: EpisodeLandmark, hasEarlier = false, detached = false): string | undefined {
	if (detached && !items.some((i) => i.type === "episode" && i.episodeId === ep.id)) return undefined;
	if (hasEarlier) {
		const oldest = items.map((i) => Number(i.id)).find((n) => Number.isFinite(n));
		if (oldest !== undefined && oldest > ep.firstEntryId) return undefined;
	}
	const first = String(ep.firstEntryId);
	const hit =
		items.find((i) => i.id === first) ??
		items.find((i) => {
			const n = Number(i.id);
			return Number.isFinite(n) && n >= ep.firstEntryId && n <= ep.lastEntryId;
		}) ??
		items.find((i) => i.type === "episode" && i.episodeId === ep.id);
	return hit?.id;
}

/** Removes duplicate ids (first one wins) and ids in `known`. */
function fresh(items: Item[], known: ReadonlySet<string>): Item[] {
	const seen = new Set<string>();
	const out: Item[] = [];
	for (const item of items) {
		if (known.has(item.id) || seen.has(item.id)) continue;
		seen.add(item.id);
		out.push(item);
	}
	return out;
}

export type ConvAction = Extract<Action, { type: "select" | "earlier_requested" | "earlier_failed" | "jump" | "around_requested" | "around_failed" | "restick" | "drop_paged_window" | "reveal_approval" }>;

export function reduceConv(state: AppState, action: ConvAction): AppState {
	switch (action.type) {
		case "select":
			if (state.currentId === action.conversationId && state.conv) return state;
			return { ...state, currentId: action.conversationId, conv: newConv(action.conversationId) };
		case "earlier_requested": {
			const conv = state.conv;
			if (!conv || !conv.hasEarlier || conv.loadingEarlier) return state;
			const ticket = action.ticket ?? (conv.earlierQueue?.at(-1) ?? 0) + 1;
			return { ...state, conv: { ...conv, loadingEarlier: true, earlierQueue: [...(conv.earlierQueue ?? []), ticket] } };
		}
		case "earlier_failed": {
			const conv = state.conv;
			if (!conv || conv.id !== action.conversationId) return state;
			const queue = conv.earlierQueue ?? [];
			if (!queue.includes(action.ticket)) {
				const dropped = Math.max(0, (conv.droppedEarlier ?? 0) - 1);
				return dropped === (conv.droppedEarlier ?? 0) ? state : { ...state, conv: { ...conv, droppedEarlier: dropped } };
			}
			const nextQueue = queue.filter((t) => t !== action.ticket);
			return { ...state, conv: { ...conv, earlierQueue: nextQueue, loadingEarlier: nextQueue.length > 0 } };
		}
		case "jump": {
			const conv = state.conv;
			if (!conv) return state;
			const jumpTo = action.itemId === undefined ? undefined : { itemId: action.itemId, n: (conv.jumpTo?.n ?? 0) + 1 };
			const inFlight = conv.aroundQueue?.length ?? 0;
			const clearAround = action.itemId !== undefined && inFlight > 0;
			return {
				...state,
				conv: {
					...conv,
					jumpTo,
					...(clearAround ? { aroundQueue: [], droppedAround: (conv.droppedAround ?? 0) + inFlight } : {}),
				},
			};
		}
		case "around_requested": {
			const conv = state.conv;
			if (!conv || conv.id !== action.conversationId) return state;
			const jumpTo = { itemId: action.itemId, n: (conv.jumpTo?.n ?? 0) + 1 };
			const aroundQueue = [...(conv.aroundQueue ?? []), { seq: action.seq, itemId: action.itemId }];
			return { ...state, conv: { ...conv, jumpTo, aroundQueue } };
		}
		case "around_failed": {
			const conv = state.conv;
			if (!conv || conv.id !== action.conversationId) return state;
			const queue = conv.aroundQueue ?? [];
			if (!queue.some((q) => q.seq === action.seq)) {
				const dropped = Math.max(0, (conv.droppedAround ?? 0) - 1);
				return dropped === (conv.droppedAround ?? 0) ? state : { ...state, conv: { ...conv, droppedAround: dropped } };
			}
			const nextQueue = queue.filter((q) => q.seq !== action.seq);
			return {
				...state,
				conv: {
					...conv,
					aroundQueue: nextQueue,
					...(nextQueue.length === 0 ? { jumpTo: undefined } : {}),
				},
			};
		}
		case "restick": {
			const conv = state.conv;
			if (!conv) return state;
			return { ...state, conv: { ...conv, jumpTo: undefined, restickSeq: (conv.restickSeq ?? 0) + 1 } };
		}
		case "drop_paged_window": {
			// A fresh not-loaded chat with a new epoch: an in-flight `earlier`/`items` frame is ignored until the next snapshot,
			// and an offline reload waits on the loading state instead of remounting on the old (possibly crashing) items.
			const conv = state.conv;
			if (!conv) return state;
			return { ...state, conv: { ...newConv(conv.id), epoch: conv.epoch + 1 } };
		}
		case "reveal_approval": {
			const conv = state.conv;
			if (!conv) return state;
			return { ...state, conv: { ...conv, jumpTo: undefined, revealSeq: (conv.revealSeq ?? 0) + 1 } };
		}
	}
}

export type ConvFrame = Extract<ServerFrame, { type: "snapshot" | "episodes" | "items" | "earlier" | "live" }>;

export function applyConvFrame(state: AppState, frame: ConvFrame): AppState {
	switch (frame.type) {
		case "snapshot": {
			const conv = state.conv;
			if (!conv || conv.id !== frame.conversationId) return state;
			const items = fresh(frame.items, new Set());
			// A re-snapshot (reconnect) brings the latest page only. When it starts on an item inside the list after older pages
			// were paged in, those older items stay: the reader keeps their place and the first index never moves up on a
			// mounted list. Starting on the list's first item it just replaces the rest. Anything else (a window that does not
			// join the loaded items, or returning from a detached one) replaces the list and remounts it.
			const at = items[0] === undefined || conv.detached ? -1 : conv.items.findIndex((i) => i.id === items[0]!.id);
			const kept = conv.prependedRows > 0 && at > 0 ? conv.items.slice(0, at) : [];
			const all = [...kept, ...items];
			const remount = conv.loaded && at !== 0 && kept.length === 0;
			return {
				...state,
				conv: {
					...conv,
					items: all,
					ids: new Set(all.map((i) => i.id)),
					hasEarlier: kept.length > 0 ? conv.hasEarlier : frame.hasEarlier,
					earlierBefore: kept.length > 0 ? conv.earlierBefore : undefined,
					live: frame.live,
					loaded: true,
					loadingEarlier: false,
					prependedRows: remount ? 0 : conv.prependedRows,
					epoch: remount ? conv.epoch + 1 : conv.epoch,
					episodes: frame.episodes ?? [],
					jumpTo: undefined,
					detached: false,
					aroundQueue: [],
					droppedAround: (conv.droppedAround ?? 0) + (conv.aroundQueue?.length ?? 0),
					earlierQueue: [],
					droppedEarlier: (conv.droppedEarlier ?? 0) + (conv.earlierQueue?.length ?? 0),
				},
			};
		}
		case "episodes": {
			const conv = state.conv;
			if (!conv || conv.id !== frame.conversationId) return state;
			return { ...state, conv: { ...conv, episodes: frame.episodes } };
		}
		case "items": {
			const conv = state.conv;
			// A window around an older episode does not reach the latest: new items would land after a gap (the snapshot that
			// "back to latest" asks for brings them).
			if (!conv || conv.id !== frame.conversationId || !conv.loaded || conv.detached) return state;
			const add = fresh(frame.items, conv.ids);
			if (add.length === 0) return state;
			const ids = new Set(conv.ids);
			for (const i of add) ids.add(i.id);
			return {
				...state,
				conv: { ...conv, items: [...conv.items, ...add], ids },
			};
		}
		case "earlier": {
			const conv = state.conv;
			if (!conv || conv.id !== frame.conversationId || !conv.loaded) return state;
			if (frame.around === true) {
				if ((conv.droppedAround ?? 0) > 0) {
					return { ...state, conv: { ...conv, droppedAround: (conv.droppedAround ?? 0) - 1 } };
				}
				const queue = conv.aroundQueue ?? [];
				// Ignore stale `around` responses when a later snapshot or in-place jump already cancelled pending requests.
				if (queue.length === 0 && conv.jumpTo === undefined) return state;
				if (queue.length > 1) {
					return { ...state, conv: { ...conv, aroundQueue: queue.slice(1) } };
				}
				// A window around a jump target replaces the list: the list remounts anchored on the target (no jump from the bottom).
				const items = fresh(frame.items, new Set());
				if (items.length === 0) {
					return { ...state, conv: { ...conv, loadingEarlier: false, aroundQueue: [], jumpTo: undefined } };
				}
				const ids = new Set(items.map((i) => i.id));
				const desiredId = queue[0]?.itemId ?? conv.jumpTo?.itemId;
				const n = conv.jumpTo?.n ?? 1;
				// The target is the episode's first entry, or the first item after it when the window does not show that one.
				const want = desiredId !== undefined ? (ids.has(desiredId) ? desiredId : items.find((i) => Number(i.id) >= Number(desiredId))?.id) : undefined;
				const target = want !== undefined ? { itemId: want, n, mount: true } : undefined;
				const last = conv.items[conv.items.length - 1];
				return {
					...state,
					conv: {
						...conv,
						items,
						ids,
						hasEarlier: frame.hasEarlier,
						earlierBefore: undefined,
						loadingEarlier: false,
						prependedRows: 0,
						epoch: conv.epoch + 1,
						jumpTo: target,
						detached: conv.detached === true || (last !== undefined && !ids.has(last.id)),
						aroundQueue: [],
						earlierQueue: [],
						droppedEarlier: (conv.droppedEarlier ?? 0) + (conv.earlierQueue?.length ?? 0),
					},
				};
			}
			if ((conv.droppedEarlier ?? 0) > 0) {
				return { ...state, conv: { ...conv, droppedEarlier: (conv.droppedEarlier ?? 0) - 1 } };
			}
			// An answer to a load the list no longer waits for (a jump replaced the window meanwhile) would prepend out of order.
			if (!conv.loadingEarlier) return state;
			const nextEarlierQueue = (conv.earlierQueue ?? []).slice(1);
			const add = fresh(frame.items, conv.ids);
			const ids = new Set(conv.ids);
			for (const i of add) ids.add(i.id);
			const items = [...add, ...conv.items];
			// Rows the page added: never negative (a call or result only ever adds or merges into a row), and exactly the rows
			// above the old first one (a merge that reorders rows below it does not count twice).
			const rows = add.length === 0 ? 0 : committedRowCount(items) - committedRowCount(conv.items);
			return {
				...state,
				conv: {
					...conv,
					items,
					ids,
					prependedRows: conv.prependedRows + rows,
					// A page cut short with no items (`beforeId`) also leaves the list at the top: ask again from its cursor.
					emptyPages: (add.length > 0 && rows === 0 && frame.hasEarlier) || (frame.items.length === 0 && frame.hasEarlier && frame.beforeId !== undefined) ? conv.emptyPages + 1 : conv.emptyPages,
					earlierBefore: frame.items.length === 0 ? frame.beforeId : undefined,
					hasEarlier: frame.hasEarlier,
					loadingEarlier: nextEarlierQueue.length > 0,
					earlierQueue: nextEarlierQueue,
				},
			};
		}
		case "live": {
			const conv = state.conv;
			if (!conv || conv.id !== frame.conversationId) return state;
			return { ...state, conv: { ...conv, live: frame.live } };
		}
	}
}
