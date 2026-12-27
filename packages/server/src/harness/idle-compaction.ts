/**
 * Idle compaction of the chats that are not primary (Main and Home are folded into episodes instead): a chat that has
 * filled much of its room and has had no run for a while is compacted before anyone waits for it. Only chats with a run
 * since the server started are considered (`onRunEnd` notes them in memory), and each gets one attempt per such run,
 * successful or not. Settings → General turns it off and sets the size and the idle time, read at every check.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { type ConversationId, DEFAULT_COMPACTION_POLICY, defineExtension, type Extension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { nextRequestTokens } from "../api/mapping.ts";
import { GENERAL_SECTION } from "../config/general.ts";
import { compactionFor } from "../models/providers.ts";
import { ConversationMetaDoc, isPrimaryConversation } from "./docs.ts";
import { chatIsIdle } from "./episodes.ts";
import type { AgentRuntime } from "./runtime.ts";

export type IdleCompactionRuntime = Pick<AgentRuntime, "harness" | "conversation" | "approvals" | "conversationPrefs" | "settings" | "modelSetup">;

export class IdleCompaction {
	/** Per chat: when its last run ended. */
	readonly #ended = new Map<ConversationId, number>();
	#runtime: IdleCompactionRuntime | undefined;
	#now: () => number = Date.now;
	#sweeping = false;

	/** Install before the gate. */
	readonly extension: Extension = defineExtension({
		name: "jeffi-idle-compaction",
		hooks: [hook(GenerationTask, { onRunEnd: (_end, api) => void this.#ended.set(api.conversationId, api.now()) })],
	});

	/** Check every `intervalMs` (default 60 s) until the returned function is called. */
	start(runtime: IdleCompactionRuntime, now: () => number = Date.now, intervalMs = 60_000): () => void {
		this.#runtime = runtime;
		this.#now = now;
		const timer = setInterval(() => void this.tick(), intervalMs);
		timer.unref();
		return () => {
			clearInterval(timer);
			this.#runtime = undefined;
		};
	}

	/** Compact the chats that are due, one at a time: the next starts when the previous compaction has ended. */
	async tick(): Promise<void> {
		if (this.#sweeping) return;
		this.#sweeping = true;
		try {
			for (const id of [...this.#ended.keys()]) {
				await this.#compactIfDue(id).catch((error) => console.warn(`[jeffi] idle compaction of chat ${id} failed:`, error));
			}
		} finally {
			this.#sweeping = false;
		}
	}

	async #compactIfDue(id: ConversationId): Promise<void> {
		const runtime = this.#runtime;
		const endedAt = this.#ended.get(id);
		if (runtime === undefined || endedAt === undefined) return;
		const settings = runtime.settings.value(GENERAL_SECTION);
		if (!settings.compactIdle || this.#now() - endedAt < settings.compactIdleMinutes * 60_000) return;
		const conversation = await runtime.conversation(id);
		const meta = conversation === undefined ? undefined : await runtime.harness.snapshot(ConversationMetaDoc, id, BACKGROUND_CONTEXT);
		// Deleted, or never to be compacted here.
		if (conversation === undefined || meta === undefined || meta.kind !== "chat" || meta.archived === true || isPrimaryConversation(meta)) {
			this.#ended.delete(id);
			return;
		}
		// The person's archive can be undone, and a busy chat ends its run later: both stay listed.
		if (runtime.conversationPrefs.get(String(id))?.archivedAt !== undefined) return;
		if (!(await chatIsIdle(runtime.harness, runtime.approvals, id))) return;
		const ref = (await conversation.agent(BACKGROUND_CONTEXT)).model;
		const window = ref === undefined ? undefined : runtime.modelSetup.models.getModel(ref.provider, ref.modelId)?.contextWindow;
		if (window === undefined || window <= 0) return;
		const { entries, messages } = await conversation.context(BACKGROUND_CONTEXT);
		// The system messages carry the prompt and the tools: no summary shrinks them, so only the room beside them counts.
		const prompt = messages.reduce((sum, message) => (message.role === "system" ? sum + estimateMessageTokens(message) : sum), 0);
		const room = window - (compactionFor(window)?.reserveTokens ?? DEFAULT_COMPACTION_POLICY.reserveTokens) - prompt;
		if (room <= 0 || (nextRequestTokens(entries) - prompt) * 100 < room * settings.compactIdlePercent) return;
		this.#ended.delete(id);
		// A failed compaction is a task outcome (`pi.live.compactionFailure`): the chat stays usable.
		await runtime.harness.waitForTask(await conversation.compact(undefined, BACKGROUND_CONTEXT), BACKGROUND_CONTEXT);
	}
}
