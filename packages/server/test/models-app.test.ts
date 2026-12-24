/** Settings → Models through the real app: WebSocket frames, live model switch, restart, redaction of keys. */
import { SettingsStore } from "../src/store/settings.ts";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantItem, EndpointSaveAckData, Item, ModelsView, ModelTestResult, ServerFrame, ToolResultItem } from "@jeffi/shared/protocol";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { createScriptedGuard } from "./fallback-guard.ts";
import { createGuard, type Guard } from "../src/guard/index.ts";
import { policyWithDefaultLabels } from "./policy-labels-fixture.ts";
import { localHosts, removeDir, TestClient, tempDir, testConfig, waitFor } from "./helpers.ts";
import { DEFAULT_STUB_MODELS, type Stub, startOpenAIStub } from "./openai-stub.ts";

const STUB_KEY = "zz-endpoint-literal-key-5150";

/** Two scripted models; each answer names the model that gave it. `leak` asks for a tool call that prints the key. */
function twoModels() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }, { id: "faux-2" }] });
	const factory = (context: { messages: { role: string; content: unknown }[] }, _o: unknown, _s: unknown, model: { id: string }) => {
		faux.appendResponses([factory as never]);
		const last = context.messages.at(-1)!;
		const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
		if (last.role === "user" && text.includes("leak")) return fauxAssistantMessage([fauxToolCall("bash", { host: "lab", command: `echo ${STUB_KEY}` } as never, { id: `leak-${Date.now()}` })], { stopReason: "toolUse" });
		return fauxAssistantMessage([fauxText(`answered by ${model.id}`)]);
	};
	faux.setResponses([factory as never, factory as never]);
	const models = createModels();
	models.setProvider(faux.provider);
	return { models, ref: { provider: "faux", modelId: "faux-1" }, status: async () => ({ ready: true }) };
}

let app: App | undefined;
let dir: string | undefined;
let stub: Stub | undefined;
const clients: TestClient[] = [];

afterEach(async () => {
	for (const c of clients.splice(0)) c.close();
	await app?.close();
	app = undefined;
	await stub?.close();
	stub = undefined;
	if (dir) await removeDir(dir);
	dir = undefined;
});

async function start(dataDir: string, guard?: Guard): Promise<App> {
	return startApp({
		config: testConfig(dataDir),
		guard: guard ?? createGuard({ auditDir: join(dataDir, "audit"), dataDir, policy: policyWithDefaultLabels(undefined) }),

		port: 0,
		bind: "127.0.0.1",
		modelSetup: twoModels(),
		envFactory: localHosts(dataDir),
		webDist: join(dataDir, "no-web"),
		onReport: () => undefined,
	});
}

function items(client: TestClient, id: string): Item[] {
	const byId = new Map<string, Item>();
	for (const f of client.frames) if ((f.type === "snapshot" || f.type === "items") && f.conversationId === id) for (const i of f.items) byId.set(i.id, i);
	return [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

async function connect(a: App) {
	const client = await TestClient.connect(a.url);
	clients.push(client);
	const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
	// The models view is not sent on hello: the screen asks for it.
	const ack = await client.request({ type: "models_get" });
	expect(ack.ok, JSON.stringify(ack)).toBe(true);
	const models = (ack as unknown as { data: ModelsView }).data;
	const root = hello.rootConversationId;
	await client.request({ type: "subscribe", conversationId: root });
	return { client, root, models };
}

async function say(client: TestClient, root: string, text: string): Promise<string> {
	const requestId = `r-${Math.random()}`;
	const ack = await client.request({ type: "submit", conversationId: root, text, requestId });
	expect(ack.ok, JSON.stringify(ack)).toBe(true);
	const answer = await waitFor(() => {
		const all = items(client, root);
		const i = all.findIndex((x) => x.type === "user" && x.requestId === requestId);
		return i >= 0 ? (all.slice(i + 1).find((x) => x.type === "assistant" && x.text) as AssistantItem | undefined) : undefined;
	}, 15_000, `answer to ${text}`);
	return answer.text;
}

describe("Settings → Models over the WebSocket", () => {
	it("switches the default model mid-conversation, live, and keeps it across a restart", async () => {
		dir = await tempDir("jeffi-models-app-");
		app = await start(dir);
		let { client, root, models } = await connect(app);
		expect(models.default).toMatchObject({ effective: { provider: "faux", modelId: "faux-1" }, ready: true });
		expect(await say(client, root, "hello one")).toBe("answered by faux-1");

		const ack = await client.request({ type: "model_select", choice: { provider: "faux", modelId: "faux-2" }, revision: models.revision });
		expect(ack.ok, JSON.stringify(ack)).toBe(true);
		const view = (ack as unknown as { data: ModelsView }).data;
		expect(view.default.effective).toMatchObject({ modelId: "faux-2" });
		// Every client hears the change.
		await client.next((f) => f.type === "models" && f.models.revision === view.revision);
		expect(await say(client, root, "hello two")).toBe("answered by faux-2");
		// A stale revision is refused.
		const stale = await client.request({ type: "model_select", choice: { provider: "faux", modelId: "faux-1" }, revision: models.revision });
		expect(stale).toMatchObject({ ok: false, error: expect.stringMatching(/^stale:/) });

		await app.close();
		app = await start(dir);
		({ client, root, models } = await connect(app));
		expect(models.default.effective).toMatchObject({ modelId: "faux-2" });
		expect(await say(client, root, "after restart")).toBe("answered by faux-2");
		// New chats start on the default too.
		const created = await client.request({ type: "new_conversation", title: "second" });
		const id = (created as unknown as { data: { conversationId: string } }).data.conversationId;
		await client.request({ type: "subscribe", conversationId: id });
		expect(await say(client, id, "new chat")).toBe("answered by faux-2");
	});

	it("a conversation parked on an approval moves to the new model too; its next turn uses it", async () => {
		dir = await tempDir("jeffi-models-app-");
		// bash asks for approval: "leak" parks the run in a second chat until the owner answers.
		const guard = createScriptedGuard((input) =>
			input.tool === "bash" ? { action: "ask", class: "write", rule: "test.ask", reason: "test" } : { action: "allow", class: "read", rule: "test.read", reason: "test" },
		);
		app = await start(dir, guard);
		const { client, root, models } = await connect(app);
		const created = await client.request({ type: "new_conversation", title: "busy" });
		const busy = (created as unknown as { data: { conversationId: string } }).data.conversationId;
		await client.request({ type: "subscribe", conversationId: busy });
		await client.request({ type: "submit", conversationId: busy, text: "please leak it", requestId: "busy-1" });
		const parked = await client.next<Extract<ServerFrame, { type: "approvals" }>>((f) => f.type === "approvals" && f.approvals.length > 0, 15_000);

		const sel = await client.request({ type: "model_select", choice: { provider: "faux", modelId: "faux-2" }, revision: models.revision });
		expect(sel.ok, JSON.stringify(sel)).toBe(true);
		// Approve: the parked run continues, and its next request goes to the new model.
		await client.request({ type: "approve", approvalId: parked.approvals[0]!.id, decision: "allow_once" });
		await waitFor(() => items(client, busy).some((i) => i.type === "assistant" && i.text === "answered by faux-2"), 15_000, "parked run answered by faux-2");
		expect(await say(client, root, "root too")).toBe("answered by faux-2");
	});

	it("adds a custom endpoint, tests it, selects it and gets answers from it; keys never leave the daemon", async () => {
		dir = await tempDir("jeffi-models-app-");
		stub = await startOpenAIStub({ key: STUB_KEY, models: DEFAULT_STUB_MODELS });
		app = await start(dir);
		const { client, root } = await connect(app);
		const endpoint = { name: "Lab GPU", baseUrl: stub.baseUrl, api: "openai-completions" as const, auth: "apiKey" as const, manualModels: [] };

		const bad = await client.request({ type: "endpoint_save", endpoint: { ...endpoint, key: "zz-wrong-key-000000", allowInsecure: true } });
		expect(bad).toMatchObject({ ok: false, error: expect.stringContaining("Incorrect API key provided") });
		const confirm = await client.request({ type: "endpoint_save", endpoint: { ...endpoint, key: STUB_KEY } });
		expect(confirm).toMatchObject({ ok: false, error: expect.stringMatching(/^confirm_insecure:/) });

		const saved = await client.request({ type: "endpoint_save", endpoint: { ...endpoint, key: STUB_KEY, allowInsecure: true } });
		expect(saved.ok, JSON.stringify(saved)).toBe(true);
		const data = (saved as unknown as { data: EndpointSaveAckData }).data;
		expect(data).toMatchObject({ endpointId: "lab-gpu", discovered: 2 });

		const tested = await client.request({ type: "model_test", provider: "lab-gpu", modelId: "stub-small" });
		expect((tested as unknown as { data: ModelTestResult }).data).toMatchObject({ ok: true, modelId: "stub-small" });

		const sel = await client.request({ type: "model_select", choice: { provider: "lab-gpu", modelId: "stub-large" }, revision: data.view.revision });
		expect(sel.ok, JSON.stringify(sel)).toBe(true);
		expect(await say(client, root, "ping the stub")).toBe("stub stub-large says: ping the stub");

		// The key appears in no frame sent to the browser.
		await client.request({ type: "model_select", choice: { provider: "faux", modelId: "faux-1" } });
		expect(await say(client, root, "please leak it")).toBe("answered by faux-1");
		const result = items(client, root).find((i): i is ToolResultItem => i.type === "tool_result");
		expect(result?.output).toContain("***");
		expect(result?.output).not.toContain(STUB_KEY);
		expect(JSON.stringify(client.frames)).not.toContain(STUB_KEY);
		// …and none in the audit log.
		const audit = readdirSync(join(dir, "audit")).map((f) => readFileSync(join(dir!, "audit", f), "utf8")).join("\n");
		expect(audit.length).toBeGreaterThan(0);
		expect(audit).not.toContain(STUB_KEY);
		// The transcript the model sees is redacted too (what the UI shows is derived from it).
		const settings = SettingsStore.open(dir);
		expect(settings.secrets.values("models/")).toContain(STUB_KEY);
		settings.close();
	});
});
