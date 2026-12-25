import type { CatalogModel, EndpointModelInfo, ModelsView, ServerFrame } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { MockModels } from "../../mock/models.ts";
import { initialState, reduce } from "../../state/store.ts";
import {
	canConnect,
	changedTarget,
	draftsFor,
	endpointStatusLine,
	errorKind,
	filterCatalog,
	formatPrice,
	formatTokens,
	groupByProvider,
	keySourceLabel,
	limitSources,
	maskedKey,
	needsReuse,
	parseIds,
	pinDraft,
	pinsPayload,
	pinsProblem,
} from "./models-lib.ts";

const view = (revision: number, mainModel = "m1"): ModelsView => ({
	revision,
	providers: [],
	addable: [],
	endpoints: [],
	catalog: [],
	default: { effective: { provider: "p", modelId: mainModel }, ready: true },
	devFaux: false,
});

describe("models state", () => {
	const hello: ServerFrame = { type: "hello", agent: { name: "jeffi", version: "1", protocol: 1, modelReady: false, vault: "absent" }, hosts: [], conversations: [], rootConversationId: "c1", serverTime: 0 };

	it("stores the view, drops older revisions, and takes readiness from chat_models", () => {
		let s = reduce(initialState(), { type: "frame", frame: hello });
		s = reduce(s, { type: "frame", frame: { type: "models", models: view(3, "new-main") } });
		expect(s.models?.revision).toBe(3);
		expect(s.models?.default.effective.modelId).toBe("new-main");
		const late = reduce(s, { type: "frame", frame: { type: "models", models: view(2, "older") } });
		expect(late).toBe(s);
		expect(reduce(s, { type: "frame", frame: { type: "models", models: view(4) } }).models?.revision).toBe(4);
		const chatModels = { default: { provider: "p", modelId: "m1", name: "M1", ready: true, image: true }, catalog: [] };
		const told = reduce(s, { type: "frame", frame: { type: "chat_models", chatModels } });
		expect(told.chatModels).toBe(chatModels);
		expect(told.agent?.modelReady).toBe(true);
	});

	it("opens and closes the screen", () => {
		const s = reduce(initialState(), { type: "settings_open", section: "models" });
		expect(s.settings?.section).toBe("models");
		expect(reduce(s, { type: "settings_open", section: "models" })).toBe(s);
		expect(reduce(s, { type: "settings_close" }).settings).toBeUndefined();
	});
});

describe("labels", () => {
	it("masks keys and says where they come from", () => {
		expect(maskedKey({ set: true, last4: "ab12", source: "saved" })).toBe("…ab12");
		expect(maskedKey({ set: false, source: "none" })).toBe("not set");
		expect(keySourceLabel({ set: true, last4: "x", source: "saved" })).toBe("saved here");
		expect(keySourceLabel({ set: false, source: "none" })).toBe("no key: save one here");
	});

	it("renders the endpoint status line", () => {
		const models = [{ id: "a", reported: {}, pins: {} }];
		expect(endpointStatusLine({ baseUrl: "http://h/v1", models, auth: "keyless", key: { set: false, source: "none" } })).toBe("http://h/v1 · 1 model · keyless");
		expect(endpointStatusLine({ baseUrl: "u", models: [], auth: "apiKey", key: { set: false, source: "none" } })).toBe("u · 0 models · API key missing");
		expect(endpointStatusLine({ baseUrl: "u", models: [...models, ...models], auth: "apiKey", key: { set: true, last4: "1", source: "saved" } })).toBe("u · 2 models · API key");
	});

	it("formats tokens and prices (unpriced is not $0)", () => {
		expect(formatTokens(1_000_000)).toBe("1M");
		expect(formatTokens(131072)).toBe("131k");
		expect(formatTokens(512)).toBe("512");
		expect(formatPrice({})).toBe("unpriced");
		expect(formatPrice({ costInput: 3, costOutput: 15 })).toBe("$3/15");
		expect(formatPrice({ costInput: 0, costOutput: 0 })).toBe("$0/0");
		expect(formatPrice({ costInput: 0.27, costOutput: 1.1 })).toBe("$0.27/1.1");
	});

	it("reads server error prefixes", () => {
		expect(errorKind("confirm_insecure: http://x is plain http")).toEqual({ kind: "confirm_insecure", text: "http://x is plain http" });
		expect(errorKind("stale: revision 3")).toEqual({ kind: "stale", text: "revision 3" });
		expect(errorKind("HTTP 401: nope")).toEqual({ kind: "other", text: "HTTP 401: nope" });
	});
});

describe("endpoint editor rules", () => {
	const base = { baseUrl: "https://a/v1", baseUrl0: "https://a/v1", name: "A", auth: "apiKey" as const, key: "", keyPresent: true, keyReuseRequired: false, reuseKey: false };

	it("allows Connect with a URL and keyless, a typed key, or the saved key at the same URL", () => {
		expect(canConnect(base)).toBe(true);
		expect(canConnect({ ...base, baseUrl: " " })).toBe(false);
		expect(canConnect({ ...base, name: "" })).toBe(false);
		expect(canConnect({ ...base, keyPresent: false })).toBe(false);
		expect(canConnect({ ...base, keyPresent: false, key: "sk-new" })).toBe(true);
		expect(canConnect({ ...base, keyPresent: false, auth: "keyless" })).toBe(true);
	});

	it("needs consent to send the saved key to a changed URL", () => {
		const moved = { ...base, baseUrl: "https://b/v1" };
		expect(changedTarget(moved)).toBe(true);
		expect(changedTarget({ ...base, baseUrl: "https://a/v1/" })).toBe(false);
		expect(needsReuse(moved)).toBe(true);
		expect(canConnect(moved)).toBe(false);
		expect(canConnect({ ...moved, reuseKey: true })).toBe(true);
		expect(needsReuse({ ...moved, key: "sk-typed" })).toBe(false);
		expect(needsReuse({ ...base, keyReuseRequired: true })).toBe(true);
		expect(changedTarget({ ...base, baseUrl0: "" })).toBe(false);
	});

	it("turns pin drafts into the replace-whole payload", () => {
		const models: EndpointModelInfo[] = [
			{ id: "a", reported: { contextWindow: 65536 }, pins: { maxTokens: 4096, reasoning: false } },
			{ id: "b", reported: {}, pins: {} },
		];
		const drafts = draftsFor(models);
		expect(drafts.a).toEqual({ context: "", maxTokens: "4096", reasoning: "off", image: "", costInput: "", costOutput: "" });
		expect(pinsPayload(drafts)).toEqual({ a: { maxTokens: 4096, reasoning: false } });
		drafts.b = { ...pinDraft(undefined), context: " 8192 ", image: "on", costInput: "0.5", costOutput: "0" };
		drafts.a = pinDraft(undefined);
		expect(pinsPayload(drafts)).toEqual({ b: { contextWindow: 8192, image: true, costInput: 0.5, costOutput: 0 } });
		expect(pinsProblem(drafts)).toBeNull();
		expect(pinsProblem({ b: { ...drafts.b!, context: "8k" } })).toMatch(/whole number/);
		expect(pinsProblem({ b: { ...drafts.b!, costInput: "-1" } })).toMatch(/dollars/);
		expect(limitSources(models[0]!, drafts.a!)).toBe("Context: reported 65536 · Output: fallback 8192");
		expect(limitSources(models[1]!, drafts.b!)).toBe("Context: user pin · Output: fallback 8192");
	});

	it("parses typed model ids", () => {
		expect(parseIds("a, b\n c,,a")).toEqual(["a", "b", "c"]);
	});
});

describe("model picker", () => {
	const cm = (provider: string, id: string): CatalogModel => ({ provider, providerLabel: provider.toUpperCase(), id, name: id, contextWindow: 1, maxTokens: 1, reasoning: false, image: false, thinkingLevels: [] });
	const catalog = [cm("anthropic", "claude-sonnet-5-5"), cm("lab", "qwen3-coder"), cm("anthropic", "claude-haiku-5-5")];

	it("filters by every word and groups by provider in order", () => {
		expect(filterCatalog(catalog, "").length).toBe(3);
		expect(filterCatalog(catalog, "anth haiku").map((m) => m.id)).toEqual(["claude-haiku-5-5"]);
		expect(filterCatalog(catalog, "LAB").map((m) => m.id)).toEqual(["qwen3-coder"]);
		expect(groupByProvider(catalog).map((g) => [g.provider, g.models.length])).toEqual([
			["anthropic", 2],
			["lab", 1],
		]);
	});
});

describe("mock models", () => {
	it("serves a realistic view without keys and follows the protocol's revision rule", () => {
		const sent: ModelsView[] = [];
		const mock = new MockModels((v) => sent.push(v));
		const v = mock.view();
		expect(v.providers.length).toBeGreaterThan(0);
		expect(v.endpoints.some((e) => e.insecure)).toBe(true);
		expect(JSON.stringify(v)).not.toMatch(/sk-|key":"/);
		const acks: unknown[] = [];
		mock.receive({ type: "endpoint_delete", endpointId: "gateway", revision: v.revision - 1 }, (d) => acks.push(d), (e) => acks.push(e));
		expect(String(acks[0])).toMatch(/^stale:/);
		mock.receive({ type: "endpoint_delete", endpointId: "gateway", revision: v.revision }, (d) => acks.push(d), (e) => acks.push(e));
		expect(sent).toHaveLength(1);
		expect(sent[0]!.endpoints.map((e) => e.id)).not.toContain("gateway");
	});
});
