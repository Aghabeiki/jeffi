/**
 * Why a run ended without an answer, read by api/mapping.ts from what the real pi-durable leaves behind: the step limit,
 * a stop during a summary a request needs, and failed requests and summaries on a small model. The model is the stand-in
 * OpenAI-compatible server on loopback, behind the real ModelManager.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type Conversation, createRegistry, defineExtension, defineTool, Harness, type HarnessSettings, LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { obj } from "@earendil-works/pi-schema";
import type { Live } from "@jeffi/shared/protocol";
import { runFailureWords } from "@jeffi/shared/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildLive, CallIndex } from "../src/api/mapping.ts";
import { ModelManager } from "../src/models/manager.ts";
import { removeDir, tempDir } from "./helpers.ts";
import { type Stub, type StubOptions, startOpenAIStub } from "./openai-stub.ts";

const ctx = BACKGROUND_CONTEXT;
const WINDOW = 32_000;
const KEY = "sk-stand-in-key";
/** Text of about this many tokens. */
const tokens = (n: number) => "lamp ".repeat(Math.round(n * 0.7));
const isSummary = (body: Record<string, unknown>) => JSON.stringify((body.messages as unknown[])[0]).includes("context summarization assistant");

let dir: string;
let stub: Stub;
let options: StubOptions;
let manager: ModelManager;
let provider: string;
let harness: Harness;
/** What the stand-in does with the summarizer's next requests. */
let summarize: () => ReturnType<NonNullable<StubOptions["reply"]>>;

beforeEach(async () => {
	dir = await tempDir("jeffi-run-failure-");
	summarize = () => "The lamps were discussed.";
	options = {
		key: KEY,
		window: WINDOW,
		models: { object: "list", data: [{ id: "mid", context_length: WINDOW }] },
		reply: (_model, lastUser, body) => (isSummary(body) ? summarize() : lastUser.startsWith("look") ? { tool: "lookup", args: {} } : "Done."),
	};
	stub = await startOpenAIStub(options);
	manager = new ModelManager({ dataDir: dir });
	({ endpointId: provider } = await manager.saveEndpoint({ name: "Lab", baseUrl: stub.baseUrl, api: "openai-completions", auth: "apiKey", key: KEY, allowInsecure: true, manualModels: [] }));
});

afterEach(async () => {
	await harness.close(ctx);
	await stub.close();
	await removeDir(dir);
});

async function open(settings: HarnessSettings = manager.harnessSettings, maxTurns?: number): Promise<Conversation> {
	const registry = createRegistry();
	const lookup = defineTool({ name: "lookup", description: "Look around", parameters: obj({}), replay: "safe", execute: async () => ({ output: [{ type: "text" as const, text: "a lamp" }] }) }) as unknown as ToolRegistration;
	registry.install(defineExtension({ name: "rooms", tools: [lookup] }));
	harness = await Harness.open(new MemoryStorage(), { models: () => manager.models, registry, identity: { attribution: null }, settings: () => ({ ...settings, retry: { enabled: false } }), onReport: () => undefined }, ctx);
	return harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider, modelId: "mid" }, ...(maxTurns === undefined ? {} : { maxTurns }) } }, ctx);
}

async function say(chat: Conversation, text: string): Promise<void> {
	await (await chat.submit({ type: "input", content: text }, ctx)).wait(ctx);
	await chat.waitForIdle(ctx);
}

/** Fill the chat so that the next long message needs a summary first. */
async function fill(chat: Conversation): Promise<void> {
	for (let turn = 1; turn <= 4; turn++) await say(chat, `note ${turn}: ${tokens(4_000)}`);
	expect(stub.requests.some((r) => r.body && isSummary(r.body))).toBe(false);
}
const needsSummary = `note 5: ${tokens(8_000)}`;

async function shown(chat: Conversation): Promise<Live> {
	const docs = { "pi.live": await harness.snapshot(LiveDoc, chat.id, ctx), "pi.agent": await harness.snapshot(AgentDoc, chat.id, ctx) };
	return buildLive({ entries: [], docs } as unknown as Parameters<typeof buildLive>[0], { approvals: [], calls: new CallIndex(), guard: { redact: (text: string) => text } as never, firstSeen: new Map() });
}

/** What a chat shows after Stop was pressed while its needed summary was being made. */
async function stopSummary(): Promise<Live> {
	const chat = await open();
	await fill(chat);
	let release!: (text: string) => void;
	const held = new Promise<string>((resolve) => (release = resolve));
	let asked = false;
	summarize = () => ((asked = true), held);
	const submission = await chat.submit({ type: "input", content: needsSummary }, ctx);
	await vi.waitFor(() => expect(asked).toBe(true), 5_000);
	await chat.abort(ctx);
	await submission.wait(ctx);
	await chat.waitForIdle(ctx);
	release("late");
	return shown(chat);
}

describe("a run that ends without an answer, on the real pi-durable", () => {
	it("says how many steps it took at the step limit", async () => {
		const chat = await open(undefined, 1);
		await say(chat, "look around");
		const { failure, status } = await shown(chat);
		expect(failure).toMatchObject({ reason: "turn_limit" });
		expect(status).toBe("idle");
		expect(runFailureWords(failure!, true)).toMatchObject({ title: "Stopped after 1 step", fault: false, action: "Continue" });
	});

	it("is only stopped when the person presses Stop during a needed summary", async () => {
		const { failure, status, summaryFailed } = await stopSummary();
		expect(failure).toEqual({ reason: "aborted" });
		expect(runFailureWords(failure!, true).title).toBe("Stopped");
		expect(status).toBe("idle");
		expect(summaryFailed).toBeUndefined();
	});

	it("says the chat is too long when the needed summary does not fit the model", async () => {
		const chat = await open();
		await fill(chat);
		// The server now runs the model with less room than it is configured for.
		options.window = 6_000;
		await say(chat, needsSummary);
		const { failure, summaryFailed } = await shown(chat);
		expect(failure).toMatchObject({ reason: "model_error", modelError: "summary_too_long" });
		expect(failure!.detail).toContain("context_length_exceeded");
		expect(summaryFailed).toBeUndefined();
	});

	it("does not say so when the needed summary fails on a wrong key", async () => {
		const chat = await open();
		await fill(chat);
		options.key = "sk-another-key";
		await say(chat, needsSummary);
		const { failure } = await shown(chat);
		expect(failure).toMatchObject({ reason: "model_error", modelError: "summary" });
		expect(failure!.detail).toContain("Incorrect API key");
		expect(runFailureWords(failure!, true).hint).toBeUndefined();
	});

	it("says the chat is too long when one request overflows the model", async () => {
		const chat = await open();
		await say(chat, tokens(40_000));
		const { failure } = await shown(chat);
		expect(failure).toMatchObject({ reason: "model_error", modelError: "overflow" });
	});

	it("leaves an ordinary model error as one, also after an older summary failure", async () => {
		const chat = await open({ compaction: { reserveTokens: 8_000, keepRecentTokens: 2_000, backgroundTokens: 10_000 } });
		summarize = () => ({ tool: "lookup", args: {} });
		for (let turn = 1; turn <= 4; turn++) await say(chat, `note ${turn}: ${tokens(4_000)}`);
		await vi.waitFor(async () => expect((await harness.snapshot(LiveDoc, chat.id, ctx))?.compactionFailure).toBeDefined(), 5_000);
		options.key = "sk-another-key";
		await say(chat, "short");
		const { failure } = await shown(chat);
		expect(failure?.reason).toBe("model_error");
		expect(failure?.modelError).toBeUndefined();
		expect(runFailureWords(failure!, true).title).toBe("The model did not answer");
	});

	it("shows a failed background summary while the chat goes on, tries again, and drops the line after a success", async () => {
		const chat = await open({ compaction: { reserveTokens: 8_000, keepRecentTokens: 2_000, backgroundTokens: 10_000 } });
		const summaries = () => stub.requests.filter((r) => r.body && isSummary(r.body)).length;
		const settled = () => vi.waitFor(async () => expect((await harness.snapshot(LiveDoc, chat.id, ctx))?.compactions).toBeUndefined(), 5_000);
		summarize = () => ({ tool: "lookup", args: {} });
		for (let turn = 1; turn <= 4; turn++) await say(chat, `note ${turn}: ${tokens(4_000)}`);
		await settled();
		expect(summaries()).toBeGreaterThan(0);
		expect(await shown(chat)).toMatchObject({ status: "idle", summaryFailed: true });

		const before = summaries();
		summarize = () => "The lamps were discussed.";
		await say(chat, "short");
		await settled();
		expect(summaries()).toBe(before + 1);
		// A summary made in the background is placed at once in an idle chat.
		expect((await shown(chat)).summaryFailed).toBeUndefined();
	});
});
