/**
 * Model discovery for custom OpenAI-compatible endpoints: GET <baseUrl>/models (the URL as configured, no /v1 added).
 * Redirects are refused, 15 s timeout, 8 MiB body, 10,000 models,
 * `{data:[…]}` / `{models:[…]}` / bare arrays, and limits/capabilities read from the field names servers use in the
 * wild (llama.cpp's `meta.n_ctx`, OpenRouter's `architecture`, vLLM's `max_model_len`, …). Never guesses from names.
 *
 * How a model thinks comes from OpenRouter's `reasoning` object, or for llama.cpp from `GET <server root>/props`
 * (as Pi's llama.cpp provider reads it), under the same limits and within the same 15 s.
 */
import { THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import type { EndpointReported, EndpointThinking } from "@jeffi/shared/protocol";

export interface DiscoveredModel extends EndpointReported {
	id: string;
	/** A llama.cpp model: `ready` answers `/props` without loading anything, `unloaded` is not asked. */
	llama?: "ready" | "unloaded";
}

export type DiscoverResult =
	| { ok: true; models: DiscoveredModel[] }
	/** `fatal`: fails the connect even when model ids were typed (401/403, redirects, size limits). */
	| { ok: false; error: string; status?: number; fatal?: boolean };

export const DISCOVERY_TIMEOUT_MS = 15_000;
export const DISCOVERY_MAX_BYTES = 8 * 1024 * 1024;
export const DISCOVERY_MAX_MODELS = 10_000;
export const EFFORT_MAX_CHARS = 20;
export const EFFORTS_MAX = 10;
const PROPS_AT_ONCE = 4;

class LimitError extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function readBounded(res: Response, max: number): Promise<string> {
	const reader = res.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > max) {
			await reader.cancel().catch(() => undefined);
			throw new LimitError(`The model list is larger than ${Math.round(max / 1024 / 1024)} MiB`);
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** The provider's own error text from a JSON error body, when it has one. */
export function providerErrorText(body: string): string | undefined {
	try {
		const parsed = JSON.parse(body) as unknown;
		if (isRecord(parsed)) {
			const err = parsed.error;
			if (typeof err === "string") return err;
			if (isRecord(err) && typeof err.message === "string") return err.message;
			if (typeof parsed.message === "string") return parsed.message;
			if (typeof parsed.detail === "string") return parsed.detail;
		}
	} catch {
		/* not JSON */
	}
	const text = body.trim();
	return text && text.length < 300 && !text.startsWith("<") ? text : undefined;
}

export async function discoverModels(baseUrl: string, apiKey?: string, fetchImpl: typeof fetch = fetch): Promise<DiscoverResult> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
	const key = apiKey?.trim();
	const get = (url: string) =>
		fetchImpl(url, {
			headers: { accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
			signal: controller.signal,
			redirect: "manual",
		});
	try {
		const res = await get(`${baseUrl}/models`);
		if (res.status >= 300 && res.status < 400) {
			await res.body?.cancel().catch(() => undefined);
			return { ok: false, error: "The endpoint redirected the model list request; redirects are not followed", status: res.status, fatal: true };
		}
		if (!res.ok) {
			const text = await readBounded(res, 64 * 1024).catch(() => "");
			const detail = providerErrorText(text);
			const fatal = res.status === 401 || res.status === 403;
			const what = fatal ? "rejected the key" : "returned";
			return { ok: false, status: res.status, fatal, error: `The endpoint ${what} HTTP ${res.status}${detail ? `: ${detail}` : ""}` };
		}
		const text = await readBounded(res, DISCOVERY_MAX_BYTES);
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			return { ok: false, error: "The /models response was not JSON" };
		}
		const models = extractModels(body);
		if (models === null) return { ok: false, error: "The /models response was not a model list" };
		await askLlama(baseUrl.replace(/\/v1$/, ""), models, get, controller.signal);
		return { ok: true, models };
	} catch (error) {
		if (error instanceof LimitError) return { ok: false, error: error.message, fatal: true };
		if (controller.signal.aborted) return { ok: false, error: `The endpoint did not answer within ${DISCOVERY_TIMEOUT_MS / 1000} s` };
		const cause = (error as { cause?: { code?: string; message?: string } }).cause;
		return { ok: false, error: `Cannot reach the endpoint${cause?.code ? ` (${cause.code})` : cause?.message ? ` (${cause.message})` : ""}` };
	} finally {
		clearTimeout(timer);
	}
}

/** A thinking level in a server's words: one short word. */
export const isEffort = (w: unknown): w is string => typeof w === "string" && w.length > 0 && w.length <= EFFORT_MAX_CHARS && !/\s/.test(w);

/** The server's words, cleaned: each once, not too many. */
function effortWords(list: unknown): string[] {
	if (!Array.isArray(list)) return [];
	return [...new Set(list.filter(isEffort))].slice(0, EFFORTS_MAX);
}

/** OpenRouter: `reasoning.supported_efforts`; unless it is `mandatory`, thinking can also be switched off. */
function openRouterThinking(row: Record<string, unknown>): EndpointThinking | undefined {
	const reasoning = row.reasoning;
	if (!isRecord(reasoning)) return undefined;
	const listed = effortWords(reasoning.supported_efforts);
	if (!listed.some((w) => w !== "none")) return undefined;
	return { efforts: reasoning.mandatory === true ? listed.filter((w) => w !== "none") : effortWords(["none", ...listed]) };
}

/** llama.cpp `/props`: the template's effort levels, else on and off if it reads `enable_thinking`; null: no thinking. */
function thinkingFromProps(props: Record<string, unknown>): EndpointThinking | null {
	const caps = isRecord(props.chat_template_caps) ? props.chat_template_caps : {};
	const efforts = effortWords(caps.reasoning_effort_levels);
	if (THINKING_LEVELS.some((level) => efforts.includes(level))) return { efforts, format: "chat-template" };
	if (typeof props.chat_template === "string" && props.chat_template.includes("enable_thinking")) return { efforts: ["none", "medium"], format: "qwen-chat-template" };
	return null;
}

/** Ask each ready llama.cpp model how it thinks, a few at a time. An answer that fails or is odd leaves the model as listed. */
async function askLlama(root: string, models: DiscoveredModel[], get: (url: string) => Promise<Response>, signal: AbortSignal): Promise<void> {
	const queue = models.filter((m) => m.llama === "ready");
	const worker = async () => {
		for (let model = queue.pop(); model && !signal.aborted; model = queue.pop()) {
			try {
				const res = await get(`${root}/props?${new URLSearchParams({ model: model.id, autoload: "false" })}`);
				if (!res.ok) {
					await res.body?.cancel();
					continue;
				}
				const props = JSON.parse(await readBounded(res, DISCOVERY_MAX_BYTES)) as unknown;
				if (!isRecord(props)) continue;
				const thinking = thinkingFromProps(props);
				if (thinking) Object.assign(model, { reasoning: true, thinking });
				else delete model.reasoning;
			} catch {
				// Only the thinking levels are lost: the model is saved without them, and connecting again asks again.
			}
		}
	};
	await Promise.all(Array.from({ length: PROPS_AT_ONCE }, worker));
}

/** Discovered metadata wins over a typed id of the same name; typed ids the endpoint does not list are added bare. */
export function mergeManualModels(discovered: readonly DiscoveredModel[], manualIds: readonly string[]): DiscoveredModel[] {
	const byId = new Map(discovered.map((m) => [m.id, m]));
	for (const id of manualIds) if (!byId.has(id)) byId.set(id, { id });
	return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function rows(body: unknown): unknown[] | null {
	if (Array.isArray(body)) return body;
	if (isRecord(body)) {
		if (Array.isArray(body.data)) return body.data;
		if (Array.isArray(body.models)) return body.models;
	}
	return null;
}

function detectImage(row: Record<string, unknown>): boolean {
	const arch = isRecord(row.architecture) ? row.architecture : undefined;
	for (const c of [arch?.input_modalities, row.input_modalities, row.modalities, row.supported_modalities, row.capabilities]) {
		if (Array.isArray(c) && c.some((v) => typeof v === "string" && /image|vision/i.test(v))) return true;
	}
	return false;
}

function detectReasoning(row: Record<string, unknown>): boolean {
	for (const key of ["reasoning", "supports_reasoning", "thinking"]) if (row[key] === true) return true;
	const arch = isRecord(row.architecture) ? row.architecture : undefined;
	return [row.supported_parameters, row.capabilities, row.tags, arch?.output_modalities].some(
		(list) => Array.isArray(list) && list.some((v) => typeof v === "string" && (/reasoning/i.test(v) || v.toLowerCase() === "thinking")),
	);
}

function firstPositive(row: Record<string, unknown>, keys: readonly string[]): number | undefined {
	for (const key of keys) {
		const v = row[key];
		if (typeof v === "number" && Number.isInteger(v) && v > 0) return v;
	}
	return undefined;
}

const CONTEXT_KEYS = ["max_input_tokens", "context_length", "context_window", "max_context", "max_model_len", "n_ctx", "max_seq_len", "max_position_embeddings"];
const MAX_TOKEN_KEYS = ["max_output_tokens", "max_completion_tokens"];

export function extractModels(body: unknown): DiscoveredModel[] | null {
	const list = rows(body);
	if (list === null) return null;
	if (list.length > DISCOVERY_MAX_MODELS) throw new LimitError(`The endpoint lists more than ${DISCOVERY_MAX_MODELS} models`);
	const byId = new Map<string, DiscoveredModel>();
	for (const row of list) {
		if (typeof row === "string") {
			if (row.trim()) byId.set(row, { id: row });
			continue;
		}
		if (!isRecord(row) || typeof row.id !== "string" || !row.id.trim()) continue;
		const model: DiscoveredModel = { id: row.id };
		if (detectImage(row)) model.image = true;
		if (detectReasoning(row)) model.reasoning = true;
		const thinking = openRouterThinking(row);
		if (thinking) Object.assign(model, { reasoning: true, thinking });
		if (row.owned_by === "llamacpp") {
			const status = isRecord(row.status) ? row.status.value : undefined;
			model.llama = status === undefined || status === "loaded" || status === "sleeping" ? "ready" : "unloaded";
		}
		const limit = isRecord(row.limit) ? row.limit : {};
		const top = isRecord(row.top_provider) ? row.top_provider : {};
		const context =
			firstPositive(row, CONTEXT_KEYS) ?? (isRecord(row.meta) ? firstPositive(row.meta, ["n_ctx"]) : undefined) ?? firstPositive(limit, ["context"]);
		if (context) model.contextWindow = context;
		const maxTokens = firstPositive(row, MAX_TOKEN_KEYS) ?? firstPositive(limit, ["output"]) ?? firstPositive(top, ["max_completion_tokens"]);
		if (maxTokens) model.maxTokens = maxTokens;
		byId.set(row.id, model);
	}
	return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}
