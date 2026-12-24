/**
 * The curator's side of episodic folding (src/harness/episodes.ts decides when): what a curator answers, the session it
 * judged, and the atomic commit that files the episode, records the session and writes the reset marker, all in one
 * transaction that first re-checks nothing happened in the chat while the curator ran.
 */
import type { EpisodeCategory } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Conversation, type ConversationId, type EntryId, type EntryRecord, InboxDoc, LiveDoc, ResetEntry } from "@earendil-works/pi-durable";
import type { EpisodeMemoryPort } from "../memory/episodes-store.ts";
import { type ConversationMeta, ConversationMetaDoc, isPrimaryConversation, LastSessionDoc, type LastSessionState } from "./docs.ts";

export type Curation = {
	complete: boolean;
	continuesPrevious: boolean;
	keep: boolean;
	category: EpisodeCategory;
	hint: string;
	summary: string;
	subjects: string[];
};
export type Session = {
	headId: number | undefined;
	firstEntryId: number;
	lastEntryId: number;
	lastAt: number;
	tokens: number;
	transcript: string;
};
export const isModelEntry = (entry: EntryRecord) => entry.model !== undefined && entry.kind !== "pi.system";

/** What `commitFold` needs: the chat as it was judged, the verdict, and the checks of the chat's present state. */
export interface FoldCommit {
	conversation: Conversation;
	cid: ConversationId;
	id: string;
	port: EpisodeMemoryPort;
	meta: ConversationMeta;
	session: Session;
	previous: LastSessionState;
	curation: Curation;
	sealedAt: number;
	isDeleted: (cid: number) => boolean;
	approvalsOpen: () => boolean;
}

/**
 * Commit atomically: verify no run, compaction, queued input, approval, head marker (/reset) or model entry arrived
 * while the curator ran BEFORE writing to MemoryStore, LastSessionDoc and the ResetEntry marker. Undefined: the chat moved on.
 */
export async function commitFold(fold: FoldCommit): Promise<{ episodeId?: string } | undefined> {
	const { conversation, cid, id, port, meta, session, previous, curation, sealedAt, isDeleted, approvalsOpen } = fold;
	const { keep, category, hint, summary, subjects } = curation;
	const range = { firstEntryId: session.firstEntryId, lastEntryId: session.lastEntryId };
	return conversation.commit(async (tx) => {
		if (isDeleted(cid as number) || approvalsOpen()) return undefined;
		const [live, inbox, currentMeta, headMarker, newer] = await Promise.all([
			tx.doc(LiveDoc, cid),
			tx.doc(InboxDoc, cid),
			tx.doc(ConversationMetaDoc, cid),
			tx.latestHeadMarker(cid),
			tx.scanEntries({ conversationId: cid, minEntryId: (session.lastEntryId + 1) as EntryId, order: "ascending" }, 200),
		]);
		if (
			!isPrimaryConversation(currentMeta) ||
			currentMeta.ownerUserId !== meta.ownerUserId ||
			currentMeta.updatedAt !== meta.updatedAt ||
			live.run !== undefined ||
			(live.compactions?.length ?? 0) > 0 ||
			inbox.items.length > 0 ||
			(headMarker?.id as number | undefined) !== session.headId ||
			newer.items.some((e) => e.head !== undefined || isModelEntry(e))
		) {
			return undefined;
		}
		const fields = {
			ownerUserId: currentMeta.ownerUserId,
			category,
			hint,
			summary,
			subjects,
			lastEntryId: session.lastEntryId,
			now: sealedAt,
		};
		let episodeId: string | undefined;
		if (keep && curation.continuesPrevious && previous.kept === true && previous.episodeId !== undefined) {
			const prior = port.getEpisode(previous.episodeId, { conversationId: id, ownerUserId: currentMeta.ownerUserId });
			if (prior !== undefined) {
				episodeId = port.updateEpisode(prior.id, { conversationId: id, ...fields }).id;
			}
		}
		if (keep && episodeId === undefined) {
			episodeId = port.saveEpisode({ conversationId: id, firstEntryId: session.firstEntryId, ...fields }).id;
		}
		const tail: LastSessionState = {
			sealedAt,
			hint,
			category,
			...range,
			kept: keep,
			...(episodeId === undefined ? {} : { episodeId }),
		};
		const data = {
			kind: "episode_fold",
			kept: keep,
			...(episodeId === undefined ? {} : { episodeId }),
			category,
			hint,
			...(keep ? { summary } : {}),
			...range,
			sealedAt,
		};
		const draft = await tx.doc(LastSessionDoc, cid);
		for (const key of Object.keys(draft)) delete draft[key as keyof LastSessionState];
		Object.assign(draft, tail);
		await conversation.admit(tx, { type: "write", entry: { kind: ResetEntry.kind, head: "self", data } });
		return { ...(episodeId === undefined ? {} : { episodeId }) };
	}, BACKGROUND_CONTEXT);
}
