/**
 * Wire contract for Settings → Models (re-exported from protocol.ts). Additive frames only:
 *
 * - `models_get` acks with the `ModelsView`; every mutation acks with the new view and the server broadcasts a
 *   `models` frame to every admin after any change.
 * - `chat_models` goes to everyone (also right after `hello`): the default and the models a chat can pick, without keys,
 *   addresses or prices. A chat's own pick travels in `conversation_update` and `ConversationSummary`.
 * - Mutations carry the `revision` they were based on; a stale one fails with an error starting `stale:` and the
 *   client reloads. Omitting `revision` skips the check.
 * - API keys travel only client → server (`model_key`, `endpoint_save.endpoint.key`). The server never sends a key
 *   back: a `KeyStatus` says whether one is set, its last four characters, and where it comes from.
 */

import type { ModelThinkingLevel } from "@earendil-works/pi-ai/providers/model-schema";

export type { ModelThinkingLevel };

/** The smallest context window a chat works on: the prompt and tools alone fill much of a smaller one. */
export const MIN_CHAT_WINDOW = 32_000;

export interface KeyStatus {
	set: boolean;
	/** Last four characters of the effective key, when one is set. */
	last4?: string;
	/** saved: entered in the UI (stored in the server's database) · none. */
	source: "saved" | "none";
}

/** A built-in pi-ai provider that authenticates with one API key. */
export interface ProviderRow {
	id: string;
	label: string;
	key: KeyStatus;
	/** Chat models it offers. */
	models: number;
}

export interface EndpointModelPins {
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	image?: boolean;
	/** The owner's own list of thinking levels, in the server's words; "none": thinking can be switched off. */
	efforts?: string[];
	/** USD per million tokens; unset means unpriced (shown as such, not $0). */
	costInput?: number;
	costOutput?: number;
}

/** How a server says a model thinks. */
export interface EndpointThinking {
	/** The server's words for its levels; "none": thinking can be switched off. */
	efforts: string[];
	/** llama.cpp takes the level in the chat template's arguments; unset: the API's own field. */
	format?: "chat-template" | "qwen-chat-template";
}

export interface EndpointReported {
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	image?: boolean;
	thinking?: EndpointThinking;
}

export interface EndpointModelInfo {
	id: string;
	/** What the endpoint reported (empty for typed ids). */
	reported: EndpointReported;
	/** The owner's pins; each unset field falls back to the reported value, then the default. */
	pins: EndpointModelPins;
	/** Typed by the owner, not listed by the endpoint. */
	manual?: boolean;
}

export type EndpointApi = "openai-completions" | "openai-responses" | "anthropic-messages";

export interface EndpointInfo {
	/** Also the pi-ai provider id of its models. */
	id: string;
	name: string;
	baseUrl: string;
	api: EndpointApi;
	auth: "keyless" | "apiKey";
	key: KeyStatus;
	/** A saved key belongs to a different URL than the current one; it is not sent until the owner allows reuse. */
	keyReuseRequired: boolean;
	/** Plain http to a private address, confirmed by the owner. */
	insecure: boolean;
	models: EndpointModelInfo[];
	manualModels: string[];
	discoveredAt?: number;
	/** Why the last connect fell back to typed ids, if it did. */
	discoveryNote?: string;
}

export interface CatalogModel {
	provider: string;
	providerLabel: string;
	id: string;
	name: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	image: boolean;
	thinkingLevels: ModelThinkingLevel[];
	costInput?: number;
	costOutput?: number;
}

export interface ModelChoice {
	provider: string;
	modelId: string;
	thinking?: ModelThinkingLevel;
}

/** A model by its ids. */
export type ModelPick = Pick<ModelChoice, "provider" | "modelId">;

/** A chat's own model; `name` is kept so it can still be named once its provider is gone. */
export type OwnModel = ModelPick & { name: string };

export interface DefaultModelInfo {
	effective: ModelChoice;
	ready: boolean;
	reason?: string;
}

/** What anyone may know about a model a chat can pick. */
export type ChatModelOption = Pick<CatalogModel, "provider" | "providerLabel" | "id" | "name" | "contextWindow" | "reasoning" | "thinkingLevels" | "image">;

export interface ChatModels {
	/** `thinking`: the level chosen for the default model, which chats without their own follow. */
	default: ModelPick & { name: string; ready: boolean; image: boolean; thinking?: ModelThinkingLevel };
	catalog: ChatModelOption[];
}

/**
 * Who may change a chat's model: its own person; in a household chat, and in one without an owner (Main), only an admin;
 * nobody in a sub-agent chat.
 */
export function mayChangeChatModel(chat: { kind: string; visibility?: string; ownerUserId?: number }, actor: { userId?: number; role: string }): boolean {
	if (chat.kind !== "chat") return false;
	if (chat.visibility === "household" || chat.ownerUserId === undefined) return actor.role === "admin";
	return chat.ownerUserId === actor.userId;
}

export function missingModelText(name: string, mayChange: boolean): string {
	return `${name} is not available. ${mayChange ? "Pick another model." : "Ask an admin to pick another model."}`;
}

export interface ModelsView {
	revision: number;
	/** Built-in providers with a key (saved or from the environment). */
	providers: ProviderRow[];
	/** Built-in providers without a key: the "add a provider" menu. */
	addable: { id: string; label: string }[];
	endpoints: EndpointInfo[];
	/** Every model that can run now (its provider has credentials). */
	catalog: CatalogModel[];
	default: DefaultModelInfo;
	/** The scripted dev model (AGENT_DEV_FAUX=1) is registered. */
	devFaux: boolean;
}

/** Connect (add or edit) a custom endpoint: validates the URL, discovers models, then saves. */
export interface EndpointDraft {
	/** Absent: a new endpoint. */
	id?: string;
	name: string;
	baseUrl: string;
	api: EndpointApi;
	auth: "keyless" | "apiKey";
	/** A new key; absent or empty keeps the saved one. */
	key?: string;
	/** Allow the saved key to be sent to a changed URL. */
	reuseKey?: boolean;
	/** The owner confirms plain http to a private address. */
	allowInsecure?: boolean;
	/** Ids to add when the endpoint has no (working) /models. */
	manualModels: string[];
}

export interface ModelTestResult {
	ok: boolean;
	provider: string;
	modelId: string;
	latencyMs?: number;
	/** The provider's error text (redacted). */
	error?: string;
	/** First words of the answer. */
	reply?: string;
}

/** `ack.data` for `endpoint_save`. */
export interface EndpointSaveAckData {
	view: ModelsView;
	endpointId: string;
	discovered: number;
	/** Set when discovery failed and the typed ids were used. */
	note?: string;
}

export type ModelsServerFrame = { type: "models"; models: ModelsView } | { type: "chat_models"; chatModels: ChatModels };

export type ModelsClientFrame =
	| { type: "models_get"; reqId?: string }
	/** Save (`key` non-empty) or delete (`key: null`) a built-in provider's key. */
	| { type: "model_key"; reqId?: string; provider: string; key: string | null; revision?: number }
	| { type: "endpoint_save"; reqId?: string; endpoint: EndpointDraft; revision?: number }
	/** Replace the per-model pins of an endpoint. No network request. */
	| { type: "endpoint_limits"; reqId?: string; endpointId: string; pins: Record<string, EndpointModelPins>; revision?: number }
	| { type: "endpoint_delete"; reqId?: string; endpointId: string; revision?: number }
	/** Set the default model and thinking effort. */
	| { type: "model_select"; reqId?: string; choice: ModelChoice; revision?: number }
	/** A minimal real request; acks with `ModelTestResult` (also when the provider refused). */
	| { type: "model_test"; reqId?: string; provider: string; modelId?: string };

export const MODEL_FRAME_TYPES: readonly ModelsClientFrame["type"][] = ["models_get", "model_key", "endpoint_save", "endpoint_limits", "endpoint_delete", "model_select", "model_test"];
