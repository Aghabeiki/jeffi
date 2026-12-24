/**
 * The conversations the runtime opens before anything else: Main (the root, the admins' primary timeline), created or
 * repaired at every start, and the meta a task-owned sub-agent conversation inherits when it is created.
 */
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, ConversationRecord, Harness, Tx } from "@earendil-works/pi-durable";
import { agentModel, followDefaultModel } from "../models/chat-model.ts";
import type { ModelManager } from "../models/manager.ts";
import { ConversationMetaDoc, writeMeta } from "./docs.ts";

export interface MainConversationDeps {
	harness: Harness;
	modelSetup: ModelManager;
	maxTurns: number;
	/** The tombstone set of deleted conversations. */
	deleted: ReadonlySet<number>;
	context: Context;
}

/** Open Main, move the chats that follow a changed default model, and repair a missing or old meta. */
export async function openMainConversation(deps: MainConversationDeps) {
	const { harness, modelSetup, context } = deps;
	const now = Date.now();
	const root = await harness.root(context, {
		agent: { ...agentModel(modelSetup), maxTurns: deps.maxTurns },
		init: async (tx, id) => {
			writeMeta(await tx.doc(ConversationMetaDoc, id), { kind: "chat", title: "Main", origin: "interactive", createdAt: now, updatedAt: now, source: "owner", slot: "primary" });
		},
	});
	// Follow the default model (Settings → Models) when it changed since the last run.
	await followDefaultModel(harness, modelSetup, context, (id) => deps.deleted.has(id));
	const meta = await harness.snapshot(ConversationMetaDoc, root.id, context);
	// Repair a missing meta, and stamp Main as the admins' primary timeline (databases from before episodic folding).
	if (meta === undefined || meta.createdAt === 0 || meta.slot !== "primary") {
		await root.commit(async (tx) => {
			const draft = await tx.doc(ConversationMetaDoc, root.id);
			if (draft.createdAt === 0) writeMeta(draft, { kind: "chat", title: "Main", origin: "interactive", createdAt: now, updatedAt: now, source: "owner" });
			draft.slot = "primary";
		}, context);
	}
	return root;
}

/** A task-owned (subagent) conversation inherits its owner conversation's origin. */
export async function inheritMeta(tx: Tx, conversation: ConversationRecord): Promise<void> {
	if (conversation.owner === undefined || conversation.parent !== undefined) return;
	const parent = await tx.doc(ConversationMetaDoc, conversation.owner.conversationId);
	const now = Date.now();
	writeMeta(await tx.doc(ConversationMetaDoc, conversation.id), {
		kind: "subagent",
		title: "",
		origin: parent.createdAt === 0 ? "unattended" : parent.origin,
		createdAt: now,
		updatedAt: now,
		parentId: conversation.owner.conversationId as number,
	});
}
