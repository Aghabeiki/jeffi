/**
 * Which model a chat runs. pi-durable keeps a model in each conversation's `pi.agent`, always the one in effect; a chat's
 * own pick is in its meta (`ownModel`, `ownThinking`) and absent means Default. So a change of the default reconfigures
 * the chats that have none (at boot too). A sub-agent chat keeps what it was started with. A request already in flight
 * keeps its model; the next one uses the new one. A chat's own model is never replaced, also when it cannot run.
 */
import type { ModelPick, ThinkingLevelName } from "@jeffi/shared/protocol";
import type { Context } from "@earendil-works/chord/context";
import { configure, type Conversation, type Harness, type ModelRef } from "@earendil-works/pi-durable";
import { scanAllConversations } from "../harness/conversations.ts";
import { type ConversationMeta, ConversationMetaDoc } from "../harness/docs.ts";
import type { ModelManager } from "./manager.ts";

/** A model and effort that are not the default's, as a chat (or an applet) keeps them; absent means Default. */
type OwnPick = Pick<ConversationMeta, "ownModel" | "ownThinking">;

/** A chat's model and effort: its own, else the default's. A chat's own model without an own effort uses the model's. */
export function agentModel(manager: Pick<ModelManager, "choice">, meta?: OwnPick): { model: ModelRef; thinkingLevel?: ThinkingLevelName } {
	const fallback = manager.choice;
	const { provider, modelId } = meta?.ownModel ?? fallback;
	const thinkingLevel = meta?.ownThinking ?? (meta?.ownModel ? undefined : fallback.thinking);
	return { model: { provider, modelId }, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) };
}

function change(manager: ModelManager, meta: ConversationMeta) {
	const { model, thinkingLevel } = agentModel(manager, meta);
	return { model, thinkingLevel: thinkingLevel ?? null };
}

/** The own pick after a change of it (null: back to Default), checked. Throws ModelError. */
export async function pickOwnModel(manager: Pick<ModelManager, "choice" | "checkChoice">, current: OwnPick | undefined, pick: { model?: ModelPick | null; thinking?: ThinkingLevelName | null }): Promise<OwnPick> {
	let ownModel = pick.model === null ? undefined : current?.ownModel;
	const ownThinking = pick.thinking === undefined ? current?.ownThinking : (pick.thinking ?? undefined);
	if (pick.model || pick.thinking) {
		const { provider, modelId } = pick.model ?? ownModel ?? manager.choice;
		const { name } = await manager.checkChoice({ provider, modelId, ...(ownThinking ? { thinking: ownThinking } : {}) });
		if (pick.model) ownModel = { provider, modelId, name };
	}
	return { ...(ownModel ? { ownModel } : {}), ...(ownThinking ? { ownThinking } : {}) };
}

/** Change a chat's own pick and what it runs, in one commit. Throws ModelError. */
export async function setChatModel(manager: ModelManager, conversation: Conversation, current: OwnPick | undefined, pick: Parameters<typeof pickOwnModel>[2], context: Context): Promise<void> {
	const { ownModel, ownThinking } = await pickOwnModel(manager, current, pick);
	await conversation.commit(async (tx) => {
		const meta = await tx.doc(ConversationMetaDoc, conversation.id);
		if (ownModel) meta.ownModel = ownModel;
		else delete meta.ownModel;
		if (ownThinking) meta.ownThinking = ownThinking;
		else delete meta.ownThinking;
		await configure(tx, conversation.id, change(manager, meta));
	}, context);
}

/** Bring every chat in step with the default; call after it changed. */
export async function followDefaultModel(harness: Harness, manager: ModelManager, context: Context, isConversationDeleted: (id: number) => boolean): Promise<void> {
	for (const record of await scanAllConversations(harness, context, 20_000)) {
		// A sub-agent's conversation is owned by its call; one being removed is left alone.
		if (record.owner !== undefined || isConversationDeleted(record.id as number)) continue;
		// One conversation that cannot be configured (gone, closed) must not stop the others, nor the daemon's start.
		try {
			await harness.commit(async (tx) => {
				const meta = await tx.doc(ConversationMetaDoc, record.id);
				if (meta.kind !== "chat" || meta.archived === true) return;
				await configure(tx, record.id, change(manager, meta));
			}, context);
		} catch (error) {
			console.warn(`[models] conversation ${String(record.id)} keeps its model: ${(error as Error).message}`);
		}
	}
}
