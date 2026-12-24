/**
 * Built-in pi-ai 1.8.0 providers that authenticate with one plain API key, saved in Settings → Models (never read
 * from the environment). Pinned by test/models.test.ts against pi-ai's own provider list, so an upgrade that renames or
 * drops one fails loudly.
 *
 * Left out on purpose: providers that need more than a key (azure: base URL; cloudflare-*: account ids; google-vertex:
 * project + ADC; amazon-bedrock: AWS credentials), OAuth-only ones (openai-codex, github-copilot), and typesafe (no
 * chat models). Subscription/OAuth logins are not offered at all.
 */
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { Api, Model, Provider, ProviderStreams } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import type { EndpointApi, EndpointModelPins } from "@jeffi/shared/protocol";
import { redactText } from "../guard/redact.ts";
import { MASK, type SecretMask } from "../vault/mask.ts";
import type { StoredEndpointModel } from "./store.ts";

export interface BuiltinProviderInfo {
	id: string;
	label: string;
}

export const KEY_PROVIDERS: readonly BuiltinProviderInfo[] = [
	{ id: "anthropic", label: "Anthropic" },
	{ id: "openai", label: "OpenAI" },
	{ id: "google", label: "Google Gemini" },
	{ id: "openrouter", label: "OpenRouter" },
	{ id: "mistral", label: "Mistral" },
	{ id: "xai", label: "xAI" },
	{ id: "deepseek", label: "DeepSeek" },
	{ id: "groq", label: "Groq" },
	{ id: "cerebras", label: "Cerebras" },
	{ id: "together", label: "Together" },
	{ id: "fireworks", label: "Fireworks" },
	{ id: "huggingface", label: "Hugging Face" },
	{ id: "nvidia", label: "NVIDIA NIM" },
	{ id: "vercel-ai-gateway", label: "Vercel AI Gateway" },
	{ id: "baseten", label: "Baseten" },
	{ id: "ant-ling", label: "Ant Ling" },
	{ id: "kimi-coding", label: "Kimi For Coding" },
	{ id: "meta", label: "Meta" },
	{ id: "minimax", label: "MiniMax" },
	{ id: "minimax-cn", label: "MiniMax CN" },
	{ id: "moonshotai", label: "Moonshot AI" },
	{ id: "moonshotai-cn", label: "Moonshot AI CN" },
	{ id: "opencode", label: "OpenCode Zen" },
	{ id: "opencode-go", label: "OpenCode Go" },
	{ id: "qwen-token-plan", label: "Qwen Token Plan Team" },
	{ id: "qwen-token-plan-cn", label: "Qwen Token Plan Team CN" },
	{ id: "qwen-token-plan-individual", label: "Qwen Token Plan Individual" },
	{ id: "qwen-token-plan-individual-cn", label: "Qwen Token Plan Individual CN" },
	{ id: "radius", label: "Radius" },
	{ id: "xiaomi", label: "Xiaomi MiMo" },
	{ id: "xiaomi-token-plan-ams", label: "Xiaomi Token Plan AMS" },
	{ id: "xiaomi-token-plan-cn", label: "Xiaomi Token Plan CN" },
	{ id: "xiaomi-token-plan-sgp", label: "Xiaomi Token Plan SGP" },
	{ id: "zai", label: "Z.AI" },
	{ id: "zai-coding-cn", label: "Z.AI Coding CN" },
];

const BY_ID = new Map(KEY_PROVIDERS.map((p) => [p.id, p]));

export function keyProvider(id: string): BuiltinProviderInfo | undefined {
	return BY_ID.get(id);
}

/** Fresh provider objects for the table above (construction is cheap; the catalogs are loaded once). */
export function keyProviderObjects(): Provider[] {
	return builtinProviders().filter((p) => BY_ID.has(p.id));
}

/** Ids a custom endpoint may not take. */
export const RESERVED_PROVIDER_IDS: ReadonlySet<string> = new Set([
	...builtinProviders().map((p) => p.id),
	"faux",
	"openai-compatible",
	"custom",
]);

// ------------------------------------------------------------------ stateless helpers of ModelManager (manager.ts)

const DEFAULT_CONTEXT_WINDOW = 32_768;
const DEFAULT_MAX_TOKENS = 8_192;

export class ModelError extends Error {
	override name = "ModelError";
}

export function apiFor(api: EndpointApi): ProviderStreams {
	if (api === "openai-responses") return openAIResponsesApi();
	if (api === "anthropic-messages") return anthropicMessagesApi();
	return openAICompletionsApi();
}

/** Effective limits of an endpoint model: pin → reported → default. */
function resolvedLimits(m: StoredEndpointModel): { contextWindow: number; maxTokens: number; reasoning: boolean; image: boolean } {
	const contextWindow = m.pins.contextWindow ?? m.reported.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
	return {
		contextWindow,
		maxTokens: Math.min(m.pins.maxTokens ?? m.reported.maxTokens ?? DEFAULT_MAX_TOKENS, contextWindow),
		reasoning: m.pins.reasoning ?? m.reported.reasoning ?? false,
		image: m.pins.image ?? m.reported.image ?? false,
	};
}

export function toPiModel(ep: { id: string; baseUrl: string; api: EndpointApi }, m: StoredEndpointModel): Model<Api> {
	const l = resolvedLimits(m);
	return {
		id: m.id,
		name: m.id,
		api: ep.api,
		provider: ep.id,
		baseUrl: ep.baseUrl,
		reasoning: l.reasoning,
		input: l.image ? ["text", "image"] : ["text"],
		cost: { input: m.pins.costInput ?? 0, output: m.pins.costOutput ?? 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: l.contextWindow,
		maxTokens: l.maxTokens,
	} as Model<Api>;
}

/** Short, single-line, redacted provider error text. */
/** `unsaved`: a key the owner typed that is not stored yet, so `secrets` does not know it. */
export function cleanError(text: string | undefined, secrets: SecretMask, unsaved?: string): string {
	const typed = unsaved?.trim();
	let t = secrets.apply(redactText((text ?? "unknown error").replace(/\s+/g, " ").trim()));
	if (typed) t = t.split(typed).join(MASK);
	return t.length > 400 ? `${t.slice(0, 397)}…` : t;
}

export function checkPins(pins: EndpointModelPins): EndpointModelPins {
	const out: EndpointModelPins = {};
	const int = (v: unknown, name: string, min: number, max: number) => {
		if (v === undefined || v === null) return undefined;
		if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new ModelError(`${name} must be a whole number between ${min} and ${max}`);
		return v;
	};
	const cost = (v: unknown, name: string) => {
		if (v === undefined || v === null) return undefined;
		if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 10_000) throw new ModelError(`${name} must be a price in USD per million tokens`);
		return v;
	};
	const ctx = int(pins.contextWindow, "Context window", 256, 100_000_000);
	if (ctx !== undefined) out.contextWindow = ctx;
	const max = int(pins.maxTokens, "Max output", 1, 10_000_000);
	if (max !== undefined) out.maxTokens = max;
	if (typeof pins.reasoning === "boolean") out.reasoning = pins.reasoning;
	if (typeof pins.image === "boolean") out.image = pins.image;
	const ci = cost(pins.costInput, "Input price");
	if (ci !== undefined) out.costInput = ci;
	const co = cost(pins.costOutput, "Output price");
	if (co !== undefined) out.costOutput = co;
	return out;
}
