/**
 * Chats on a small context window, on a stand-in OpenAI-compatible server on loopback that refuses what does not fit,
 * with the real ModelManager and pi-durable: a long chat stays inside the window without summarizing over and over,
 * and an open chat in the real app follows a changed window.
 */
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, defineTool, Harness, type HarnessSettings, type ToolRegistration } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { obj, str } from "@earendil-works/pi-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.ts";
import { createGuard } from "../src/guard/index.ts";
import { ModelManager } from "../src/models/manager.ts";
import { boot, fauxModels, removeDir, tempDir } from "./helpers.ts";
import { allowedOutput, requestTokens, type Stub, startOpenAIStub, type StubOptions } from "./openai-stub.ts";

const ctx = BACKGROUND_CONTEXT;
const WINDOW = 32_000;
/** Text of about this many tokens. */
const tokens = (n: number) => "lamp ".repeat(Math.round(n * 0.7));

/** The summarizer's requests are the ones that start with its own instructions. */
const isSummary = (body: Record<string, unknown>) => JSON.stringify((body.messages as unknown[])[0]).includes("context summarization assistant");

const reply: StubOptions["reply"] = (_model, lastUser, body) => {
	if (isSummary(body)) return tokens(4_000);
	const answered = (body.messages as { role: string }[]).at(-1)?.role === "tool";
	return !answered && lastUser.startsWith("look") ? { tool: "lookup", args: { room: "hall" } } : tokens(300);
};

let dir: string;
let stub: Stub;
let app: App | undefined;
let harness: Harness | undefined;

beforeEach(async () => {
	dir = await tempDir("jeffi-small-window-");
	stub = await startOpenAIStub({ window: WINDOW, reply, models: { object: "list", data: [{ id: "mid", context_length: WINDOW }] } });
});

afterEach(async () => {
	await harness?.close(ctx);
	harness = undefined;
	await app?.close();
	app = undefined;
	await stub.close();
	await removeDir(dir);
});

const endpoint = { name: "Lab", baseUrl: "", api: "openai-completions", auth: "keyless", allowInsecure: true, manualModels: [] as string[] } as const;

/** One chat of 40 turns, every fourth with a tool result, under a prompt of 12,500 tokens. */
async function longChat(manager: ModelManager, provider: string, settings: () => HarnessSettings | undefined) {
	const registry = createRegistry();
	const lookup = defineTool({
		name: "lookup",
		description: "What is in a room",
		parameters: obj({ room: str() }),
		replay: "safe",
		execute: async () => ({ output: [{ type: "text" as const, text: tokens(1_000) }] }),
	}) as unknown as ToolRegistration;
	registry.install(defineExtension({ name: "rooms", tools: [lookup] }));
	harness = await Harness.open(new MemoryStorage(), { models: () => manager.models, registry, identity: { attribution: null }, settings, onReport: () => undefined }, ctx);
	const chat = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider, modelId: "mid" }, instructions: tokens(12_500) } }, ctx);
	const from = stub.requests.length;
	let mostSummariesInATurn = 0;
	for (let turn = 1; turn <= 40; turn++) {
		const before = stub.requests.length;
		const content = `${turn % 4 === 0 ? "look" : "note"} ${turn}: ${tokens(200)}`;
		await (await chat.submit({ type: "input", content }, ctx)).wait(ctx);
		await chat.waitForIdle(ctx);
		mostSummariesInATurn = Math.max(mostSummariesInATurn, stub.requests.slice(before).filter((r) => isSummary(r.body!)).length);
	}
	const bodies = stub.requests.slice(from).map((r) => r.body!);
	const answers = bodies.filter((body) => !isSummary(body));
	await harness.close(ctx);
	harness = undefined;
	return {
		answers: answers.length,
		summaries: bodies.length - answers.length,
		mostSummariesInATurn,
		refused: bodies.filter((body) => requestTokens(body) + allowedOutput(body) > WINDOW).length,
		leastAllowed: Math.min(...answers.map(allowedOutput)),
	};
}

describe("a chat on a 32k model", () => {
	it("stays inside the window for 40 turns without summarizing over and over", async () => {
		const manager = new ModelManager({ dataDir: dir });
		const { endpointId } = await manager.saveEndpoint({ ...endpoint, baseUrl: stub.baseUrl });

		// With pi-durable's own limits the stand-in shows the fault: summary after summary.
		const before = await longChat(manager, endpointId, () => ({}));
		expect(before.summaries).toBeGreaterThan(20);
		expect(before.mostSummariesInATurn).toBeGreaterThan(1);

		const after = await longChat(manager, endpointId, () => manager.harnessSettings);
		expect(after.refused).toBe(0);
		expect(after.summaries).toBeGreaterThan(0);
		expect(after.mostSummariesInATurn).toBe(1);
		expect(after.leastAllowed).toBeGreaterThanOrEqual(4_000);
	}, 60_000);

	it("follows a changed window at its next request, in an open chat", async () => {
		app = await boot({ dataDir: dir, guard: createGuard({ auditDir: join(dir, "audit"), dataDir: dir }), faux: fauxModels() });
		const models = app.runtime.modelSetup;
		const { endpointId } = await models.saveEndpoint({ ...endpoint, baseUrl: stub.baseUrl });
		await models.setEndpointLimits(endpointId, { mid: { contextWindow: 200_000 } });
		await models.select({ provider: endpointId, modelId: "mid" });
		const chat = await app.runtime.createConversation({ kind: "chat", title: "Scratch" });
		const say = async (text: string) => {
			await (await chat.submit({ type: "input", content: text }, ctx)).wait(ctx);
			await chat.waitForIdle(ctx);
		};
		const summaries = () => stub.requests.filter((r) => r.body && isSummary(r.body)).length;
		for (const word of ["first", "second", "third", "fourth"]) await say(`${word} ${tokens(3_500)}`);
		expect(summaries()).toBe(0);

		await models.setEndpointLimits(endpointId, { mid: { contextWindow: WINDOW } });
		await say("fifth");
		expect(summaries()).toBe(1);
		// A 32k window keeps only the newest 2,000 tokens word for word.
		const kept = JSON.stringify((await chat.context(ctx)).messages);
		expect(kept).not.toContain("third lamp");
		expect(kept).toContain("fifth");
	}, 60_000);
});
