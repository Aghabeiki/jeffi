/** The run a tool call belongs to: the user message that started it, and who sent it (read from that entry). */
import type { Context } from "@earendil-works/chord/context";
import { type EntryId, type HookApi, LiveDoc, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { ConversationMetaDoc, type RunRef } from "../harness/docs.ts";
import { CALL_MEMO } from "./call-context.ts";

/** The user-message entry kind (api/mapping.ts USER_ENTRY_KIND; not imported: mapping imports the gate). */
const USER_ENTRY = "jeffi.user";

/** What a stored entry or memo holds. 1.x also wrote `voice`, for the speech of a linked person too. */
type StoredRun = { entry?: number; userId?: number; voice?: boolean; satelliteAreaId?: string };

/**
 * The stored run as it counts now. A spoken run is a room speaker's: it has a room and never a person. One 1.x stored
 * for a linked person has no room, so it gets the empty one, which holds nothing: it must never count as the admin.
 */
function runRef(entry: number, stored: StoredRun | undefined): RunRef {
	const area = typeof stored?.satelliteAreaId === "string" ? stored.satelliteAreaId : undefined;
	if (area !== undefined || stored?.voice === true) return { entry, satelliteAreaId: area ?? "" };
	return { entry, ...(typeof stored?.userId === "number" ? { userId: stored.userId } : {}) };
}

const refOf = (entry: { id: unknown; kind: string; data?: unknown }): RunRef | undefined =>
	entry.kind !== USER_ENTRY && entry.kind !== "pi.user" ? undefined : runRef(entry.id as number, entry.data as StoredRun | undefined);

/**
 * Whose run it is, the one answer: the user message `first` (`LiveRun.first`) names, else the newest user message. A run
 * can lack one (a `continue` with no failed run before it), and `first` can name an entry that is no message.
 */
export async function runRefFrom(source: Pick<HookApi, "entries">, first: EntryId | undefined, context: Context): Promise<RunRef> {
	if (first !== undefined) {
		const page = await source.entries({ minEntryId: first, maxEntryId: first }, 1, undefined, context);
		const ref = page.items[0] === undefined ? undefined : refOf(page.items[0]);
		if (ref !== undefined) return ref;
	}
	let cursor: Parameters<HookApi["entries"]>[2];
	for (let page = 0; page < 20; page++) {
		const result = await source.entries({ order: "descending" }, 50, cursor, context);
		for (const entry of result.items) {
			const ref = refOf(entry);
			if (ref !== undefined) return ref;
		}
		if (result.next === undefined) break;
		cursor = result.next;
	}
	return { entry: 0 };
}

/** The run already memoized for a call (by the gate), or undefined. Every reader of that memo goes through here. */
export async function memoizedRun(api: Partial<Pick<HookApi, "memo">> | undefined, context: Context): Promise<RunRef | undefined> {
	const kept = await api?.memo?.<StoredRun>(CALL_MEMO.run, context);
	return kept === undefined ? undefined : runRef(kept.entry ?? 0, kept);
}

/**
 * The run a call belongs to (memoized per call): the user message that started it, so a steer or follow-up placed into
 * a running run does not start a new one.
 */
export async function runOf(api: HookApi, context: Context): Promise<RunRef> {
	const known = await memoizedRun(api, context);
	if (known !== undefined) return known;
	const first = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.first;
	return api.memo<RunRef>(CALL_MEMO.run, await runRefFrom(api, first, context), context);
}

/**
 * Whether a call comes from an admin's own typed chat, as far as a running tool can see: what one checks again after the
 * guard. `role`: of the enabled account behind the run's user.
 */
export async function inOwnAdminChat(api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, context: Context, run: RunRef | undefined, role: string | undefined): Promise<boolean> {
	const meta = await api.snapshot(ConversationMetaDoc, api.conversationId, context);
	return meta?.origin === "interactive" && meta.kind !== "subagent" && meta.visibility !== "household" && run?.satelliteAreaId === undefined && role === "admin";
}

/** The run's person or room as `GuardInput` expects them. */
export function runActorFields(run: RunRef): { userId?: number; satelliteAreaId?: string } {
	return {
		...(run.userId === undefined ? {} : { userId: run.userId }),
		...(run.satelliteAreaId === undefined ? {} : { satelliteAreaId: run.satelliteAreaId }),
	};
}
