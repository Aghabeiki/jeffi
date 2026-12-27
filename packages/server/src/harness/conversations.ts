/**
 * Scanning and summarizing conversations from pi-durable storage (`AgentRuntime.listConversations`).
 */
import { type ConversationSummary, endedInFault } from "@jeffi/shared/protocol";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, type ConversationRecord, type Harness, LiveDoc } from "@earendil-works/pi-durable";
import type { ApprovalRegistry } from "../approvals/registry.ts";
import type { ConversationPrefs } from "./conversation-prefs.ts";
import { ConversationMetaDoc, isPrimaryConversation } from "./docs.ts";

/** Every conversation record, page by page; with a `cap`, it stops after the page that reaches that many records. */
export async function scanAllConversations(harness: Harness, context: Context, cap = Number.POSITIVE_INFINITY): Promise<ConversationRecord[]> {
	const records: ConversationRecord[] = [];
	let cursor: unknown;
	do {
		const page = await harness.commit((tx) => tx.scanConversations({}, 200, cursor as never), context);
		records.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined && records.length < cap);
	return records;
}

export async function listConversationSummaries(
	deps: {
		harness: Harness;
		rootId: ConversationId;
		approvals: ApprovalRegistry;
		conversationPrefs?: ConversationPrefs;
		isConversationDeleted: (id: number) => boolean;
	},
	context: Context,
): Promise<ConversationSummary[]> {
	const records = await scanAllConversations(deps.harness, context, 5000);

	const summaries: ConversationSummary[] = [];
	for (const record of records) {
		if (deps.isConversationDeleted(record.id as number)) continue; // deleted, but pi-durable still holds it in memory
		const meta = await deps.harness.snapshot(ConversationMetaDoc, record.id, context);
		if (meta?.archived === true) continue; // hidden (rotated Assist chats)
		const live = await deps.harness.snapshot(LiveDoc, record.id, context);
		const approvals = deps.approvals.list(String(record.id));
		const status: ConversationSummary["status"] =
			approvals.length > 0
				? "waiting_approval"
				: live?.run !== undefined
					? "running"
					: live?.runFailure !== undefined && endedInFault(live.runFailure.reason)
						? "failed"
						: "idle";
		const kind = meta?.kind ?? (record.owner !== undefined ? "subagent" : "chat");
		// The owner's rename and archive (the server's own store, never pi-durable rows).
		const pref = deps.conversationPrefs?.get(String(record.id));
		summaries.push({
			id: String(record.id),
			kind,
			title: pref?.title || meta?.title || (record.id === deps.rootId ? "Main" : `Conversation ${record.id}`),
			status,
			updatedAt: meta?.updatedAt ?? 0,
			...(record.owner !== undefined ? { parentId: String(record.owner.conversationId) } : {}),
			...(meta?.ownerUserId === undefined ? {} : { ownerUserId: meta.ownerUserId }),
			...(meta?.visibility === undefined ? {} : { visibility: meta.visibility }),
			...(meta?.ownModel === undefined ? {} : { ownModel: meta.ownModel }),
			...(meta?.ownThinking === undefined ? {} : { ownThinking: meta.ownThinking }),
			...(isPrimaryConversation(meta) ? { isPrimary: true } : {}),
			...(meta?.source === "assist" ? { voice: true } : {}),
			...(pref?.title ? { renamed: true } : {}),
			...(pref?.archivedAt !== undefined ? { archived: true, archivedAt: pref.archivedAt } : {}),
			...(pref?.lockedAt !== undefined ? { locked: true } : {}),
		});
	}

	// Sub-agents follow their parent's archive state.
	const archivedIds = new Map(summaries.filter((s) => s.archived).map((s) => [s.id, s.archivedAt]));
	for (const s of summaries) {
		if (s.parentId !== undefined && !s.archived && archivedIds.has(s.parentId)) {
			Object.assign(s, { archived: true, archivedAt: archivedIds.get(s.parentId) });
		}
	}
	return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
}
