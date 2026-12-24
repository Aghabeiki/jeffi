/**
 * Settings → General → "max steps per reply" is stored in each conversation's `pi.agent.maxTurns` when it is created, so
 * a change moves the conversations that still carry the previous value (a chat the owner started, Main). One a sub-agent
 * role gave its own limit keeps it. A reply already running finishes under the limit it started with.
 */
import type { Context } from "@earendil-works/chord/context";
import { AgentDoc, type Harness } from "@earendil-works/pi-durable";
import { scanAllConversations } from "./conversations.ts";
import { ConversationMetaDoc } from "./docs.ts";

export async function followMaxTurns(harness: Harness, previous: number, next: number, context: Context, isConversationDeleted: (id: number) => boolean): Promise<number> {
	let moved = 0;
	for (const record of await scanAllConversations(harness, context)) {
		const meta = await harness.snapshot(ConversationMetaDoc, record.id, context);
		// A conversation being removed is left alone.
		if (meta?.archived === true || isConversationDeleted(record.id as number)) continue;
		const agent = await harness.snapshot(AgentDoc, record.id, context);
		if (agent?.maxTurns !== previous) continue;
		try {
			const conversation = await harness.conversation(record.id, context);
			await conversation?.configure({ maxTurns: next }, context);
			moved++;
		} catch (error) {
			console.warn(`[jeffi] conversation ${String(record.id)} keeps its step limit: ${(error as Error).message}`);
		}
	}
	return moved;
}
