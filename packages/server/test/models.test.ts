import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { UserRole } from "@jeffi/shared/protocol";
import type { Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createProvider } from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_ROLES, selectTools } from "../src/agents/roles.ts";
import type { HostConfig } from "../src/config/index.ts";
import { type ConversationMeta, grantCovers, grantScopeFor, sandboxOf, type StandingGrant } from "../src/harness/docs.ts";
import { createPromptExtension, DISCOVERY_RULES, MEMBER_RULES, type PromptOptions, SHORT_HOST_RULES } from "../src/harness/prompt.ts";
import { discoverModels, extractModels, mergeManualModels } from "../src/models/discovery.ts";
import { ModelManager } from "../src/models/manager.ts";
import { KEY_PROVIDERS } from "../src/models/providers.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { checkBaseUrl, isPrivateAddress, normalizeBaseUrl } from "../src/models/url.ts";
import { fauxModels, removeDir, tempDir } from "./helpers.ts";
import { DEFAULT_STUB_MODELS, type Stub, startOpenAIStub } from "./openai-stub.ts";
import { everywhereButSecrets } from "./secret-leaks.ts";

const noDns = async () => {
	throw new Error("no dns in tests");
};

describe("provider table", () => {
	it("every listed provider is a pi-ai built-in with API-key auth and chat models", () => {
		const byId = new Map(builtinProviders().map((p) => [p.id, p]));
		for (const p of KEY_PROVIDERS) {
			const provider = byId.get(p.id);
			expect(provider, p.id).toBeDefined();
			expect(provider!.auth.apiKey, p.id).toBeDefined();
			expect(provider!.getModels().length, p.id).toBeGreaterThan(0);
		}
	});

	it("resolves each provider's key from a saved credential (the environment is never asked)", async () => {
		const { createModels } = await import("@earendil-works/pi-ai");
		for (const p of KEY_PROVIDERS) {
			const provider = builtinProviders().find((b) => b.id === p.id)!;
			const read = async (id: string) => (id === p.id ? ({ type: "api_key", key: "k-test-123456" } as const) : undefined);
			const credentials = { read, list: async () => [{ providerId: p.id, type: "api_key" as const }], modify: read, delete: async () => undefined };
			const models = createModels({ credentials, authContext: { env: async () => undefined, fileExists: async () => false } } as never);
			models.setProvider(provider);
			const auth = await models.getAuth(p.id);
			expect(auth, `${p.id} via a saved key`).toBeDefined();
		}
	});
});

describe("base URL validation", () => {
	it("normalizes and refuses credentials, queries and fragments", () => {
		expect(normalizeBaseUrl(" https://llm.example.com/v1/ ")).toBe("https://llm.example.com/v1");
		expect(normalizeBaseUrl("https://u:p@llm.example.com/v1")).toBe("");
		expect(normalizeBaseUrl("https://llm.example.com/v1?x=1")).toBe("");
		expect(normalizeBaseUrl("ftp://llm.example.com")).toBe("");
	});

	it("classifies private addresses", () => {
		for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.40", "100.100.1.1", "::1", "fd00::1", "fe80::1", "::ffff:192.168.0.2"]) expect(isPrivateAddress(a), a).toBe(true);
		for (const a of ["8.8.8.8", "172.32.0.1", "2001:4860::1", "100.128.0.1"]) expect(isPrivateAddress(a), a).toBe(false);
	});

	it("judges IPv4-mapped IPv6 by the IPv4 address it carries, in every spelling", () => {
		for (const a of ["::ffff:7f00:1", "::ffff:c0a8:2", "[::ffff:a00:1]", "0:0:0:0:0:ffff:7f00:1", "0:0:0:0:0:0:0:1", "[0:0:0:0:0:0:0:1]", "FE80:0:0:0:0:0:0:1"]) expect(isPrivateAddress(a), a).toBe(true);
		for (const a of ["::ffff:808:808", "::ffff:8.8.8.8"]) expect(isPrivateAddress(a), a).toBe(false);
	});

	it("requires https unless a private address is confirmed", async () => {
		expect(await checkBaseUrl("https://api.example.com/v1", false, noDns)).toEqual({ ok: true, baseUrl: "https://api.example.com/v1", insecure: false });
		const unconfirmed = await checkBaseUrl("http://192.168.1.40:8080/v1", false, noDns);
		expect(unconfirmed).toMatchObject({ ok: false, needsConfirmation: true });
		expect(await checkBaseUrl("http://192.168.1.40:8080/v1", true, noDns)).toEqual({ ok: true, baseUrl: "http://192.168.1.40:8080/v1", insecure: true });
		expect(await checkBaseUrl("http://localhost:11434/v1", true, noDns)).toMatchObject({ ok: true, insecure: true });
		expect(await checkBaseUrl("http://8.8.8.8/v1", true, noDns)).toMatchObject({ ok: false });
		expect((await checkBaseUrl("http://8.8.8.8/v1", true, noDns)) as { needsConfirmation?: boolean }).not.toHaveProperty("needsConfirmation");
		expect(await checkBaseUrl("http://ollama.lan/v1", true, async () => ["192.168.1.9"])).toMatchObject({ ok: true });
		expect(await checkBaseUrl("http://mixed.example/v1", true, async () => ["192.168.1.9", "1.1.1.1"])).toMatchObject({ ok: false });
		expect(await checkBaseUrl("https://k:s@api.example.com/v1", false, noDns)).toMatchObject({ ok: false, error: expect.stringContaining("credentials") });
		expect(await checkBaseUrl("", false, noDns)).toMatchObject({ ok: false });
	});
});

describe("discovery", () => {
	let stub: Stub | undefined;
	afterEach(async () => {
		await stub?.close();
		stub = undefined;
	});

	it("reads ids, limits and capabilities from the shapes servers use", () => {
		const models = extractModels(DEFAULT_STUB_MODELS)!;
		expect(models).toEqual([
			{ id: "stub-large", contextWindow: 131072, maxTokens: 16384, image: true, reasoning: true },
			{ id: "stub-small", contextWindow: 16384 },
		]);
		expect(extractModels({ models: ["a", "b"] })).toEqual([{ id: "a" }, { id: "b" }]);
		expect(extractModels({ nope: 1 })).toBeNull();
		expect(mergeManualModels([{ id: "a", contextWindow: 5 }], ["a", "z"])).toEqual([{ id: "a", contextWindow: 5 }, { id: "z" }]);
	});

	it("talks to a real HTTP endpoint: list, 401 with the provider's text, missing list", async () => {
		stub = await startOpenAIStub({ key: "sk-good-key-0000", models: DEFAULT_STUB_MODELS });
		const ok = await discoverModels(stub.baseUrl, "sk-good-key-0000");
		expect(ok).toMatchObject({ ok: true });
		const bad = await discoverModels(stub.baseUrl, "sk-wrong-key-999");
		expect(bad).toMatchObject({ ok: false, status: 401, fatal: true });
		expect((bad as { error: string }).error).toContain("Incorrect API key provided");
		await stub.close();
		stub = await startOpenAIStub({});
		expect(await discoverModels(stub.baseUrl)).toMatchObject({ ok: false, status: 404 });
	});

	it("refuses redirects and reports unreachable endpoints", async () => {
		const redirect = (async () => new Response(null, { status: 302, headers: { location: "https://elsewhere" } })) as typeof fetch;
		expect(await discoverModels("https://x.invalid/v1", undefined, redirect)).toMatchObject({ ok: false, fatal: true });
		const r = await discoverModels("http://127.0.0.1:9/v1");
		expect(r).toMatchObject({ ok: false });
		expect((r as { error: string }).error).toMatch(/Cannot reach/);
	});
});

describe("ModelManager", () => {
	let dir: string;
	let stub: Stub | undefined;
	const KEY = "sk-stub-endpoint-key-7a1f";
	const env: NodeJS.ProcessEnv = { OPENAI_API_KEY: "sk-env-openai-key-abcd" };
	const manager = (base = true) =>
		new ModelManager({ dataDir: dir, env, resolve: noDns, ...(base ? { base: fauxModels().setup } : {}) });

	beforeEach(async () => {
		dir = await tempDir("jeffi-models-");
	});
	afterEach(async () => {
		await stub?.close();
		stub = undefined;
		await removeDir(dir);
	});

	const packageProvider = (fetchModels: () => Promise<Model<"openai-completions">[]>) =>
		createProvider({
			id: "pkg-cli",
			name: "Package CLI",
			baseUrl: "process://pkg",
			auth: { apiKey: { name: "Package", resolve: async () => ({ auth: { apiKey: "ext" }, source: "Package CLI" }) } },
			models: [],
			fetchModels,
			api: openAICompletionsApi(),
		});
	const packageModel: Model<"openai-completions"> = {
		id: "pkg-model",
		name: "Package model",
		api: "openai-completions",
		provider: "pkg-cli",
		baseUrl: "process://pkg",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};

	it("gives every caller a package's models when they ask at the same time", async () => {
		let answer = (_: Model<"openai-completions">[]) => {};
		let started = () => {};
		const fetching = new Promise<void>((resolve) => (started = resolve));
		const m = manager();
		m.setExtensionProviders([
			packageProvider(
				() =>
					new Promise((resolve) => {
						answer = resolve;
						started();
					}),
			),
		]);
		const asked = Promise.all([m.chatModels(), m.chatModels(), m.view()]);
		await fetching;
		// A caller that was not kept waiting has read its list by now. Two, as these have one provider fewer.
		await manager().view();
		await manager().view();
		answer([packageModel]);
		for (const { catalog } of await asked) expect(catalog.map((c) => c.id)).toContain("pkg-model");
	});

	it("lists the models while a package provider never answers", async () => {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(5));
		try {
			const m = manager();
			m.setExtensionProviders([packageProvider(() => new Promise<never>(() => undefined))]);
			expect((await m.chatModels()).catalog.map((c) => c.id)).toContain("faux-1");
		} finally {
			spy.mockRestore();
		}
	});

	it("defaults to the built-in model, then a saved default wins and survives a restart", async () => {
		const m = manager(false);
		expect(m.choice).toEqual({ provider: "anthropic", modelId: "claude-sonnet-5-5" });
		let view = await m.view();
		expect(view.default).toMatchObject({ ready: false, reason: expect.stringContaining("Settings → Models") });
		// The environment's key is ignored; a saved key makes OpenAI available. Select one of its models.
		expect(view.providers.map((p) => p.id)).not.toContain("openai");
		await m.setProviderKey("openai", "sk-saved-openai-key-wxyz");
		view = await m.view();
		expect(view.providers.map((p) => p.id)).toContain("openai");
		const openai = view.catalog.find((c) => c.provider === "openai")!;
		await m.select({ provider: "openai", modelId: openai.id }, view.revision);
		const again = manager(false);
		expect(again.ref).toEqual({ provider: "openai", modelId: openai.id });
		view = await again.view();
		expect(view.default).toMatchObject({ ready: true, effective: { modelId: openai.id } });
	});

	it("keys come from Settings only, never the environment; the view never carries a key", async () => {
		const m = manager();
		let view = await m.view();
		expect(view.providers.find((p) => p.id === "openai")).toBeUndefined();
		expect(view.addable).toContainEqual({ id: "openai", label: "OpenAI" });
		expect(await m.models.getAuth("openai")).toBeUndefined();
		await m.setProviderKey("openai", "sk-saved-openai-key-wxyz");
		view = await m.view();
		expect(view.providers.find((p) => p.id === "openai")!.key).toEqual({ set: true, source: "saved", last4: "wxyz" });
		const auth = await m.models.getAuth("openai");
		expect(auth?.auth.apiKey).toBe("sk-saved-openai-key-wxyz");
		const json = JSON.stringify(view);
		expect(json).not.toContain("sk-saved-openai-key-wxyz");
		expect(json).not.toContain("sk-env-openai-key-abcd");
		await m.setProviderKey("openai", null);
		expect(await m.models.getAuth("openai")).toBeUndefined();
		await expect(m.setProviderKey("openai", "has space in it")).rejects.toThrow(/does not look like/);
		await expect(m.setProviderKey("nope", "sk-1234567890")).rejects.toThrow(/unknown provider/);
	});

	it("keeps keys in the secrets table only (0600 database); settings, other tables and the audit log hold no secret", async () => {
		const m = manager();
		await m.setProviderKey("groq", "gsk-secret-value-123456");
		const settings = SettingsStore.open(dir);
		try {
			expect(settings.secrets.get("models/provider/groq")).toBe("gsk-secret-value-123456");
			const rows = settings.db.prepare("SELECT value FROM settings").all() as { value: string }[];
			expect(JSON.stringify(rows)).not.toContain("gsk-secret-value-123456");
			expect(await everywhereButSecrets(dir, settings.db)).not.toContain("gsk-secret-value-123456");
		} finally {
			settings.close();
		}
		expect(statSync(join(dir, "jeffi.sqlite")).mode & 0o777).toBe(0o600);
		expect(readdirSync(dir).filter((f) => f.endsWith(".json"))).toEqual([]);
		expect(manager().store.keys.providers.groq).toEqual({ key: "gsk-secret-value-123456" });
	});


	it("never logs keys", async () => {
		const spies = (["log", "warn", "error", "info", "debug"] as const).map((k) => vi.spyOn(console, k));
		stub = await startOpenAIStub({ key: KEY, models: DEFAULT_STUB_MODELS });
		const m = manager();
		await m.setProviderKey("mistral", "mistral-secret-key-0001");
		await m.saveEndpoint({ name: "Lab box", baseUrl: stub.baseUrl, api: "openai-completions", auth: "apiKey", key: KEY, allowInsecure: true, manualModels: [] });
		await m.test("lab-box", "stub-small");
		await m.saveEndpoint({ id: "lab-box", name: "Lab box", baseUrl: stub.baseUrl, api: "openai-completions", auth: "apiKey", key: "sk-bad-key-000000", allowInsecure: true, manualModels: [] }).catch(() => undefined);
		const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
		for (const s of spies) s.mockRestore();
		for (const secret of [KEY, "mistral-secret-key-0001", "sk-bad-key-000000"]) expect(logged).not.toContain(secret);
	});

	it("connects a custom endpoint: discovery, pins, test, delete", async () => {
		stub = await startOpenAIStub({ key: KEY, models: DEFAULT_STUB_MODELS });
		const m = manager();
		const draft = { name: "Lab box", baseUrl: `${stub.baseUrl}/`, api: "openai-completions" as const, auth: "apiKey" as const, key: KEY, manualModels: ["extra-model"] };
		await expect(m.saveEndpoint(draft)).rejects.toThrow(/^confirm_insecure:/);
		const saved = await m.saveEndpoint({ ...draft, allowInsecure: true });
		expect(saved).toMatchObject({ endpointId: "lab-box", discovered: 2 });
		let view = await m.view();
		const ep = view.endpoints.find((e) => e.id === "lab-box")!;
		expect(ep).toMatchObject({ baseUrl: stub.baseUrl, insecure: true, key: { set: true, last4: "7a1f", source: "saved" }, keyReuseRequired: false });
		expect(ep.models.map((x) => [x.id, x.manual ?? false])).toEqual([
			["extra-model", true],
			["stub-large", false],
			["stub-small", false],
		]);
		expect(view.catalog.filter((c) => c.provider === "lab-box").map((c) => c.id)).toEqual(["extra-model", "stub-large", "stub-small"]);
		expect(view.catalog.find((c) => c.id === "stub-small")).toMatchObject({ contextWindow: 16384, image: false });
		expect(view.catalog.find((c) => c.id === "stub-small")).not.toHaveProperty("costInput");

		// Pins: blank falls back, a pin wins; no network request.
		const before = stub.requests.length;
		await m.setEndpointLimits("lab-box", { "stub-small": { contextWindow: 8192, maxTokens: 2048, image: true, costInput: 0.5, costOutput: 1.5 } }, view.revision);
		expect(stub.requests.length).toBe(before);
		view = await m.view();
		expect(view.catalog.find((c) => c.id === "stub-small")).toMatchObject({ contextWindow: 8192, maxTokens: 2048, image: true, costInput: 0.5, costOutput: 1.5 });
		await expect(m.setEndpointLimits("lab-box", { "stub-small": { contextWindow: -1 } })).rejects.toThrow(/whole number/);

		// Test connection: a real request with the saved key.
		const ok = await m.test("lab-box", "stub-small");
		expect(ok).toMatchObject({ ok: true, provider: "lab-box", modelId: "stub-small" });
		expect(ok.latencyMs).toBeGreaterThanOrEqual(0);
		expect(ok.reply).toContain("stub stub-small says");
		const chat = stub.requests.find((r) => r.path === "/v1/chat/completions")!;
		expect(chat.auth).toBe(`Bearer ${KEY}`);

		// Reconnect at the same URL keeps the pins.
		await m.saveEndpoint({ ...draft, id: "lab-box", key: "", allowInsecure: true });
		view = await m.view();
		expect(view.endpoints.find((e) => e.id === "lab-box")!.models.find((x) => x.id === "stub-small")!.pins.contextWindow).toBe(8192);

		await m.deleteEndpoint("lab-box", view.revision);
		view = await m.view();
		expect(view.endpoints).toEqual([]);
		expect(m.store.keys.endpoints["lab-box"]).toBeUndefined();
	});

	it("a bad key fails the connect with the provider's text and changes nothing", async () => {
		stub = await startOpenAIStub({ key: KEY, models: DEFAULT_STUB_MODELS });
		const m = manager();
		const rev = m.store.settings.revision;
		await expect(
			m.saveEndpoint({ name: "Lab", baseUrl: stub.baseUrl, api: "openai-completions", auth: "apiKey", key: "sk-wrong-000000", allowInsecure: true, manualModels: ["typed"] }),
		).rejects.toThrow(/HTTP 401: Incorrect API key provided/);
		expect(m.store.settings.revision).toBe(rev);
		expect(m.store.keys.endpoints).toEqual({});
	});

	it("never echoes a typed, unsaved key in the connect error (the endpoint repeats it)", async () => {
		const typed = "plain-unsaved-token-98765";
		const echo = (async () => new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${typed}.` } }), { status: 401 })) as unknown as typeof fetch;
		const m = new ModelManager({ dataDir: dir, env, resolve: noDns, fetch: echo, base: fauxModels().setup });
		const error = await m.saveEndpoint({ name: "Lab", baseUrl: "https://llm.example.com/v1", api: "openai-completions", auth: "apiKey", key: typed, manualModels: [] }).catch((e: Error) => e);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toMatch(/HTTP 401/);
		expect((error as Error).message).not.toContain(typed);
	});

	it("test connection reports the provider's error for a key that stopped working", async () => {
		stub = await startOpenAIStub({ key: KEY, models: DEFAULT_STUB_MODELS });
		const m = manager();
		await m.saveEndpoint({ name: "Lab", baseUrl: stub.baseUrl, api: "openai-completions", auth: "apiKey", key: KEY, allowInsecure: true, manualModels: [] });
		await stub.close();
		stub = await startOpenAIStub({ key: "sk-rotated-key-111", models: DEFAULT_STUB_MODELS, host: "127.0.0.1" });
		// Point the endpoint at the new port with the old key (reuse allowed): requests now get 401 — but discovery
		// fails first, so write the URL directly to simulate a rotated key on the same server.
		m.store.update((s, keys) => {
			s.endpoints[0]!.baseUrl = stub!.baseUrl;
			keys.endpoints.lab!.baseUrl = stub!.baseUrl;
		});
		const fresh = new ModelManager({ dataDir: dir, env, resolve: noDns, base: fauxModels().setup });
		const r = await fresh.test("lab", "stub-small");
		expect(r.ok).toBe(false);
		expect(r.error).toContain("Incorrect API key");
		expect(r.error).not.toContain(KEY);
		const down = await fresh.test("nope");
		expect(down).toMatchObject({ ok: false });
	});

	it("binds an endpoint key to its URL: a changed URL needs a new key or explicit reuse", async () => {
		stub = await startOpenAIStub({ key: KEY, models: DEFAULT_STUB_MODELS });
		const other = await startOpenAIStub({ key: KEY, models: DEFAULT_STUB_MODELS });
		try {
			const m = manager();
			await m.saveEndpoint({ name: "Lab", baseUrl: stub.baseUrl, api: "openai-completions", auth: "apiKey", key: KEY, allowInsecure: true, manualModels: [] });
			const moved = { id: "lab", name: "Lab", baseUrl: other.baseUrl, api: "openai-completions" as const, auth: "apiKey" as const, allowInsecure: true, manualModels: [] };
			await expect(m.saveEndpoint(moved)).rejects.toThrow(/entered for/);
			expect(other.requests).toEqual([]);
			await m.saveEndpoint({ ...moved, reuseKey: true });
			expect(other.requests[0]!.auth).toBe(`Bearer ${KEY}`);
			expect(m.store.keys.endpoints.lab!.baseUrl).toBe(other.baseUrl);
		} finally {
			await other.close();
		}
	});

	it("keyless endpoints, typed ids when there is no /models, and name rules", async () => {
		stub = await startOpenAIStub({});
		const m = manager();
		await expect(m.saveEndpoint({ name: "llama", baseUrl: stub.baseUrl, api: "openai-completions", auth: "keyless", allowInsecure: true, manualModels: [] })).rejects.toThrow(/Enter model ids/);
		const r = await m.saveEndpoint({ name: "llama", baseUrl: stub.baseUrl, api: "openai-completions", auth: "keyless", allowInsecure: true, manualModels: ["qwen3-coder"] });
		expect(r.note).toMatch(/using the ids you typed/);
		const view = await m.view();
		expect(view.endpoints[0]).toMatchObject({ auth: "keyless", key: { set: false } });
		expect(await m.test("llama", "qwen3-coder")).toMatchObject({ ok: true });
		await expect(m.saveEndpoint({ name: "OpenAI", baseUrl: "https://x.example/v1", api: "openai-completions", auth: "keyless", manualModels: ["a"] })).rejects.toThrow(/built-in provider/);
		await expect(m.saveEndpoint({ name: "llama", baseUrl: stub.baseUrl, api: "openai-completions", auth: "keyless", allowInsecure: true, manualModels: ["a"] })).rejects.toThrow(/already exists/);
	});

	it("checks the revision and validates choices", async () => {
		const m = manager();
		const rev = m.store.settings.revision;
		await m.setProviderKey("groq", "gsk-0123456789", rev);
		await expect(m.setProviderKey("groq", null, rev)).rejects.toThrow(/^stale:/);
		await expect(m.select({ provider: "faux", modelId: "missing" })).rejects.toThrow(/no model/);
		await expect(m.select({ provider: "anthropic", modelId: "claude-sonnet-5-5" })).rejects.toThrow(/no key/);
		await m.select({ provider: "faux", modelId: "faux-1" });
		expect(m.choice).toEqual({ provider: "faux", modelId: "faux-1" });
	});
});

// The main model's prompt and sandbox (the model is only as sharp as what it is told and offered).
describe("prompt sharpness and the conversation sandbox", () => {
	const chat: ConversationMeta = { kind: "chat", title: "", origin: "interactive", createdAt: 1, updatedAt: 1 };
	const lab = { name: "lab", host: "10.0.0.1", tier: "lab", tags: [] } as unknown as HostConfig;
	/** The rendered sections of one request (stub read: this conversation's meta). */
	async function render(options: PromptOptions, meta: ConversationMeta = chat): Promise<Record<string, string>> {
		const input = { conversationId: 1, read: { snapshot: async () => meta } } as never;
		const out: Record<string, string> = {};
		for (const s of createPromptExtension(options).sections ?? []) {
			const text = await s.render(input, {} as never);
			if (typeof text === "string") out[s.key] = text;
		}
		return out;
	}
	const count = (text: string, needle: string) => text.split(needle).length - 1;

	it("names each tool once, states each rule once, and drops the 2k host discovery block without hosts or MCP", async () => {
		const bare = await render({ hosts: () => [] });
		const core = `${bare.identity}\n${bare.operating_rules}`;
		for (const tool of ["ha_entities", "ha_control", "ha_history", "ha_trace", "ha_camera_snapshot", "ha_config"]) expect(count(core, tool), tool).toBe(1);
		expect(count(core, "Operating rules:")).toBe(1);
		expect(count(core, "Be concise")).toBe(1);
		expect(count(core, "jeffi-setup")).toBe(1);
		expect(core).not.toMatch(/warm|relaxed|SRE/);
		expect(bare.identity!.indexOf("Safety:")).toBeLessThan(700);
		expect(bare.operating_rules).toContain(SHORT_HOST_RULES);
		expect(bare.operating_rules).not.toContain("Which credential");
		expect(bare.inventory).toBe("The owner's list of hosts is empty.");

		const withHosts = await render({ hosts: () => [lab] });
		expect(withHosts.operating_rules).toContain(DISCOVERY_RULES);
		expect(withHosts.operating_rules).not.toContain(SHORT_HOST_RULES);
		expect(core.length).toBeLessThan(5_000);
		expect(core.length).toBeLessThan(`${withHosts.identity}\n${withHosts.operating_rules}`.length - 1_500);
		// An MCP server (an inventory) brings the full rules back, as does the runtime's own switch.
		expect((await render({ hosts: () => [], mcpInstructions: () => [{ server: "cmdb", text: "Inventory." }] })).operating_rules).toContain(DISCOVERY_RULES);
		expect((await render({ hosts: () => [], hasHostsOrMcp: () => true })).operating_rules).toContain(DISCOVERY_RULES);
		// Sub-agents keep one header, the host rules and the concise rule, without the home or discovery blocks.
		const sub = await render({ hosts: () => [lab] }, { ...chat, kind: "subagent", role: "investigator" });
		expect(count(sub.operating_rules!, "Operating rules:")).toBe(1);
		expect(sub.operating_rules).toContain("Name the host on every action");
		expect(sub.operating_rules).not.toContain("Which credential");
	});

	it("member mode follows the owner's live account through the one sandboxOf", async () => {
		let role: UserRole = "member";
		const options: PromptOptions = { hosts: () => [lab], ownerOf: () => ({ role, canAutomations: false }) };
		const owned = { ...chat, ownerUserId: 7 };
		expect((await render(options, owned)).operating_rules).toBe(MEMBER_RULES);
		expect((await render(options, { ...owned, visibility: "household" })).operating_rules).toBe(MEMBER_RULES);
		expect((await render(options, owned)).inventory).toBeUndefined();
		role = "admin";
		expect((await render(options, owned)).operating_rules).toContain(DISCOVERY_RULES);
		expect((await render({ hosts: () => [lab], ownerOf: () => undefined }, owned)).operating_rules).toBe(MEMBER_RULES);

		const admin = { role: "admin" as const, canAutomations: false };
		const member = { role: "member" as const, canAutomations: true };
		expect(sandboxOf(chat, () => admin)).toEqual({ member: false, automations: false });
		expect(sandboxOf(owned, () => admin)).toEqual({ member: false, automations: false });
		expect(sandboxOf(owned, () => member)).toEqual({ member: true, automations: true });
		expect(sandboxOf(owned, () => ({ ...member, canAutomations: false }))).toEqual({ member: true, automations: false });
		expect(sandboxOf({ ...owned, visibility: "household" }, () => admin)).toEqual({ member: true, automations: false });
		expect(sandboxOf({ ...owned, visibility: "household" }, () => member)).toEqual({ member: true, automations: false });
		expect(sandboxOf({ ...owned, source: "assist" }, () => member)).toEqual({ member: true, automations: false });
		expect(sandboxOf({ ...chat, source: "assist" })).toEqual({ member: true, automations: false });
		expect(sandboxOf(owned, () => ({ ...admin, disabled: true }))).toEqual({ member: true, automations: false });
		expect(sandboxOf(owned, () => undefined)).toEqual({ member: true, automations: false });
		expect(sandboxOf(owned)).toEqual({ member: false, automations: false });
	});

	it("the investigator role reads Home Assistant states, history and traces", () => {
		const investigator = BUILTIN_ROLES.find((r) => r.name === "investigator")!;
		expect(selectTools(investigator, ["bash", "ha_entities", "ha_control", "ha_history", "ha_trace", "ha_config", "ha_camera_snapshot"])).toEqual(["bash", "ha_entities", "ha_history", "ha_trace"]);
		expect(investigator.instructions).toMatch(/Home Assistant entity states, history and automation traces/);
		expect(investigator.access).toBe("read-only");
	});

	it("an ha_control standing grant covers only its own service domain", () => {
		expect(grantScopeFor("ha_control", undefined, undefined)).toBe("ha");
		expect(grantScopeFor("ha_control", undefined, undefined, { service: "light.turn_on", entity_id: "light.desk" })).toBe("ha:light");
		expect(grantScopeFor("ha_control", undefined, undefined, { domain: "script", service: "turn_on" })).toBe("ha:script");
		expect(grantScopeFor("ha_entities", undefined, undefined, { query: "x" })).toBe("ha");
		const scope = (args: Record<string, unknown>) => grantScopeFor("ha_control", undefined, undefined, args)!;
		const grant: StandingGrant = { id: "g", conversationId: 1, tool: "ha_control", host: scope({ service: "light.turn_on" }), class: "write", at: 0, expiresAt: 9e9, callId: "c", grantedBy: 1 };
		const call = (args: Record<string, unknown>) => ({ conversationId: 1, tool: "ha_control", host: scope(args), class: "write" as const, run: { entry: 1, userId: 1 } });
		expect(grantCovers(grant, call({ service: "light.turn_off", entity_id: "light.hall" }), 1, 9e9)).toBe(true);
		expect(grantCovers(grant, call({ domain: "light", service: "toggle" }), 1, 9e9)).toBe(true);
		expect(grantCovers(grant, call({ service: "script.turn_on", entity_id: "script.unlock_all" }), 1, 9e9)).toBe(false);
		expect(grantCovers(grant, call({ service: "valve.open_valve", entity_id: "valve.main" }), 1, 9e9)).toBe(false);
		// homeassistant.* reaches any domain, and an unparsable domain cannot be told apart: never covered.
		const unscoped = { ...grant, host: scope({ domain: "homeassistant", service: "turn_on" }) };
		expect(grantCovers(unscoped, call({ domain: "homeassistant", service: "turn_on" }), 1, 9e9)).toBe(false);
		expect(grantCovers({ ...grant, host: scope({ service: "turn_on" }) }, call({ service: "turn_on" }), 1, 9e9)).toBe(false);
	});
});
