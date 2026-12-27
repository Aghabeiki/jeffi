/**
 * Settings → Models in the in-browser mock: a realistic view (keys from env and saved here, a LAN llama.cpp box, a
 * gateway) and the same frame semantics as src/models on the server. Keys never enter the view; only their last four.
 */
import type { CatalogModel, ChatModels, ClientFrame, EndpointInfo, EndpointModelInfo, Json, KeyStatus, ModelChoice, ModelsClientFrame, ModelsView, ModelTestResult, ModelThinkingLevel } from "@jeffi/shared/protocol";
import { MODEL_FRAME_TYPES } from "@jeffi/shared/protocol";

interface MockProvider {
	id: string;
	label: string;
	key: KeyStatus;
	models: Omit<CatalogModel, "provider" | "providerLabel">[];
}

const m = (id: string, name: string, contextWindow: number, maxTokens: number, costInput: number, costOutput: number, reasoning = true, image = true, ...more: ModelThinkingLevel[]) => {
	const thinkingLevels: ModelThinkingLevel[] = reasoning ? ["off", "minimal", "low", "medium", "high", ...more] : [];
	return { id, name, contextWindow, maxTokens, costInput, costOutput, reasoning, image, thinkingLevels };
};

const CATALOG: Record<string, MockProvider["models"]> = {
	anthropic: [m("claude-opus-5-6", "Claude Opus 5.6", 1_000_000, 64000, 5, 25, true, true, "xhigh", "max"), m("claude-sonnet-5-6", "Claude Sonnet 5.6", 1_000_000, 64000, 3, 15, true, true, "xhigh", "max"), m("claude-haiku-5-5", "Claude Haiku 5.5", 200_000, 32000, 1, 5)],
	openai: [m("gpt-5.4", "GPT-5.4", 400_000, 128000, 1.25, 10), m("gpt-5.4-mini", "GPT-5.4 mini", 400_000, 128000, 0.25, 2)],
	openrouter: [m("deepseek/deepseek-v4", "DeepSeek V4", 163_840, 32768, 0.27, 1.1), m("moonshotai/kimi-k3", "Kimi K3", 262_144, 32768, 0.6, 2.5, true, false), m("qwen/qwen3-coder-plus", "Qwen3 Coder Plus", 262_144, 65536, 0.4, 1.6, false, false)],
	groq: [m("openai/gpt-oss-120b", "GPT OSS 120B", 131_072, 32766, 0.15, 0.6, true, false), m("moonshotai/kimi-k2-instruct", "Kimi K2 Instruct", 131_072, 16384, 1, 3, false, false)],
};

const ADDABLE: [string, string][] = [
	["openai", "OpenAI"],
	["google", "Google Gemini"],
	["mistral", "Mistral"],
	["xai", "xAI"],
	["deepseek", "DeepSeek"],
	["cerebras", "Cerebras"],
	["together", "Together AI"],
	["fireworks", "Fireworks"],
	["huggingface", "Hugging Face"],
	["zai", "Z.ai"],
	["moonshotai", "Moonshot AI"],
	["vercel-ai-gateway", "Vercel AI Gateway"],
];

const epModel = (id: string, reported: EndpointModelInfo["reported"], pins: EndpointModelInfo["pins"] = {}, manual = false): EndpointModelInfo => ({ id, reported, pins, ...(manual ? { manual } : {}) });

export class MockModels {
	private revision = 14;
	private providers: MockProvider[] = [
		{ id: "anthropic", label: "Anthropic", key: { set: true, last4: "x7Qa", source: "saved" }, models: CATALOG.anthropic! },
		{ id: "openrouter", label: "OpenRouter", key: { set: true, last4: "9f2c", source: "saved" }, models: CATALOG.openrouter! },
		{ id: "groq", label: "Groq", key: { set: true, last4: "mT4e", source: "saved" }, models: CATALOG.groq! },
	];
	private endpoints: EndpointInfo[] = [
		{
			id: "lab-gpu",
			name: "Lab GPU",
			baseUrl: "http://192.168.1.40:8080/v1",
			api: "openai-completions",
			auth: "keyless",
			key: { set: false, source: "none" },
			keyReuseRequired: false,
			insecure: true,
			manualModels: [],
			discoveredAt: Date.now() - 3_600_000 * 26,
			models: [
				epModel("qwen3-coder-30b-a3b-instruct-q5_k_m.gguf", { contextWindow: 65536 }, { maxTokens: 8192 }),
				epModel("gpt-oss-20b-mxfp4.gguf", { contextWindow: 131072, reasoning: true, thinking: { efforts: ["low", "medium", "high"], format: "chat-template" } }, { costInput: 0, costOutput: 0 }),
			],
		},
		{
			id: "gateway",
			name: "Gateway",
			baseUrl: "https://llm.internal.example.com/v1",
			api: "openai-completions",
			auth: "apiKey",
			key: { set: true, last4: "41d0", source: "saved" },
			keyReuseRequired: false,
			insecure: false,
			manualModels: ["mistral-small-3.2"],
			discoveredAt: Date.now() - 3_600_000 * 3,
			models: [
				epModel("mistral-small-3.2", {}, {}, true),
				epModel("llama-4-maverick", { contextWindow: 1_048_576, maxTokens: 16384, image: true }),
			],
		},
	];
	private choice: ModelChoice = { provider: "anthropic", modelId: "claude-opus-5-6", thinking: "medium" };

	private readonly broadcast: (view: ModelsView) => void;

	constructor(broadcast: (view: ModelsView) => void) {
		this.broadcast = broadcast;
	}

	static handles(frame: ClientFrame): frame is ModelsClientFrame {
		return (MODEL_FRAME_TYPES as readonly string[]).includes(frame.type);
	}

	/** What everyone is told: the default and the models a chat can pick. */
	chatModels(): ChatModels {
		const catalog = this.catalog();
		const { provider, modelId, thinking } = this.choice;
		const found = catalog.find((x) => x.provider === provider && x.id === modelId);
		return {
			default: { provider, modelId, name: found?.name ?? modelId, ready: found !== undefined, image: found?.image ?? true, ...(thinking ? { thinking } : {}) },
			catalog: catalog.map(({ maxTokens: _m, costInput: _in, costOutput: _out, ...rest }) => rest),
		};
	}

	private catalog(): CatalogModel[] {
		const out: CatalogModel[] = [];
		for (const p of this.providers)
			for (const x of p.models) out.push({ ...x, provider: p.id, providerLabel: p.label });
		for (const e of this.endpoints) {
			if (e.auth === "apiKey" && !e.key.set) continue;
			for (const x of e.models) {
				const efforts = x.pins.efforts ?? x.reported.thinking?.efforts ?? ["low", "medium", "high"];
				const reasoning = x.pins.reasoning ?? x.reported.reasoning ?? false;
				const ctx = x.pins.contextWindow ?? x.reported.contextWindow ?? 32768;
				out.push({
					provider: e.id,
					providerLabel: e.name,
					id: x.id,
					name: x.id,
					contextWindow: ctx,
					maxTokens: Math.min(ctx, x.pins.maxTokens ?? x.reported.maxTokens ?? 8192),
					reasoning,
					image: x.pins.image ?? x.reported.image ?? false,
					thinkingLevels: reasoning ? (efforts.map((word) => (word === "none" ? "off" : word)) as ModelThinkingLevel[]) : [],
					...(x.pins.costInput !== undefined ? { costInput: x.pins.costInput } : {}),
					...(x.pins.costOutput !== undefined ? { costOutput: x.pins.costOutput } : {}),
				});
			}
		}
		return out;
	}

	view(): ModelsView {
		const catalog = this.catalog();
		const ready = catalog.some((x) => x.provider === this.choice.provider && x.id === this.choice.modelId);
		return {
			revision: this.revision,
			providers: this.providers.map((p) => ({ id: p.id, label: p.label, key: p.key, models: p.models.length })),
			addable: ADDABLE.filter(([id]) => !this.providers.some((p) => p.id === id)).map(([id, label]) => ({ id, label })),
			endpoints: this.endpoints,
			catalog,
			default: { effective: this.choice, ready },
			devFaux: false,
		};
	}

	private changed(): ModelsView {
		this.revision++;
		const v = this.view();
		this.broadcast(v);
		return v;
	}

	/** Handles one frame; calls back with the ack. */
	receive(frame: ModelsClientFrame, ack: (data?: Json) => void, nack: (error: string) => void): void {
		const later = (fn: () => void, ms = 350) => setTimeout(fn, ms);
		if (frame.type !== "models_get" && frame.type !== "model_test" && frame.revision !== undefined && frame.revision !== this.revision) {
			return void nack(`stale: settings changed (revision ${this.revision}); reload and retry`);
		}
		const asJson = (v: unknown) => v as Json;
		switch (frame.type) {
			case "models_get":
				return void ack(asJson(this.view()));
			case "model_key": {
				const existing = this.providers.find((p) => p.id === frame.provider);
				if (frame.key === null) {
					if (existing) this.providers = this.providers.filter((p) => p !== existing);
					return void ack(asJson(this.changed()));
				}
				const key = frame.key.trim();
				if (key.length < 8 || /\s/.test(key)) return void nack("That does not look like an API key (8–4096 characters, no spaces).");
				return void later(() => {
					const last4 = key.slice(-4);
					if (existing) existing.key = { set: true, last4, source: "saved" };
					else {
						const add = ADDABLE.find(([id]) => id === frame.provider);
						if (!add) return nack(`unknown provider ${frame.provider}`);
						this.providers.push({ id: add[0], label: add[1], key: { set: true, last4, source: "saved" }, models: CATALOG[add[0]] ?? [m(`${add[0]}-large`, `${add[1]} Large`, 128000, 8192, 1, 4)] });
					}
					ack(asJson(this.changed()));
				});
			}
			case "endpoint_save": {
				const d = frame.endpoint;
				return void later(() => {
					const url = d.baseUrl.trim().replace(/\/+$/, "");
					if (!/^https?:\/\/[^/]+/.test(url)) return nack("Enter an http(s) URL, e.g. https://llm.example.com/v1");
					const http = url.startsWith("http://");
					const privateHost = /^http:\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url);
					if (http && !privateHost) return nack("Plain http is only allowed to loopback or private addresses; use https.");
					if (http && !d.allowInsecure) return nack(`confirm_insecure: ${url} is plain http. Confirm that it is on your own machine or network.`);
					if (d.auth === "apiKey" && d.key && /bad|wrong/.test(d.key))
						return nack("The endpoint rejected the key HTTP 401: Incorrect API key provided: sk-***ng. You can find your API key at https://platform.example.com/keys.");
					const existing = d.id ? this.endpoints.find((e) => e.id === d.id) : undefined;
					const id = existing?.id ?? (d.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "endpoint");
					if (!existing && this.endpoints.some((e) => e.id === id)) return nack(`An endpoint named ${id} already exists.`);
					if (d.auth === "apiKey" && !d.key && !existing?.key.set) return nack("Enter the API key for this endpoint.");
					const discovered = /ollama|11434/.test(url) ? [] : [epModel("qwen3-32b", { contextWindow: 40960, reasoning: true }), epModel("gemma-3-27b-it", { contextWindow: 131072, image: true })];
					if (discovered.length === 0 && d.manualModels.length === 0) return nack("Could not list models at /models (HTTP 404). Enter model ids to use this endpoint.");
					const pins = new Map(existing?.models.map((x) => [x.id, x.pins]));
					const models = [...d.manualModels.filter((x) => !discovered.some((y) => y.id === x)).map((x) => epModel(x, {}, pins.get(x) ?? {}, true)), ...discovered.map((x) => ({ ...x, pins: pins.get(x.id) ?? {} }))];
					const key: KeyStatus = d.auth === "keyless" ? { set: false, source: "none" } : d.key ? { set: true, last4: d.key.slice(-4), source: "saved" } : existing!.key;
					const info: EndpointInfo = { id, name: d.name.trim(), baseUrl: url, api: d.api, auth: d.auth, key, keyReuseRequired: false, insecure: http, manualModels: d.manualModels, discoveredAt: Date.now(), models };
					this.endpoints = existing ? this.endpoints.map((e) => (e.id === id ? info : e)) : [...this.endpoints, info];
					const note = discovered.length === 0 ? "No /models list (HTTP 404); using the ids you typed." : undefined;
					ack(asJson({ view: this.changed(), endpointId: id, discovered: discovered.length, ...(note ? { note } : {}) }));
				}, 900);
			}
			case "endpoint_limits": {
				const e = this.endpoints.find((x) => x.id === frame.endpointId);
				if (!e) return void nack("unknown endpoint");
				e.models = e.models.map((x) => ({ ...x, pins: frame.pins[x.id] ?? {} }));
				return void ack(asJson(this.changed()));
			}
			case "endpoint_delete":
				this.endpoints = this.endpoints.filter((x) => x.id !== frame.endpointId);
				return void ack(asJson(this.changed()));
			case "model_select": {
				const c = frame.choice;
				if (!this.catalog().some((x) => x.provider === c.provider && x.id === c.modelId)) return void nack(`${c.provider} has no model "${c.modelId}"`);
				this.choice = c;
				return void later(() => ack(asJson(this.changed())), 250);
			}
			case "model_test": {
				const cat = this.catalog().filter((x) => x.provider === frame.provider);
				const model = frame.modelId ?? cat[0]?.id ?? "?";
				const started = Date.now();
				const down = frame.provider === "lab-gpu" && model.startsWith("gpt-oss");
				return void later(
					() => {
						const r: ModelTestResult = down
							? { ok: false, provider: frame.provider, modelId: model, error: "Cannot reach http://192.168.1.40:8080/v1: connect ECONNREFUSED 192.168.1.40:8080" }
							: { ok: true, provider: frame.provider, modelId: model, latencyMs: Date.now() - started, reply: "pong" };
						ack(asJson(r));
					},
					frame.provider === "lab-gpu" ? 420 : 780,
				);
			}
		}
	}
}
