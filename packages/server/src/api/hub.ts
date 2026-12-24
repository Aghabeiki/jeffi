/**
 * One shared watch per subscribed conversation. Subscribers get a snapshot on subscribe, then `items` for newly
 * committed entries and `live` (throttled to ~100 ms, only when it changed). When the view's window skips entries a
 * subscriber never got (a burst larger than the window), they get a fresh snapshot instead. A primary chat's snapshot
 * carries its episode landmarks, and an `episodes` frame follows each fold (src/harness/episodes.ts).
 */
import type { EpisodeLandmark, ServerFrame } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, ConversationView, ConversationWatch } from "@earendil-works/pi-durable";
import { ConversationMetaDoc, isPrimaryConversation } from "../harness/docs.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import { type AuthorLookup, authorsFor, buildLive, CallIndex, entriesToItems, type HubLive } from "./mapping.ts";
import { runStarterUserIdAt } from "./frames.ts";

export interface Subscriber {
	send(frame: ServerFrame): void;
}

export const LIVE_INTERVAL_MS = 100;

export class ConversationHub {
	readonly id: string;
	readonly #runtime: AgentRuntime;
	readonly #conversation: Conversation;
	readonly #subscribers = new Set<Subscriber>();
	readonly calls = new CallIndex();
	readonly #firstSeen = new Map<string, number>();
	#watch: ConversationWatch | undefined;
	#view: ConversationView | undefined;
	#lastEntryId = 0;
	#liveJson = "";
	#liveTimer: ReturnType<typeof setTimeout> | undefined;
	#lastLiveAt = 0;
	#closed = false;
	/** Set for a primary chat: whose episodes its landmarks are. */
	#primary: { ownerUserId: number | undefined } | undefined;
	/** Set for a household chat: who sent each of its messages (the chat is empty when it is shared, so its visibility never changes later; it is read at start and with each new message). */
	#authors: AuthorLookup | undefined;
	#unwatchEpisodes: (() => unknown) | undefined;
	/** Who sent the message that started the current run, once read from storage (its entry left the view's window): one read per run. */
	#starter: { first: number; userId: number | undefined } | undefined;

	constructor(runtime: AgentRuntime, conversation: Conversation) {
		this.#runtime = runtime;
		this.#conversation = conversation;
		this.id = String(conversation.id);
	}

	get size(): number {
		return this.#subscribers.size;
	}

	async start(): Promise<void> {
		await this.#readPrimary();
		// A fold reads the meta again: a member's Home may have become primary after this hub started.
		this.#unwatchEpisodes = this.#runtime.episodes?.onChange((id) => {
			if (id === this.id && !this.#closed) void this.#readPrimary().then(() => this.pushEpisodes()).catch((error) => console.error("episode refresh failed:", error));
		});
		const watch = await this.#conversation.watch(BACKGROUND_CONTEXT);
		this.#watch = watch;
		await this.#readStarter(watch.value);
		this.#adopt(watch.value);
		watch.start(async (call) => {
			if (call.kind !== "value" || this.#closed) return;
			await this.#readStarter(call.value);
			// Visibility can change while a chat is empty, in either direction: read it again when the first entry commits.
			if (this.#lastEntryId === 0 && call.value.entries.length > 0) await this.#readPrimary();
			if (this.#closed) return;
			this.#onValue(call.value);
		});
	}

	add(subscriber: Subscriber): void {
		this.#subscribers.add(subscriber);
		subscriber.send(this.snapshot());
	}

	remove(subscriber: Subscriber): void {
		this.#subscribers.delete(subscriber);
	}

	snapshot(): ServerFrame {
		const view = this.#view!;
		const items = entriesToItems(view.entries, this.calls, this.#runtime.guard, this.#authors);
		return { type: "snapshot", conversationId: this.id, items, hasEarlier: view.before !== undefined, live: this.#live(), ...(this.#primary === undefined ? {} : { episodes: this.#episodes() }) };
	}

	/** A fold sealed an episode here: every subscriber gets the updated landmarks (the fold item itself arrives as `items`). */
	pushEpisodes(): void {
		if (this.#primary === undefined) return;
		const frame: ServerFrame = { type: "episodes", conversationId: this.id, episodes: this.#episodes() };
		for (const subscriber of this.#subscribers) subscriber.send(frame);
	}

	async #readPrimary(): Promise<void> {
		const meta = await this.#runtime.harness.snapshot(ConversationMetaDoc, this.#conversation.id as ConversationId, BACKGROUND_CONTEXT);
		this.#primary = isPrimaryConversation(meta) ? { ownerUserId: meta?.ownerUserId } : undefined;
		this.#authors = authorsFor(meta, this.#runtime.auth);
	}

	#episodes(): EpisodeLandmark[] {
		if (this.#primary === undefined) return [];
		return this.#runtime.episodes?.landmarks(this.id, this.#primary.ownerUserId) ?? [];
	}

	/** Recompute live now (approvals changed elsewhere). */
	refresh(): void {
		this.#scheduleLive();
	}

	async stop(): Promise<void> {
		this.#closed = true;
		this.#unwatchEpisodes?.();
		if (this.#liveTimer !== undefined) clearTimeout(this.#liveTimer);
		this.#subscribers.clear();
		await this.#watch?.stop().catch(() => undefined);
	}

	/** A long run's first entry falls out of the view's window; its starter is one bounded storage read, remembered for the run. */
	async #readStarter(view: ConversationView): Promise<void> {
		const live = view.docs["pi.live"] as { run?: { first?: number }; runFailure?: { first?: number } } | undefined;
		const first = live?.run?.first ?? live?.runFailure?.first;
		if (first === undefined || this.#starter?.first === first || view.entries.some((e) => e.id === first)) return;
		const userId = await runStarterUserIdAt(this.#conversation, first).catch(() => undefined);
		this.#starter = { first, userId };
	}

	#adopt(view: ConversationView): void {
		this.#view = view;
		const last = view.entries[view.entries.length - 1];
		if (last !== undefined) this.#lastEntryId = Math.max(this.#lastEntryId, last.id as number);
		for (const entry of view.entries) this.calls.note(entry);
		this.#liveJson = JSON.stringify(this.#live());
	}

	#onValue(view: ConversationView): void {
		this.#view = view;
		const fresh = view.entries.filter((entry) => (entry.id as number) > this.#lastEntryId);
		const skipped = view.before !== undefined && (view.before as number) > this.#lastEntryId;
		if (skipped) {
			this.#adopt(view);
			const frame = this.snapshot();
			for (const subscriber of this.#subscribers) subscriber.send(frame);
			return;
		}
		if (fresh.length > 0) {
			this.#lastEntryId = fresh[fresh.length - 1]!.id as number;
			const items = entriesToItems(fresh, this.calls, this.#runtime.guard, this.#authors);
			if (items.length > 0) {
				const frame: ServerFrame = { type: "items", conversationId: this.id, items };
				for (const subscriber of this.#subscribers) subscriber.send(frame);
				// The same commit usually cleared what these items replace in `live` (the streamed answer, a tool's
				// slot): send that now, not up to LIVE_INTERVAL_MS later, or the client shows both for a moment.
				this.#flushLive();
				return;
			}
		}
		this.#scheduleLive();
	}

	#flushLive(): void {
		if (this.#liveTimer !== undefined) clearTimeout(this.#liveTimer);
		this.#liveTimer = undefined;
		this.#lastLiveAt = Date.now();
		this.#sendLive();
	}

	#sendLive(): void {
		if (this.#closed || this.#view === undefined) return;
		const live = this.#live();
		const json = JSON.stringify(live);
		if (json === this.#liveJson) return;
		this.#liveJson = json;
		const frame: ServerFrame = { type: "live", conversationId: this.id, live };
		for (const subscriber of this.#subscribers) subscriber.send(frame);
	}

	#live(): HubLive {
		return buildLive(this.#view!, {
			...(this.#starter?.userId === undefined ? {} : { starter: { first: this.#starter.first, userId: this.#starter.userId } }),
			approvals: this.#runtime.approvals.list(this.id),
			calls: this.calls,
			guard: this.#runtime.guard,
			firstSeen: this.#firstSeen,
			model: this.#modelRef().modelId ?? this.#runtime.modelSetup.ref.modelId,
			...this.#contextWindow(),
		});
	}

	/** The context window of the model this conversation runs now (it can change in Settings → Models). */
	#modelRef(): { provider?: string; modelId?: string } {
		return (this.#view?.docs["pi.agent"] as { model?: { provider?: string; modelId?: string } } | undefined)?.model ?? this.#runtime.modelSetup.ref;
	}

	#contextWindow(): { contextWindow?: number } {
		const ref = this.#modelRef();
		const window = ref.provider && ref.modelId ? this.#runtime.modelSetup.models.getModel(ref.provider, ref.modelId)?.contextWindow : undefined;
		return window === undefined ? {} : { contextWindow: window };
	}

	#scheduleLive(): void {
		if (this.#liveTimer !== undefined || this.#closed) return;
		const wait = Math.max(0, this.#lastLiveAt + LIVE_INTERVAL_MS - Date.now());
		this.#liveTimer = setTimeout(() => {
			this.#liveTimer = undefined;
			this.#lastLiveAt = Date.now();
			this.#sendLive();
		}, wait);
	}
}
