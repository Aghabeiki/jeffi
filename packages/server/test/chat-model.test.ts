/** A chat's own model through the real app: following the default, who may change it, what a member is told, a lost key. */
import type { ChatModels, ConversationSummary, ModelsView, ServerFrame } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { ModelStore } from "../src/models/store.ts";
import { createScriptedGuard } from "./fallback-guard.ts";
import { localHosts, removeDir, sessionCookie, TestClient, tempDir, testConfig, waitFor } from "./helpers.ts";
import { DEFAULT_STUB_MODELS, type Stub, startOpenAIStub } from "./openai-stub.ts";

const ENDPOINT_KEY = "zz-endpoint-literal-key-6160";

let app: App | undefined;
let dir: string | undefined;
let stub: Stub | undefined;
const clients: TestClient[] = [];
/** The model of every request the scripted provider got. */
let asked: string[] = [];

afterEach(async () => {
	for (const c of clients.splice(0)) c.close();
	await app?.close();
	app = undefined;
	await stub?.close();
	stub = undefined;
	if (dir) await removeDir(dir);
	dir = undefined;
	asked = [];
});

function scripted() {
	const faux = fauxProvider({ provider: "faux", models: ["faux-1", "faux-2", "faux-3"].map((id) => ({ id, name: `Faux ${id.slice(-1)}`, reasoning: true })) });
	const factory = (_context: unknown, _o: unknown, _s: unknown, model: { id: string }) => {
		faux.appendResponses([factory as never]);
		asked.push(model.id);
		return fauxAssistantMessage([fauxText(`answered by ${model.id}`)]);
	};
	faux.setResponses([factory as never]);
	const models = createModels();
	models.setProvider(faux.provider);
	return { models, ref: { provider: "faux", modelId: "faux-1" }, status: async () => ({ ready: true }) };
}

async function start(): Promise<App> {
	dir ??= await tempDir("jeffi-chat-model-");
	app = await startApp({
		config: testConfig(dir),
		guard: createScriptedGuard(() => ({ action: "allow", class: "read", rule: "test.read", reason: "test" })),
		port: 0,
		bind: "127.0.0.1",
		modelSetup: scripted(),
		envFactory: localHosts(dir),
		webDist: `${dir}/no-web`,
		onReport: () => undefined,
	});
	return app;
}

async function connect(cookie?: string) {
	const client = await TestClient.connect(app!.url, cookie ?? (await sessionCookie(app!.url)));
	clients.push(client);
	const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
	return { client, hello };
}

async function robin() {
	const user = app!.runtime.auth.upsertHaUser({ haUserId: "ha-robin", username: "robin", displayName: "Robin", isHaAdmin: false });
	return { ...(await connect(`jeffi_session=${app!.runtime.auth.createSession(user.userId).id}`)), userId: user.userId };
}

async function newChat(client: TestClient, visibility?: "household"): Promise<string> {
	const ack = await client.request({ type: "new_conversation", ...(visibility ? { visibility } : {}) });
	expect(ack.ok, JSON.stringify(ack)).toBe(true);
	return (ack as unknown as { data: { conversationId: string } }).data.conversationId;
}

const pick = (client: TestClient, conversationId: string, modelId: string | null, thinking?: "low" | "high" | null) =>
	client.request({
		type: "conversation_update",
		conversationId,
		...(modelId === null ? { model: null } : modelId === "" ? {} : { model: { provider: "faux", modelId } }),
		...(thinking === undefined ? {} : { thinking }),
	});

const setDefault = async (client: TestClient, modelId: string, thinking?: "medium") => {
	const ack = await client.request({ type: "model_select", choice: { provider: "faux", modelId, ...(thinking ? { thinking } : {}) } });
	expect(ack.ok, JSON.stringify(ack)).toBe(true);
};

async function runs(id: string): Promise<{ model?: string; thinking?: string }> {
	const agent = await app!.runtime.harness.snapshot(AgentDoc, Number(id) as ConversationId, BACKGROUND_CONTEXT);
	return { model: agent?.model?.modelId, thinking: agent?.thinkingLevel };
}

const summary = async (id: string): Promise<ConversationSummary | undefined> => (await app!.runtime.listConversations()).find((c) => c.id === id);

describe("a chat's own model", () => {
	it("a chat on Default follows a changed default, one with its own model or effort keeps it, also after a restart", async () => {
		await start();
		let { client, hello } = await connect();
		const main = hello.rootConversationId;
		const own = await newChat(client);
		const effort = await newChat(client);
		expect((await pick(client, own, "faux-2")).ok).toBe(true);
		expect((await pick(client, effort, "", "high")).ok).toBe(true);
		expect(await summary(own)).toMatchObject({ ownModel: { provider: "faux", modelId: "faux-2", name: "Faux 2" } });
		expect((await summary(effort))?.ownModel).toBeUndefined();

		// The default passes through the chat's own model: it must not be taken for a follower.
		await setDefault(client, "faux-2", "medium");
		expect(await runs(own)).toEqual({ model: "faux-2", thinking: undefined });
		await setDefault(client, "faux-3", "medium");
		const expected = async () => {
			expect(await runs(main)).toEqual({ model: "faux-3", thinking: "medium" });
			expect(await runs(own)).toEqual({ model: "faux-2", thinking: undefined });
			expect(await runs(effort)).toEqual({ model: "faux-3", thinking: "high" });
		};
		await expected();

		// A default saved while the daemon is down is followed at boot.
		await app!.close();
		const store = new ModelStore(dir!);
		store.update((s) => void (s.choice = { provider: "faux", modelId: "faux-1", thinking: "low" }));
		store.close();
		await start();
		expect(await runs(main)).toEqual({ model: "faux-1", thinking: "low" });
		expect(await runs(own)).toEqual({ model: "faux-2", thinking: undefined });
		expect(await runs(effort)).toEqual({ model: "faux-1", thinking: "high" });

		// Back to Default: it follows again, and its own effort is gone.
		({ client } = await connect());
		expect((await pick(client, effort, null, null)).ok).toBe(true);
		expect(await runs(effort)).toEqual({ model: "faux-1", thinking: "low" });
		expect((await summary(effort))?.ownThinking).toBeUndefined();
	});

	it("is changed by its own person, and in a household or ownerless chat only by an admin", async () => {
		await start();
		const admin = await connect();
		const member = await robin();
		const own = await newChat(member.client);
		const household = await newChat(member.client, "household");
		const adminPrivate = await newChat(admin.client);

		expect((await pick(member.client, own, "faux-2")).ok).toBe(true);
		// Robin started the household chat, and still may not.
		expect(await pick(member.client, household, "faux-2")).toMatchObject({ ok: false, error: "Only an admin can change this." });
		expect((await pick(member.client, household, "", "low")).ok).toBe(false);
		expect((await pick(member.client, adminPrivate, "faux-2")).ok).toBe(false);
		expect((await pick(member.client, admin.hello.rootConversationId, "faux-2")).ok).toBe(false);
		// An admin too: not another person's private chat.
		expect((await pick(admin.client, own, "faux-3")).ok).toBe(false);
		expect((await pick(admin.client, household, "faux-2")).ok).toBe(true);
		expect((await pick(admin.client, admin.hello.rootConversationId, "faux-2")).ok).toBe(true);
		expect(await runs(own)).toMatchObject({ model: "faux-2" });
		expect(await runs(adminPrivate)).toMatchObject({ model: "faux-1" });
	});

	it("lets a person in while a package provider's model refresh never returns", async () => {
		await start();
		const hung = createProvider({
			id: "hung-cli",
			name: "Hung CLI",
			baseUrl: "process://hung",
			auth: { apiKey: { name: "Hung", resolve: async () => ({ auth: { apiKey: "ext" }, source: "Hung CLI" }) } },
			models: [],
			fetchModels: () => new Promise<never>(() => undefined),
			api: openAICompletionsApi(),
		});
		app!.runtime.modelSetup.setExtensionProviders([hung]);
		const { hello } = await connect();
		expect(hello.rootConversationId).toBeTruthy();
	});

	it("tells a member the models without any key, address or price", async () => {
		await start();
		stub = await startOpenAIStub({ key: ENDPOINT_KEY, models: DEFAULT_STUB_MODELS });
		await app!.runtime.modelSetup.saveEndpoint({ name: "Lab GPU", baseUrl: stub.baseUrl, api: "openai-completions", auth: "apiKey", key: ENDPOINT_KEY, allowInsecure: true, manualModels: [] });
		const member = await robin();
		const frame = await member.client.next<Extract<ServerFrame, { type: "chat_models" }>>((f) => f.type === "chat_models");
		const models: ChatModels = frame.chatModels;
		expect(models.default).toEqual({ provider: "faux", modelId: "faux-1", name: "Faux 1", ready: true, image: true });
		const lab = models.catalog.find((m) => m.provider === "lab-gpu")!;
		expect(Object.keys(lab).sort()).toEqual(["contextWindow", "id", "image", "name", "provider", "providerLabel", "reasoning", "thinkingLevels"]);
		const own = await newChat(member.client);
		await member.client.request({ type: "conversation_update", conversationId: own, model: { provider: "lab-gpu", modelId: lab.id } });
		await member.client.next((f) => f.type === "conversations" && f.conversations.some((c) => c.ownModel?.provider === "lab-gpu"));
		const told = JSON.stringify(member.client.frames);
		for (const secret of [ENDPOINT_KEY, ENDPOINT_KEY.slice(-4), stub.baseUrl, "costInput"]) expect(told).not.toContain(secret);
		expect(member.client.frames.some((f) => f.type === "models")).toBe(false);
	});

	it("reports an own model whose key was removed, and calls no other model", async () => {
		await start();
		const { client, hello } = await connect();
		const view = (await client.request({ type: "models_get" })) as unknown as { data: ModelsView };
		expect(view.data.default.ready).toBe(true);
		await client.request({ type: "model_key", provider: "groq", key: "gsk-0123456789abcdef" });
		const model = app!.runtime.modelSetup.models.getModels("groq")[0]!;
		const main = hello.rootConversationId;
		const own = await newChat(client);
		for (const id of [main, own]) expect((await client.request({ type: "conversation_update", conversationId: id, model: { provider: "groq", modelId: model.id } })).ok).toBe(true);
		await client.request({ type: "model_key", provider: "groq", key: null });
		await waitFor(() => client.frames.findLast((f) => f.type === "chat_models")?.type === "chat_models", 5_000, "chat models");

		const refused = await client.request({ type: "submit", conversationId: own, text: "hello", requestId: "gone-1" });
		expect(refused).toMatchObject({ ok: false, error: `no_model: ${model.name} is not available. Pick another model.` });
		expect(await runs(own)).toMatchObject({ model: model.id });
		expect(asked).toEqual([]);
		// The default still answers in a chat that uses it.
		const other = await newChat(client);
		expect((await client.request({ type: "submit", conversationId: other, text: "hello", requestId: "ok-1" })).ok).toBe(true);
		await waitFor(() => asked.length > 0, 10_000, "an answer");
		expect(asked).toEqual(["faux-1"]);
	});

	it("keeps and names an own model whose endpoint was deleted, while other chats follow, also after a restart", async () => {
		await start();
		stub = await startOpenAIStub({ key: ENDPOINT_KEY, models: DEFAULT_STUB_MODELS });
		await app!.runtime.modelSetup.saveEndpoint({ name: "Lab GPU", baseUrl: stub.baseUrl, api: "openai-completions", auth: "apiKey", key: ENDPOINT_KEY, allowInsecure: true, manualModels: [] });
		const lab = app!.runtime.modelSetup.models.getModels("lab-gpu")[0]!;
		let { client, hello } = await connect();
		const own = await newChat(client);
		expect((await client.request({ type: "conversation_update", conversationId: own, model: { provider: "lab-gpu", modelId: lab.id } })).ok).toBe(true);
		await app!.runtime.modelSetup.deleteEndpoint("lab-gpu");
		await setDefault(client, "faux-2");
		await app!.close();
		await start();
		({ client } = await connect());

		expect(await runs(hello.rootConversationId)).toMatchObject({ model: "faux-2" });
		expect(await runs(own)).toMatchObject({ model: lab.id });
		const refused = await client.request({ type: "submit", conversationId: own, text: "hello", requestId: "gone-2" });
		expect(refused).toMatchObject({ ok: false, error: `no_model: ${lab.name} is not available. Pick another model.` });
		expect(asked).toEqual([]);
	});

	it("answers in a chat with its own model while the default is not ready", async () => {
		await start();
		const { client } = await connect();
		await client.request({ type: "model_key", provider: "groq", key: "gsk-0123456789abcdef" });
		const groq = app!.runtime.modelSetup.models.getModels("groq")[0]!;
		const own = await newChat(client);
		expect((await pick(client, own, "faux-2")).ok).toBe(true);
		expect((await client.request({ type: "model_select", choice: { provider: "groq", modelId: groq.id } })).ok).toBe(true);
		await client.request({ type: "model_key", provider: "groq", key: null });

		expect((await client.request({ type: "submit", conversationId: own, text: "hello", requestId: "own-1" })).ok).toBe(true);
		await waitFor(() => asked.length > 0, 10_000, "an answer");
		expect(asked[0]).toBe("faux-2");
	});
});
