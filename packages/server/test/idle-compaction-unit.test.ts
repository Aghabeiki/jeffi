/**
 * Idle compaction (src/harness/idle-compaction.ts): the size and idle thresholds, no start during work, only chats with a
 * run since start, one attempt per run, one chat at a time, and a failure that leaves the chat usable. Hermetic: an
 * in-memory pi-durable Harness, the faux provider with a small context window and a fake clock (only `Date` is faked).
 */
import type { GeneralValues } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { type Conversation, type ConversationId, createRegistry, DEFAULT_COMPACTION_POLICY, Harness, LiveDoc } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GENERAL_DEFAULTS } from "../src/config/general.ts";
import { type ConversationMeta, ConversationMetaDoc, writeMeta } from "../src/harness/docs.ts";
import { IdleCompaction, type IdleCompactionRuntime } from "../src/harness/idle-compaction.ts";

const ctx = BACKGROUND_CONTEXT;
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);
/** Leaves a room of 1,000 tokens beside what is kept free for the answer. */
const WINDOW = DEFAULT_COMPACTION_POLICY.reserveTokens + 1_000;
/** About 500 tokens: half the room. */
const BIG = "lamp ".repeat(400);

let harness: Harness;
let registry: ReturnType<typeof createRegistry>;
let faux: ReturnType<typeof fauxProvider>;
let idle: IdleCompaction;
let runtime: IdleCompactionRuntime;
let stop: () => void;
let settings: GeneralValues;
let approvals: number;
let archived: Set<string>;

const at = (ms: number) => vi.setSystemTime(T0 + ms);
const CHAT: ConversationMeta = { kind: "chat", title: "Scratch", origin: "interactive", createdAt: T0, updatedAt: T0, source: "owner" };

/** The extension and its checker as a freshly started server has them (the same name replaces the one installed before). */
function install(): void {
	idle = new IdleCompaction();
	registry.install(idle.extension);
	stop = idle.start(runtime, Date.now, 60 * 60_000);
}

async function chat(meta: ConversationMeta = CHAT, modelId = "faux-1", instructions?: string): Promise<Conversation> {
	return harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId }, ...(instructions === undefined ? {} : { instructions }) }, init: async (tx, id) => writeMeta(await tx.doc(ConversationMetaDoc, id), meta) }, ctx);
}

async function turn(conversation: Conversation, text = BIG): Promise<void> {
	faux.appendResponses([fauxAssistantMessage([fauxText("Done.")])]);
	await (await conversation.submit({ type: "input", content: text }, ctx)).wait(ctx);
	await conversation.waitForIdle(ctx);
}

/** Two turns, so there is something older than what a compaction keeps. */
async function used(meta?: ConversationMeta): Promise<Conversation> {
	const conversation = await chat(meta);
	await turn(conversation);
	await turn(conversation);
	return conversation;
}

const summary = () => faux.appendResponses([fauxAssistantMessage([fauxText("The lamps were discussed.")])]);
const summaries = async (c: Conversation) => (await c.context(ctx)).entries.filter((e) => e.kind === "pi.compaction").length;

/** One check; returns how many model requests it made. */
async function check(minutes: number): Promise<number> {
	at(minutes * MIN);
	const before = faux.state.callCount;
	await idle.tick();
	return faux.state.callCount - before;
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	at(0);
	faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: WINDOW }, { id: "faux-32k", contextWindow: 32_000 }] });
	const models = createModels();
	models.setProvider(faux.provider);
	registry = createRegistry();
	harness = await Harness.open(new MemoryStorage(), { models, registry, identity: { attribution: null }, settings: { compaction: { enabled: false, keepRecentTokens: 10 } }, onReport: () => undefined }, ctx);
	settings = { ...GENERAL_DEFAULTS };
	approvals = 0;
	archived = new Set();
	runtime = {
		harness,
		conversation: (id: string | number) => harness.conversation(Number(id) as ConversationId, ctx),
		approvals: { list: () => Array.from({ length: approvals }) },
		conversationPrefs: { get: (id: string) => (archived.has(id) ? { archivedAt: T0 } : undefined) },
		settings: { value: () => settings },
		modelSetup: { models },
	} as unknown as IdleCompactionRuntime;
	install();
});

afterEach(async () => {
	stop();
	await harness.close(ctx);
	vi.useRealTimers();
});

describe("thresholds", () => {
	it("compacts a large chat once it has been idle for the set time, not before", async () => {
		const c = await used();
		summary();
		expect(await check(64)).toBe(0);
		expect(await check(65)).toBe(1);
		expect(await summaries(c)).toBe(1);
	});

	it("leaves a small chat alone, and follows changed settings at the next check", async () => {
		const c = await chat();
		await turn(c, "lamp ".repeat(40));
		await turn(c, "lamp ".repeat(40));
		summary();
		expect(await check(70)).toBe(0);
		settings = { ...settings, compactIdle: false, compactIdlePercent: 10 };
		expect(await check(70)).toBe(0);
		settings = { ...settings, compactIdle: true, compactIdleMinutes: 90 };
		expect(await check(70)).toBe(0);
		expect(await check(90)).toBe(1);
		expect(await summaries(c)).toBe(1);
	});

	it("skips a chat whose model's window is unknown", async () => {
		const c = await used();
		await c.configure({ model: { provider: "faux", modelId: "gone" } }, ctx);
		expect(await check(70)).toBe(0);
		expect((await harness.snapshot(LiveDoc, c.id, ctx))?.compactions).toBeUndefined();
	});
});

describe("beside a large prompt", () => {
	/** 12,500 tokens of prompt as the model counts them (pi-ai's estimate says more), on a window of 32,000. */
	const PROMPT = "rule ".repeat(10_000);

	it("leaves a chat with one short turn alone, though the whole request is past the share, until it fills its room", async () => {
		const c = await chat(CHAT, "faux-32k", PROMPT);
		await turn(c, "lamp ".repeat(400));
		expect(await check(70)).toBe(0);
		await turn(c, "lamp ".repeat(3_000));
		await turn(c, "lamp ".repeat(3_000));
		summary();
		expect(await check(135)).toBe(1);
		expect(await summaries(c)).toBe(1);
	});
});

describe("never during work", () => {
	it("waits for a running turn, and counts the idle time from its end", async () => {
		const c = await used();
		let finish!: () => void;
		const held = new Promise<void>((resolve) => (finish = resolve));
		faux.appendResponses([async () => (await held, fauxAssistantMessage([fauxText("Done.")]))]);
		at(60 * MIN);
		const before = faux.state.callCount;
		const submission = await c.submit({ type: "input", content: BIG }, ctx);
		await vi.waitFor(() => expect(faux.state.callCount).toBe(before + 1));
		expect(await check(70)).toBe(0);
		expect((await harness.snapshot(LiveDoc, c.id, ctx))?.compactions).toBeUndefined();
		finish();
		await submission.wait(ctx);
		await c.waitForIdle(ctx);
		summary();
		expect(await check(134)).toBe(0);
		expect(await check(135)).toBe(1);
	});

	it("waits for an open approval and keeps the chat", async () => {
		await used();
		summary();
		approvals = 1;
		expect(await check(70)).toBe(0);
		approvals = 0;
		expect(await check(71)).toBe(1);
	});
});

describe("which chats", () => {
	it("never compacts Main or Home, a sub-agent chat or a rotated voice chat", async () => {
		await used({ ...CHAT, slot: "primary" });
		await used({ ...CHAT, kind: "subagent" });
		await used({ ...CHAT, source: "assist", archived: true });
		expect(await check(70)).toBe(0);
	});

	it("skips a chat the person archived, until it is restored", async () => {
		const c = await used();
		archived.add(String(c.id));
		summary();
		expect(await check(70)).toBe(0);
		archived.clear();
		expect(await check(71)).toBe(1);
	});

	it("knows nothing after a restart until a chat has a run", async () => {
		const c = await used();
		stop();
		install();
		expect(await check(70)).toBe(0);
		await turn(c);
		summary();
		expect(await check(135)).toBe(1);
	});
});

describe("attempts", () => {
	it("tries once per run, even while the chat stays above the threshold", async () => {
		const c = await used();
		settings = { ...settings, compactIdlePercent: 10 };
		faux.appendResponses([fauxAssistantMessage([fauxText(BIG)])]);
		expect(await check(70)).toBe(1);
		expect(await check(200)).toBe(0);
		await turn(c);
		summary();
		expect(await check(265)).toBe(1);
	});

	it("leaves the chat usable after a failure and does not retry it", async () => {
		const c = await used();
		faux.appendResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 invalid key" })]);
		expect(await check(70)).toBe(1);
		expect((await harness.snapshot(LiveDoc, c.id, ctx))?.compactionFailure).toBeDefined();
		expect(await check(200)).toBe(0);
		await turn(c);
		const live = await harness.snapshot(LiveDoc, c.id, ctx);
		expect(live?.runFailure).toBeUndefined();
		expect((await c.context(ctx)).messages.at(-1)?.role).toBe("assistant");
	});

	it("compacts one chat at a time", async () => {
		const first = await used();
		const second = await used();
		let finish!: () => void;
		const held = new Promise<void>((resolve) => (finish = resolve));
		faux.appendResponses([async () => (await held, fauxAssistantMessage([fauxText("First.")])), fauxAssistantMessage([fauxText("Second.")])]);
		at(70 * MIN);
		const before = faux.state.callCount;
		const sweep = idle.tick();
		await vi.waitFor(() => expect(faux.state.callCount).toBe(before + 1));
		await idle.tick(); // a check while one runs starts nothing
		expect(faux.state.callCount).toBe(before + 1);
		expect(await summaries(second)).toBe(0);
		finish();
		await sweep;
		expect(faux.state.callCount).toBe(before + 2);
		expect([await summaries(first), await summaries(second)]).toEqual([1, 1]);
	});
});
