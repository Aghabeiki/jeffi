/** The run a tool call belongs to: the user message that started it, and who sent it (read from that entry). */
import type { Context } from "@earendil-works/chord/context";
import { type EntryId, type HookApi, LiveDoc } from "@earendil-works/pi-durable";
import type { RunRef } from "../harness/docs.ts";
import { CALL_MEMO } from "./call-context.ts";

/** The user-message entry kind (api/mapping.ts USER_ENTRY_KIND; not imported: mapping imports the gate). */
const USER_ENTRY = "jeffi.user";

const refOf = (entry: { id: unknown; kind: string; data?: unknown }): RunRef | undefined => {
	if (entry.kind !== USER_ENTRY && entry.kind !== "pi.user") return undefined;
	const data = entry.data as { userId?: unknown; voice?: unknown; satelliteAreaId?: unknown } | undefined;
	return {
		entry: entry.id as number,
		...(typeof data?.userId === "number" ? { userId: data.userId } : {}),
		...(data?.voice === true ? { voice: true } : {}),
		...(typeof data?.satelliteAreaId === "string" ? { satelliteAreaId: data.satelliteAreaId } : {}),
	};
};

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

/**
 * The run a call belongs to (memoized per call): the user message that started it, so a steer or follow-up placed into
 * a running run does not start a new one.
 */
export async function runOf(api: HookApi, context: Context): Promise<RunRef> {
	const known = await api.memo<RunRef>(CALL_MEMO.run, context);
	if (known !== undefined) return known;
	const first = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.first;
	return api.memo<RunRef>(CALL_MEMO.run, await runRefFrom(api, first, context), context);
}

/** Actor and Assist voice flags of a run as `GuardInput` expects them (including userless / satellite-less voice turns). */
export function runActorFields(run: RunRef): { userId?: number; voice?: boolean; satelliteAreaId?: string } {
	return {
		...(run.userId === undefined ? {} : { userId: run.userId }),
		...(run.satelliteAreaId === undefined ? {} : { satelliteAreaId: run.satelliteAreaId }),
		...(run.voice === true || run.satelliteAreaId !== undefined ? { voice: true } : {}),
	};
}
