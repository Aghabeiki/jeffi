/**
 * Pure helpers of Settings → Models (no React): labels, the endpoint editor's form logic (pin drafts, the replace-whole pins payload, when Connect is allowed) and the model picker
 * filter.
 */
import type { CatalogModel, ChatModelOption, EndpointApi, EndpointInfo, EndpointModelInfo, EndpointModelPins, EndpointReported, KeyStatus, ModelPick, ModelThinkingLevel } from "@jeffi/shared/protocol";
import { MIN_CHAT_WINDOW } from "@jeffi/shared/protocol";

/** Fallbacks the server uses for a custom model with no pin and no reported value (src/models/manager.ts). */
export const DEFAULT_CONTEXT_WINDOW = 32768;
export const DEFAULT_MAX_TOKENS = 8192;

export const API_LABELS: Record<EndpointApi, string> = {
	"openai-completions": "OpenAI chat completions",
	"openai-responses": "OpenAI responses",
	"anthropic-messages": "Anthropic messages",
};

/** What to say of a model whose window is too small to chat on; nothing for one that is large enough, or unknown. */
export function smallWindowNote(model: { contextWindow: number } | undefined): string | undefined {
	return model !== undefined && model.contextWindow < MIN_CHAT_WINDOW ? "Too small for chats." : undefined;
}

/** `…ab12`, the only part of a key the UI ever sees. */
export function maskedKey(key: KeyStatus): string {
	return key.set ? `…${key.last4 ?? "····"}` : "not set";
}

/** Where a key comes from, in a few words. */
export function keySourceLabel(key: KeyStatus): string {
	if (key.source === "saved") return "saved here";
	return "no key: save one here";
}

/** The endpoint status line: `url · N models · keyless|API key|API key missing`. */
export function endpointStatusLine(e: Pick<EndpointInfo, "baseUrl" | "models" | "auth" | "key">): string {
	const n = e.models.length;
	return `${e.baseUrl} · ${n} model${n === 1 ? "" : "s"} · ${e.auth === "keyless" ? "keyless" : e.key.set ? "API key" : "API key missing"}`;
}

/** Same normalization as the server (trailing slashes and whitespace do not make a URL "changed"). */
export function normalizeUrl(raw: string): string {
	return raw.trim().replace(/\/+$/, "");
}

export function isPlainHttp(raw: string): boolean {
	return /^http:\/\//i.test(raw.trim());
}

export function parseIds(text: string): string[] {
	return [...new Set(text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
}

// ------------------------------------------------------------------ limits form (per-model pins)

/** A pin row's raw input state; "" means no pin (the reported value, then the fallback, decides). */
export interface PinDraft {
	context: string;
	maxTokens: string;
	reasoning: "" | "on" | "off";
	image: "" | "on" | "off";
	/** The owner's thinking levels, as typed. */
	efforts: string;
	costInput: string;
	costOutput: string;
}

const tri = (v: boolean | undefined): "" | "on" | "off" => (v === undefined ? "" : v ? "on" : "off");

export function pinDraft(pins: EndpointModelPins | undefined): PinDraft {
	return {
		context: pins?.contextWindow === undefined ? "" : String(pins.contextWindow),
		maxTokens: pins?.maxTokens === undefined ? "" : String(pins.maxTokens),
		reasoning: tri(pins?.reasoning),
		image: tri(pins?.image),
		efforts: pins?.efforts?.join(", ") ?? "",
		costInput: pins?.costInput === undefined ? "" : String(pins.costInput),
		costOutput: pins?.costOutput === undefined ? "" : String(pins.costOutput),
	};
}

export function draftsFor(models: readonly EndpointModelInfo[]): Record<string, PinDraft> {
	return Object.fromEntries(models.map((m) => [m.id, pinDraft(m.pins)]));
}

/** Drafts → the replace-whole payload: a blank field sends nothing and a fully blank model is absent (the un-pin). */
export function pinsPayload(drafts: Record<string, PinDraft>): Record<string, EndpointModelPins> {
	const out: Record<string, EndpointModelPins> = {};
	for (const [id, d] of Object.entries(drafts)) {
		const pin: EndpointModelPins = {};
		if (d.context.trim()) pin.contextWindow = Number(d.context.trim());
		if (d.maxTokens.trim()) pin.maxTokens = Number(d.maxTokens.trim());
		if (d.reasoning !== "") pin.reasoning = d.reasoning === "on";
		if (d.image !== "") pin.image = d.image === "on";
		const efforts = parseIds(d.efforts);
		if (efforts.length > 0) pin.efforts = efforts;
		if (d.costInput.trim()) pin.costInput = Number(d.costInput.trim());
		if (d.costOutput.trim()) pin.costOutput = Number(d.costOutput.trim());
		if (Object.keys(pin).length > 0) Object.defineProperty(out, id, { value: pin, enumerable: true });
	}
	return out;
}

/** First problem in the drafts, checked before sending (the server checks again). */
export function pinsProblem(drafts: Record<string, PinDraft>): string | null {
	for (const [id, d] of Object.entries(drafts)) {
		for (const [field, label] of [
			["context", "context window"],
			["maxTokens", "max output"],
		] as const) {
			const v = d[field].trim();
			if (v && !/^\d+$/.test(v)) return `${id}: ${label} must be a whole number of tokens`;
		}
		for (const [field, label] of [
			["costInput", "input price"],
			["costOutput", "output price"],
		] as const) {
			const v = d[field].trim();
			if (v && !(Number.isFinite(Number(v)) && Number(v) >= 0)) return `${id}: ${label} must be a number of dollars per million tokens`;
		}
	}
	return null;
}

/** The sub-label: which layer decides each limit. */
export function limitSources(m: EndpointModelInfo, d: PinDraft): string {
	const ctx = d.context.trim() ? "user pin" : m.reported.contextWindow ? `reported ${m.reported.contextWindow}` : `fallback ${DEFAULT_CONTEXT_WINDOW}`;
	const out = d.maxTokens.trim() ? "user pin" : m.reported.maxTokens ? `reported ${m.reported.maxTokens}` : `fallback ${DEFAULT_MAX_TOKENS}`;
	return `Context: ${ctx} · Output: ${out}`;
}

/** The reported levels as the owner would type them to get the same, "" when none were reported. */
export function reportedEfforts({ thinking }: EndpointReported): string {
	if (!thinking) return "";
	// A llama.cpp template with levels can be switched off also when it has no word for that.
	const efforts = thinking.format === "chat-template" && !thinking.efforts.includes("none") ? ["none", ...thinking.efforts] : thinking.efforts;
	return efforts.join(", ");
}

// ------------------------------------------------------------------ connect

export interface ConnectState {
	baseUrl: string;
	baseUrl0: string;
	name: string;
	auth: "keyless" | "apiKey";
	key: string;
	keyPresent: boolean;
	keyReuseRequired: boolean;
	reuseKey: boolean;
}

/** The URL differs from the one the saved key belongs to. */
export function changedTarget(s: Pick<ConnectState, "baseUrl" | "baseUrl0">): boolean {
	return s.baseUrl0 !== "" && normalizeUrl(s.baseUrl) !== normalizeUrl(s.baseUrl0);
}

/** The reuse checkbox shows when a saved key would go to a URL it was not entered for. */
export function needsReuse(s: ConnectState): boolean {
	return s.auth === "apiKey" && s.keyPresent && !s.key.trim() && (changedTarget(s) || s.keyReuseRequired);
}

/** The rule: a URL, and either keyless, a typed key, or the saved key (with consent when the URL changed). */
export function canConnect(s: ConnectState): boolean {
	if (!s.baseUrl.trim() || !s.name.trim()) return false;
	if (s.auth === "keyless") return true;
	if (s.key.trim()) return true;
	return s.keyPresent && (!(changedTarget(s) || s.keyReuseRequired) || s.reuseKey);
}

/** Server errors carry a machine prefix: `confirm_insecure: …` asks for the http confirmation, `stale: …` to reload. */
export function errorKind(error: string): { kind: "confirm_insecure" | "stale" | "other"; text: string } {
	const m = /^(confirm_insecure|stale):\s*/.exec(error);
	return m ? { kind: m[1] as "confirm_insecure" | "stale", text: error.slice(m[0].length) } : { kind: "other", text: error };
}

// ------------------------------------------------------------------ model picker

export function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
	if (n >= 1000) return `${Math.round(n / 1000)}k`;
	return String(n);
}

export function formatPrice(m: Pick<CatalogModel, "costInput" | "costOutput">): string {
	if (m.costInput === undefined && m.costOutput === undefined) return "unpriced";
	const f = (v: number | undefined) => (v === undefined ? "?" : v === 0 ? "0" : v < 1 ? v.toFixed(2).replace(/0$/, "") : String(+v.toFixed(2)));
	return `$${f(m.costInput)}/${f(m.costOutput)}`;
}

/** Every word of the query appears in the text. */
export function matchesWords(text: string, query: string): boolean {
	const hay = text.toLowerCase();
	return query.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
}

/** Fuzzy-enough filter: every word must appear in provider, label, id or name. Keeps catalog order. */
export function filterCatalog<M extends ChatModelOption>(catalog: readonly M[], query: string): M[] {
	return catalog.filter((m) => matchesWords(`${m.provider} ${m.providerLabel} ${m.id} ${m.name}`, query));
}

/** Groups by provider, keeping first-seen order. */
export function groupByProvider<M extends ChatModelOption>(models: readonly M[]): { provider: string; label: string; models: M[] }[] {
	const groups = new Map<string, { provider: string; label: string; models: M[] }>();
	for (const m of models) {
		let g = groups.get(m.provider);
		if (!g) groups.set(m.provider, (g = { provider: m.provider, label: m.providerLabel, models: [] }));
		g.models.push(m);
	}
	return [...groups.values()];
}

export function modelLabel(catalog: readonly CatalogModel[], provider: string, modelId: string): string {
	const m = catalog.find((c) => c.provider === provider && c.id === modelId);
	return m ? `${m.providerLabel} / ${m.name}` : `${provider} / ${modelId}`;
}

/** What a pick in the picker saves, for a chat and for an applet: Default takes the effort with it, a model keeps it if it can. */
export function modelChange(model: ChatModelOption | null, thinking: ModelThinkingLevel | undefined): { model: ModelPick | null; thinking: ModelThinkingLevel | null } {
	if (model === null) return { model: null, thinking: null };
	return { model: { provider: model.provider, modelId: model.id }, thinking: thinking && model.thinkingLevels.includes(thinking) ? thinking : null };
}
