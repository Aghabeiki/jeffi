/**
 * Transcript paging (`load_earlier`): one page of a conversation's older entries, or a window around an episode's pin.
 */
import type { ServerFrame } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Cursor, EntryRecord } from "@earendil-works/pi-durable";
import type { AgentRuntime } from "../harness/runtime.ts";
import { type AuthorLookup, type CallIndex, entriesToItems } from "./mapping.ts";

function parseEntryCursor(raw: unknown): number {
	if (typeof raw === "number") return Number.isSafeInteger(raw) ? raw : NaN;
	if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
		const parsed = Number(raw.trim());
		return Number.isSafeInteger(parsed) ? parsed : NaN;
	}
	return NaN;
}

/** An episode window holds at most this many entries of the episode itself, and reads at most this many past it to reach its closing fold divider. */
const MAX_EPISODE_BODY = 400, MAX_EPISODE_TAIL = 200, EPISODE_TAIL_PAGE = 12;
/** A page of older entries that renders nothing (hidden kinds) is followed by older ones: at most this many reads per request, then the reply carries the cursor to go on from. */
const MAX_EMPTY_PAGES = 20;

/**
 * The newer half of an episode window. `end` (the frame's `endId`) is one past the episode's last entry, and entry ids
 * are shared with other records: the episode body is read by entry range, not by count, then the entries from `end` on up
 * to the closing divider (`pi.reset`), whatever sits between. A longer episode is cut inside its body; the divider still closes the window.
 */
async function episodeNewer(conversation: Conversation, around: number, end: number, half: number) {
	const ctx = BACKGROUND_CONTEXT;
	if (!(end > around + 1)) return (await conversation.entries({ minEntryId: (around + 1) as never, order: "ascending" }, half, undefined, ctx)).items;
	const body = await conversation.entries({ minEntryId: (around + 1) as never, maxEntryId: (end - 1) as never, order: "ascending" }, MAX_EPISODE_BODY, undefined, ctx);
	const tail: EntryRecord[] = [];
	for (let cursor: Cursor | undefined, more = true; more && tail.length < MAX_EPISODE_TAIL; ) {
		const page = await conversation.entries({ minEntryId: end as never, order: "ascending" }, EPISODE_TAIL_PAGE, cursor, ctx);
		const closing = page.items.findIndex((entry) => entry.kind === "pi.reset");
		tail.push(...(closing < 0 ? page.items : page.items.slice(0, closing + 1)));
		cursor = page.next;
		more = closing < 0 && cursor !== undefined;
	}
	return [...body.items, ...tail];
}

/**
 * One page of a conversation's older entries (`load_earlier`), or with `aroundId` (an episode's minimap pin) a window
 * around that entry: entry ids are sparse (shared with other records), so the older and newer halves are two queries.
 */
export async function loadEarlier(
	runtime: AgentRuntime,
	conversation: Conversation,
	frame: { beforeId?: unknown; aroundId?: unknown; endId?: unknown; limit?: number },
	calls: CallIndex,
	/** Set for a household conversation (`authorsFor`): each person's message names its sender. */
	authors?: AuthorLookup,
): Promise<ServerFrame> {
	const conversationId = String(conversation.id);
	const rawLimit = typeof frame.limit === "number" && Number.isFinite(frame.limit) ? frame.limit : 50;
	const limit = Math.min(Math.max(Math.trunc(rawLimit), 1), 200);
	const around = parseEntryCursor(frame.aroundId);
	if (Number.isSafeInteger(around) && around > 0) {
		const half = Math.max(1, Math.ceil(limit / 2));
		const older = await conversation.entries({ maxEntryId: around as never, order: "descending" }, half, undefined, BACKGROUND_CONTEXT);
		const newer = await episodeNewer(conversation, around, parseEntryCursor(frame.endId), Math.max(1, limit - half));
		const items = entriesToItems([...[...older.items].reverse(), ...newer], calls, runtime.guard, authors);
		return { type: "earlier", conversationId, items, hasEarlier: older.next !== undefined, around: true };
	}
	if (frame.aroundId !== undefined) return { type: "earlier", conversationId, items: [], hasEarlier: false, around: true };
	let before = parseEntryCursor(frame.beforeId);
	// A page whose entries all render nothing would leave the client's cursor (its oldest item) where it was: keep reading
	// older entries, so `beforeId` of the next request always moves, up to a bound.
	for (let reads = 0; reads < MAX_EMPTY_PAGES; reads++) {
		if (!Number.isSafeInteger(before) || before <= 1) return { type: "earlier", conversationId, items: [], hasEarlier: false };
		const page = await conversation.entries({ maxEntryId: (before - 1) as never, order: "descending" }, limit, undefined, BACKGROUND_CONTEXT);
		const items = entriesToItems([...page.items].reverse(), calls, runtime.guard, authors);
		const hasEarlier = page.next !== undefined;
		const oldest = page.items.at(-1);
		if (items.length > 0 || !hasEarlier || oldest === undefined) return { type: "earlier", conversationId, items, hasEarlier };
		before = Number(oldest.id);
	}
	// The bound is hit with older entries still there: no items, but `beforeId` (the oldest entry read) tells the client where to go on.
	return { type: "earlier", conversationId, items: [], hasEarlier: true, beforeId: String(before) };
}
