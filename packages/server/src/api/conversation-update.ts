/**
 * Rename, archive/restore, change the visibility or the model of a conversation (the `conversation_update` frame): admins and the
 * members who own the chat. Not an owner-only frame, so it lives apart from src/api/settings-api.ts.
 */
import { type ConversationVisibility, mayChangeChatModel, type ModelPick, type ModelThinkingLevel, type UserRole } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { seesWholeHome } from "../auth/household.ts";
import { canAccessConversation, type ConversationMeta, ConversationMetaDoc, isPrimaryConversation } from "../harness/docs.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import { setChatModel } from "../models/chat-model.ts";
import { ModelError } from "../models/providers.ts";
import { firstBusy } from "./conversation-delete.ts";
import { SettingsApiError } from "./settings-api.ts";

/**
 * An admin may change any; anyone else only a
 * chat they own (and can open; a household chat never for a restricted or room-limited account). Archive checks come
 * first, so a refused archive changes nothing. Visibility is fixed once the chat has an entry, in both directions: turns
 * written for the household never land in a private (admin-tool) context, nor private ones in front of the household.
 * The model is narrower than the rest: see `mayChangeChatModel`.
 * A primary chat (Main, a member's Home) is never archived nor shared: its folded episodes are its owner's own.
 */
export async function updateConversation(
	runtime: AgentRuntime,
	frame: { conversationId: unknown; title?: unknown; archived?: unknown; locked?: unknown; visibility?: unknown; model?: ModelPick | null; thinking?: ModelThinkingLevel | null },
	actor: { userId: number; role: UserRole; allowedAreas?: readonly string[] },
): Promise<void> {
	const id = String(frame.conversationId ?? "");
	const list = await runtime.listConversations();
	const summary = list.find((c) => c.id === id);
	const meta = summary === undefined ? undefined : await runtime.harness.snapshot(ConversationMetaDoc, Number(id) as ConversationId, BACKGROUND_CONTEXT);
	const household = seesWholeHome(actor);
	if (summary === undefined || !canAccessConversation(meta, actor) || (meta?.visibility === "household" && !household)) throw new SettingsApiError(`unknown conversation ${id}`);
	if (frame.visibility === "household" && !household) throw new SettingsApiError("this account can't share chats with the household");
	if (frame.locked !== undefined) {
		// Only a chat that can be deleted at all, and only its own person (admins included).
		if (id === String(runtime.rootId) || isPrimaryConversation(meta) || summary.kind !== "chat") throw new SettingsApiError("a primary chat or a sub-agent can't be locked: it can't be deleted anyway");
		if (meta?.ownerUserId !== actor.userId) throw new SettingsApiError("only the person who started this chat can lock or unlock it");
	}
	if (actor.role !== "admin" && meta?.ownerUserId !== actor.userId) throw new SettingsApiError("only the person who started this chat (or an admin) can change it");
	if (frame.title !== undefined && typeof frame.title !== "string") throw new SettingsApiError("title must be a string");
	if (frame.archived !== undefined && typeof frame.archived !== "boolean") throw new SettingsApiError("archived must be true or false");
	if (frame.locked !== undefined && typeof frame.locked !== "boolean") throw new SettingsApiError("locked must be true or false");
	if (frame.visibility !== undefined && frame.visibility !== "private" && frame.visibility !== "household") throw new SettingsApiError("visibility must be private or household");
	const picksModel = frame.model !== undefined || frame.thinking !== undefined;
	if (frame.title === undefined && frame.archived === undefined && frame.locked === undefined && frame.visibility === undefined && !picksModel) throw new SettingsApiError("nothing to change");
	if (picksModel && !mayChangeChatModel(summary, actor)) {
		throw new SettingsApiError(summary.visibility === "household" ? "Only an admin can change this." : "you can't change the model of this chat");
	}
	if (id !== String(runtime.rootId) && isPrimaryConversation(meta) && (frame.archived === true || frame.visibility === "household")) throw new SettingsApiError("your primary Home chat can't be archived or shared with the household");
	if (frame.visibility !== undefined && (summary.kind !== "chat" || id === String(runtime.rootId))) throw new SettingsApiError("only a chat other than Main can be shared with the household");
	if (typeof frame.archived === "boolean") {
		if (summary.kind === "subagent") throw new SettingsApiError("a sub-agent conversation is archived and restored with the conversation that started it");
		if (frame.archived) {
			if (id === String(runtime.rootId)) throw new SettingsApiError("Main can't be archived: it is the owner's primary chat");
			const group = [summary, ...list.filter((c) => c.parentId === id)];
			const busy = firstBusy(runtime, group);
			if (busy !== undefined) {
				const who = busy.conversation.id === id ? "This conversation" : `Its sub-agent “${busy.conversation.title}”`;
				if (busy.reason === "approval") throw new SettingsApiError(`${who} has a pending approval: answer it first, then archive.`);
				if (busy.reason === "running") throw new SettingsApiError(`${who} is running: stop it or let it finish, then archive.`);
				throw new SettingsApiError(`${who} has a live browser session: stop the browser first, then archive.`);
			}
		}
	}
	if (frame.visibility !== undefined && frame.visibility !== (meta?.visibility ?? "private")) {
		const conversation = await runtime.conversation(id);
		const committed = conversation === undefined ? undefined : await conversation.entries({}, 1, undefined, BACKGROUND_CONTEXT);
		if (committed === undefined || committed.items.length > 0) {
			throw new SettingsApiError(frame.visibility === "household" ? "only an empty chat can be shared with the household; start a new household chat instead" : "a household chat with messages stays shared; start a new private chat instead");
		}
	}
	if (picksModel) await pickModel(runtime, id, meta, frame);
	if (typeof frame.title === "string") runtime.conversationPrefs.rename(id, frame.title);
	if (typeof frame.archived === "boolean") runtime.conversationPrefs.setArchived(id, frame.archived);
	if (typeof frame.locked === "boolean") runtime.conversationPrefs.setLocked(id, frame.locked);
	if (frame.visibility !== undefined) {
		const visibility: ConversationVisibility = frame.visibility;
		await runtime.harness.commit(async (tx) => {
			const draft = await tx.doc(ConversationMetaDoc, Number(id) as ConversationId);
			draft.visibility = visibility;
			for (const child of list.filter((c) => c.parentId === id)) (await tx.doc(ConversationMetaDoc, Number(child.id) as ConversationId)).visibility = visibility;
		}, BACKGROUND_CONTEXT);
		await runtime.syncConversationTools(id);
	}
}

async function pickModel(runtime: AgentRuntime, id: string, meta: ConversationMeta | undefined, pick: { model?: ModelPick | null; thinking?: ModelThinkingLevel | null }): Promise<void> {
	const conversation = await runtime.conversation(id);
	if (conversation === undefined) throw new SettingsApiError(`unknown conversation ${id}`);
	try {
		await setChatModel(runtime.modelSetup, conversation, meta, pick, BACKGROUND_CONTEXT);
	} catch (error) {
		throw error instanceof ModelError ? new SettingsApiError(error.message) : error;
	}
}
