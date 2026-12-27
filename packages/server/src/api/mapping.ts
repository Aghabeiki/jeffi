/**
 * Committed pi-durable state → protocol shapes. Entries become immutable `Item`s; `pi.live`, `pi.inbox`, `pi.usage`
 * and `pi.agent` become one `Live`. Everything derived from tool arguments or output passes `guard.redact()`.
 */
import { EPISODE_CATEGORIES } from "@jeffi/shared/protocol";
import type {
	ApprovalRequest,
	AssistantItem,
	EpisodeCategory,
	EpisodeFoldItem,
	GuardVerdict,
	Item,
	Json,
	Live,
	LiveToolCall,
	ModelErrorKind,
	QueuedInput,
	RunFailureInfo,
	ToolCall,
	ToolInfo,
	ToolResultItem,
	Usage,
} from "@jeffi/shared/protocol";
import { endedInFault } from "@jeffi/shared/protocol";
import type { AssistantMessage, Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { ConversationView, EntryRecord, InboxState, LiveState, UsageState } from "@earendil-works/pi-durable";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { speakerName } from "../auth/household.ts";
import { attachmentsOf, backgroundOf, typedContent } from "./attachments.ts";
import { redactJson } from "../guard/redact.ts";
import { maskVaultArguments } from "../vault/mask.ts";
import type { Guard } from "../guard/types.ts";

/** Entry kind the server places owner input as (data: `{ requestId, source }`); older entries are plain `pi.user`. */
export const USER_ENTRY_KIND = "jeffi.user";

/** Remembers each tool call's name and arguments from assistant entries, for results and live slots. */
export class CallIndex {
	readonly #calls = new Map<string, { name: string; arguments: Json }>();
	note(entry: EntryRecord): void {
		if (entry.kind !== "pi.assistant") return;
		const message = entry.model?.[0] as AssistantMessage | undefined;
		if (message?.role !== "assistant") return;
		for (const block of message.content) {
			if (block.type === "toolCall") this.#calls.set(block.id, { name: block.name, arguments: block.arguments as Json });
		}
	}
	get(callId: string): { name: string; arguments: Json } | undefined {
		return this.#calls.get(callId);
	}
}

const HARNESS_DIAGNOSTICS: Record<string, string> = {
	blocked: "blocked",
	interrupted: "interrupted",
	aborted: "aborted",
	abandoned: "aborted",
	invalid_arguments: "invalid",
	invalid_park: "invalid",
	tool_unavailable: "invalid",
	restart_limit: "restart_limit",
};

export function textOf(content: string | readonly { type: string; text?: string }[]): string {
	if (typeof content === "string") return content;
	return content.map((item) => (item.type === "text" ? (item.text ?? "") : item.type === "image" ? "[image]" : "")).join("");
}

function obj(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function toolCallsOf(message: AssistantMessage, guard: Guard): ToolCall[] {
	return message.content.flatMap((block) =>
		block.type === "toolCall" ? [{ callId: block.id, name: block.name, arguments: redactJson(maskVaultArguments(block.name, block.arguments as Json), (text) => guard.redact(text)) }] : [],
	);
}

function timestampOf(entry: EntryRecord): number {
	const message = entry.model?.[0] as { timestamp?: number } | undefined;
	return typeof message?.timestamp === "number" ? message.timestamp : 0;
}

/** Who sent a household chat's message, from its `userId` (the conversation passes this only when it is a household chat; a private one passes nothing). */
export type AuthorLookup = (userId: number) => { userId: number; name: string };

/** The lookup of a household conversation (`undefined` for any other): the account's display name, or "former member" once it is deleted. */
export function authorsFor(meta: { visibility?: string } | undefined, auth: { actorById(userId: number): { displayName?: string; username?: string } | undefined }): AuthorLookup | undefined {
	return meta?.visibility === "household" ? (userId) => ({ userId, name: speakerName(auth.actorById(userId)) }) : undefined;
}

/** One entry as zero or one items; `calls` must already have seen the assistant entries before it. `authors` is set for a household conversation only. */
export function entryToItem(entry: EntryRecord, calls: CallIndex, guard: Guard, authors?: AuthorLookup): Item | undefined {
	const id = String(entry.id);
	const at = timestampOf(entry);
	const message = entry.model?.[0];
	switch (entry.kind) {
		case "pi.user":
		case USER_ENTRY_KIND: {
			if (message?.role !== "user") return undefined;
			const data = obj(entry.data);
			const item: Item = { type: "user", id, at, text: textOf(typedContent(message.content, data)), source: typeof data?.source === "string" ? data.source : "owner" };
			const attachments = attachmentsOf(data);
			if (attachments.length > 0) item.attachments = attachments;
			if (typeof data?.requestId === "string") item.requestId = data.requestId;
			// A person's own message in a household chat (not Assist or a sub-agent: they carry another `source`).
			if (authors !== undefined && item.source === "owner" && typeof data?.userId === "number") item.author = authors(data.userId);
			// Someone else's message in a private copy of a household chat keeps its name.
			const from = backgroundOf(data)?.from;
			if (from !== undefined && typeof data?.userId === "number") item.author = { userId: data.userId, name: from };
			return item;
		}
		case "pi.assistant": {
			if (message?.role !== "assistant") return undefined;
			const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
			const thinking = message.content.flatMap((b) => (b.type === "thinking" && !b.redacted ? [b.thinking] : [])).join("\n");
			const item: AssistantItem = { type: "assistant", id, at, text, toolCalls: toolCallsOf(message, guard), model: message.model };
			if (thinking !== "") item.thinking = thinking;
			if (message.stopReason === "aborted" || message.stopReason === "error" || message.stopReason === "length") item.stop = message.stopReason;
			if (message.errorMessage !== undefined) item.errorText = guard.redact(message.errorMessage);
			return item;
		}
		case "pi.tool-result": {
			if (message?.role !== "toolResult") return undefined;
			return toolResultItem(entry, message, calls, guard);
		}
		case "pi.reset": {
			const fold = episodeFoldItem(id, entry.data, guard);
			if (fold !== undefined) return fold;
			const handoff = message?.role === "user" ? textOf(typedContent(message.content, entry.data)) : undefined;
			return { type: "notice", id, at, level: "info", code: "reset", text: handoff ? `Context reset. Handoff: ${handoff}` : "Context reset." };
		}
		case "pi.compaction":
			return { type: "notice", id, at, level: "info", code: "compaction", text: "Earlier conversation was summarized to save context." };
		default:
			return undefined;
	}
}

/** A `pi.reset` written by an episodic fold (src/harness/episodes.ts: `data.kind` "episode_fold"); a manual reset carries no such data. */
function episodeFoldItem(id: string, value: unknown, guard: Guard): EpisodeFoldItem | undefined {
	const data = obj(value);
	if (data?.kind !== "episode_fold" || typeof data.hint !== "string" || !EPISODE_CATEGORIES.includes(data.category as EpisodeCategory)) {
		return undefined;
	}
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
	const item: EpisodeFoldItem = {
		type: "episode",
		id,
		at: num(data.sealedAt),
		kept: data.kept === true,
		category: data.category as EpisodeCategory,
		hint: guard.redact(data.hint),
		firstEntryId: num(data.firstEntryId),
		lastEntryId: num(data.lastEntryId),
	};
	if (typeof data.episodeId === "string") item.episodeId = data.episodeId;
	if (typeof data.summary === "string") item.summary = guard.redact(data.summary);
	return item;
}

function toolResultItem(entry: EntryRecord, message: ToolResultMessage, calls: CallIndex, guard: Guard): ToolResultItem {
	const data = obj(entry.data);
	const diagnostics = (Array.isArray(data?.diagnostics) ? data.diagnostics : []) as { severity?: string; code?: string; message?: string }[];
	// The content ends with the rendered diagnostics block; the UI shows diagnostics separately.
	const content = [...message.content];
	const last = content[content.length - 1];
	if (diagnostics.length > 0 && last?.type === "text" && last.text.startsWith("<harness>")) content.pop();
	const details = obj(message.details) ?? {};
	const call = calls.get(message.toolCallId);
	const item: ToolResultItem = {
		type: "tool_result",
		id: String(entry.id),
		at: message.timestamp,
		callId: message.toolCallId,
		name: message.toolName,
		arguments: call === undefined ? {} : redactJson(maskVaultArguments(call.name, call.arguments as Json), (text) => guard.redact(text)),
		output: guard.redact(textOf(content)),
		isError: message.isError,
	};
	// A result the Harness wrote itself (blocked, invalid, ...) has only its diagnostics as text.
	if (item.output === "" && diagnostics.length > 0) {
		item.output = guard.redact(diagnostics.map((d) => d.message ?? "").filter((m) => m !== "").join("\n"));
	}
	const host = typeof details.host === "string" ? details.host : typeof obj(call?.arguments)?.host === "string" ? (obj(call?.arguments)?.host as string) : undefined;
	if (host !== undefined) item.host = host;
	const harness = diagnostics.find((d) => d.code !== undefined && HARNESS_DIAGNOSTICS[d.code] !== undefined);
	if (harness?.code !== undefined) item.diagnostic = HARNESS_DIAGNOSTICS[harness.code]!;
	if (typeof message.durationMs === "number") item.durationMs = message.durationMs;
	if (typeof details.exitCode === "number") item.exitCode = details.exitCode;
	if (diagnostics.some((d) => d.code === "truncated" || d.code === "output_truncated" || /truncat/i.test(d.code ?? ""))) item.truncated = true;
	if (typeof details.diff === "string") item.diff = guard.redact(details.diff);
	const verdict = obj(details.verdict);
	if (verdict !== undefined && typeof verdict.action === "string") item.verdict = verdict as unknown as GuardVerdict;
	const approval = obj(details.approval);
	if (approval !== undefined && typeof approval.decision === "string") {
		item.approval = {
			decision: approval.decision as NonNullable<ToolResultItem["approval"]>["decision"],
			at: typeof approval.at === "number" ? approval.at : 0,
			...(typeof approval.note === "string" ? { note: approval.note } : {}),
		};
	}
	const child = details.conversationId;
	if (typeof child === "number" || typeof child === "string") item.childConversationId = String(child);
	const info = toolInfo(details);
	if (info !== undefined) item.info = info;
	return item;
}

/** The display facts a tool put in `details.info` (src/agents, src/research, src/mcp, src/memory, src/applets), shallowly checked. */
function toolInfo(details: Record<string, unknown>): ToolInfo | undefined {
	const info = obj(details.info);
	if (info === undefined) return undefined;
	const out: ToolInfo = {};
	const subagent = obj(info.subagent);
	if (subagent !== undefined && typeof subagent.role === "string" && typeof subagent.status === "string") out.subagent = subagent as unknown as NonNullable<ToolInfo["subagent"]>;
	const mcp = obj(info.mcp);
	if (mcp !== undefined && typeof mcp.server === "string" && typeof mcp.tool === "string") out.mcp = { server: mcp.server, tool: mcp.tool, ...(mcp.authRequired === true ? { authRequired: true } : {}) };
	const memory = obj(info.memory);
	if (memory !== undefined && typeof memory.kind === "string") out.memory = memory as unknown as NonNullable<ToolInfo["memory"]>;
	const browser = obj(info.browser);
	if (browser !== undefined && typeof browser.action === "string") out.browser = browser as unknown as NonNullable<ToolInfo["browser"]>;
	const ha = obj(info.ha);
	if (ha !== undefined && typeof ha.kind === "string") out.ha = ha as unknown as NonNullable<ToolInfo["ha"]>;
	const applet = obj(info.applet);
	if (applet !== undefined && [applet.id, applet.version, applet.revision].every((n) => typeof n === "number")) out.applet = applet as unknown as NonNullable<ToolInfo["applet"]>;
	return Object.keys(out).length > 0 ? out : undefined;
}

/** Items for entries in ascending order, noting assistant calls first. */
export function entriesToItems(entries: readonly EntryRecord[], calls: CallIndex, guard: Guard, authors?: AuthorLookup): Item[] {
	const items: Item[] = [];
	for (const entry of entries) {
		calls.note(entry);
		const item = entryToItem(entry, calls, guard, authors);
		if (item !== undefined) items.push(item);
	}
	return items;
}

const EMPTY_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
const OUTPUT_TAIL = 8_000;

function addCounters(total: Usage, usage: UsageState["models"][string]): void {
	total.inputTokens += usage.input ?? 0;
	total.outputTokens += usage.output ?? 0;
	total.cacheReadTokens += usage.cacheRead ?? 0;
	total.cacheWriteTokens += usage.cacheWrite ?? 0;
	total.costUsd += usage.cost?.total ?? 0;
}

function sumUsage(state: UsageState | undefined): Usage {
	const total = { ...EMPTY_USAGE };
	for (const bucket of [state?.models, state?.tools]) {
		for (const usage of Object.values(bucket ?? {})) addCounters(total, usage);
	}
	return total;
}

/** The ledger's per-model buckets (`provider/modelId`), which `pi.usage` already keeps cumulatively. */
function usageByModel(state: UsageState | undefined): Record<string, Usage> | undefined {
	const entries = Object.entries(state?.models ?? {});
	if (entries.length === 0) return undefined;
	return Object.fromEntries(
		entries.map(([model, usage]) => {
			const total = { ...EMPTY_USAGE };
			addCounters(total, usage);
			return [model, total];
		}),
	);
}

/** The person whose message started the run beginning at entry `first` (absent when that entry left the window or was not a person's). */
function runStarter(entries: readonly EntryRecord[], first: number | undefined): number | undefined {
	const entry = entries.find((e) => e.id === first);
	if (entry === undefined || (entry.kind !== "pi.user" && entry.kind !== USER_ENTRY_KIND)) return undefined;
	const userId = (entry.data as { userId?: unknown } | undefined)?.userId;
	return typeof userId === "number" ? userId : undefined;
}

/**
 * Usage of the assistant entries from `first` on (the current or last run). Without a recorded `first`, the entries
 * after the last owner input. Undefined when nothing in the window belongs to a run.
 */
function usageSince(entries: readonly EntryRecord[], first: number | undefined): Usage | undefined {
	let start = first;
	if (start === undefined) {
		for (let i = entries.length - 1; i >= 0; i--) {
			const kind = entries[i]!.kind;
			if (kind === "pi.user" || kind === USER_ENTRY_KIND) {
				start = entries[i]!.id as number;
				break;
			}
		}
	}
	if (start === undefined) return undefined;
	const total = { ...EMPTY_USAGE };
	let any = false;
	for (const entry of entries) {
		if ((entry.id as number) < start || entry.kind !== "pi.assistant") continue;
		const message = entry.model?.[0];
		if (message?.role !== "assistant" || message.usage === undefined) continue;
		any = true;
		total.inputTokens += message.usage.input ?? 0;
		total.outputTokens += message.usage.output ?? 0;
		total.cacheReadTokens += message.usage.cacheRead ?? 0;
		total.cacheWriteTokens += message.usage.cacheWrite ?? 0;
		total.costUsd += message.usage.cost?.total ?? 0;
	}
	return any ? total : undefined;
}

/**
 * Size of the request the next turn will send (pi-durable spec §8.3, its `estimateContext`, which the package does not
 * export): the usage of the newest assistant answer after the head marker (`pi.reset` fold or reset, `pi.compaction`)
 * plus estimates of the messages after it; with no such answer, estimates of the whole active context, marker first.
 * The active context is the marker's message, the entries kept from its `head`, then everything after the marker, so
 * a fold or compaction drops the meter at once instead of when the next answer arrives.
 */
export function nextRequestTokens(entries: readonly EntryRecord[]): number {
	const marker = entries.findLast((entry) => entry.head !== undefined);
	const contributions = activeContributions(entries);
	const active = contributions.map((c) => c.entry);
	const messages = contributions.flatMap((c) => c.messages);
	const after = marker === undefined ? Number.NEGATIVE_INFINITY : (marker.id as number);
	let measured: AssistantMessage | undefined;
	for (let i = active.length - 1; i >= 0 && measured === undefined; i--) {
		if ((active[i]!.id as number) <= after) continue;
		measured = contributions[i]!.messages.findLast((message): message is AssistantMessage => message.role === "assistant" && message.usage !== undefined && calculateContextTokens(message.usage) > 0);
	}
	const from = measured === undefined ? 0 : messages.lastIndexOf(measured) + 1;
	let tokens = measured === undefined ? 0 : calculateContextTokens(measured.usage);
	for (const message of messages.slice(from)) tokens += estimateMessageTokens(message);
	return tokens;
}

/**
 * The entries the model sees, oldest first, each with its messages after its edit: the newest head marker (`pi.reset`
 * fold or reset, `pi.compaction`), then the entries from its `head` on that are not themselves markers. Edits of every
 * entry in that range count, older head markers included (pi-durable `deriveRange`). `entries` ascend by id.
 */
export function activeContributions(entries: readonly EntryRecord[]): { entry: EntryRecord; messages: Message[] }[] {
	const marker = entries.findLast((entry) => entry.head !== undefined);
	const start = marker === undefined ? undefined : (marker.head as number);
	const range = start === undefined ? entries : entries.filter((entry) => (entry.id as number) >= start);
	const edits = new Map<unknown, NonNullable<EntryRecord["edits"]>[number]>();
	for (const entry of range) for (const edit of entry.edits ?? []) edits.set(edit.target, edit);
	const active = marker === undefined ? range : [marker, ...range.filter((entry) => entry.head === undefined)];
	return active.map((entry) => ({ entry, messages: contribute(entry, edits.get(entry.id)) }));
}

/** An aborted, failed or deferred answer is not part of what the model sees again (pi-durable `EXCLUDED_STOP_REASONS`). */
const EXCLUDED_STOP_REASONS: ReadonlySet<string> = new Set(["aborted", "error", "deferred"]);

/** One active entry's model messages after its edit (`omit` / `replace`) and the excluded stop reasons (pi-durable `contribute`). */
function contribute(entry: EntryRecord, edit: NonNullable<EntryRecord["edits"]>[number] | undefined): Message[] {
	if (edit?.action === "omit") return [];
	const messages = (edit?.action === "replace" ? edit.messages : entry.model) ?? [];
	return messages.filter((message) => message.role !== "assistant" || !EXCLUDED_STOP_REASONS.has(message.stopReason));
}

export interface LiveExtras {
	approvals: readonly ApprovalRequest[];
	calls: CallIndex;
	guard: Guard;
	/** First time each tool call / run was seen, for `startedAt`. */
	firstSeen: Map<string, number>;
	model?: string;
	contextWindow?: number;
	/** Who started the run whose first entry is `first`, when that entry is not in the view's window (the hub reads it once per run). */
	starter?: { first: number; userId: number };
}

/** A `Live` as the hub builds it: with the raw starter, which `frameFor` turns into the per-recipient `runOwner`. */
export type HubLive = Live & { startedBy?: number };

function tail(text: string | undefined): string {
	if (text === undefined) return "";
	return text.length > OUTPUT_TAIL ? text.slice(text.length - OUTPUT_TAIL) : text;
}

function seen(map: Map<string, number>, key: string): number {
	let at = map.get(key);
	if (at === undefined) {
		at = Date.now();
		map.set(key, at);
	}
	return at;
}

function modelErrorKind(live: LiveState, detail: string, provider: string | undefined): ModelErrorKind | undefined {
	const tooLong = (errorMessage: string) => isContextOverflow({ stopReason: "error", errorMessage, provider } as AssistantMessage);
	const summary = live.compactionFailure?.error;
	// The error of a run whose summary failed quotes the summary's; an older summary failure is not in it.
	if (summary !== undefined && detail.endsWith(summary)) return tooLong(summary) ? "summary_too_long" : "summary";
	return tooLong(detail) ? "overflow" : undefined;
}

/** Why the newest run ended without an answer, as it is shown; `provider` is the chat's model's. */
export function runFailureOf(live: LiveState, provider: string | undefined, guard: Pick<Guard, "redact">): RunFailureInfo | undefined {
	if (live.runFailure === undefined) return undefined;
	const { reason, detail } = live.runFailure;
	const kind = reason === "model_error" && detail ? modelErrorKind(live, detail, provider) : undefined;
	return { reason, ...(detail ? { detail: guard.redact(detail) } : {}), ...(kind === undefined ? {} : { modelError: kind }) };
}

export function buildLive(view: ConversationView, extras: LiveExtras): HubLive {
	const { guard, calls } = extras;
	const live = (view.docs["pi.live"] ?? {}) as unknown as LiveState;
	const inbox = view.docs["pi.inbox"] as unknown as InboxState | undefined;
	const usage = view.docs["pi.usage"] as unknown as UsageState | undefined;
	const agent = view.docs["pi.agent"] as unknown as { model?: { provider?: string; modelId?: string } } | undefined;
	const running = live.run !== undefined;
	const status: Live["status"] = running
		? extras.approvals.length > 0
			? "waiting_approval"
			: "running"
		: live.runFailure !== undefined && endedInFault(live.runFailure.reason)
			? "failed"
			: "idle";
	const result: HubLive = { status, tools: [], approvals: [...extras.approvals], queue: [], usage: sumUsage(usage) };

	const partial = live.generation?.message as unknown as AssistantMessage | undefined;
	const streamingCalls = new Map<string, ToolCall>();
	if (partial !== undefined && Array.isArray(partial.content)) {
		const text = partial.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
		const thinking = partial.content.flatMap((b) => (b.type === "thinking" && !b.redacted ? [b.thinking] : [])).join("\n");
		const toolCalls = toolCallsOf(partial, guard);
		for (const call of toolCalls) streamingCalls.set(call.callId, call);
		// A drawing still being written is large and not shown yet: every frame would carry all of it again.
		const sent = toolCalls.map((call) => (call.name === "show" ? { ...call, arguments: {} } : call));
		result.streaming = { text, toolCalls: sent, ...(thinking === "" ? {} : { thinking }) };
	}
	if (live.generation?.retry !== undefined) {
		result.retry = { attempt: live.generation.attempt, at: live.generation.retry.at, error: guard.redact(live.generation.retry.error) };
	}

	const approvalByCall = new Map(extras.approvals.map((a) => [a.callId, a]));
	for (const slot of live.tools ?? []) {
		const call = calls.get(slot.callId);
		const args = call?.arguments ?? streamingCalls.get(slot.callId)?.arguments ?? {};
		const tool: LiveToolCall = {
			callId: slot.callId,
			name: slot.name,
			arguments: redactJson(maskVaultArguments(slot.name, args as Json), (text) => guard.redact(text)),
			state: slot.status === "waiting" ? "sleeping" : slot.status,
			output: tail(guard.redact(slot.output ?? "")),
			startedAt: seen(extras.firstSeen, `call:${slot.callId}`),
		};
		const host = obj(args)?.host;
		if (typeof host === "string") tool.host = host;
		const approval = approvalByCall.get(slot.callId);
		if (approval !== undefined) tool.verdict = approval.verdict;
		const slotDetails = obj((slot as { details?: unknown }).details);
		const child = slotDetails?.conversationId;
		if (typeof child === "number" || typeof child === "string") tool.childConversationId = String(child);
		const info = slotDetails === undefined ? undefined : toolInfo(slotDetails);
		if (info !== undefined) tool.info = info;
		result.tools.push(tool);
	}
	for (const slot of live.nestedTools ?? []) {
		const tool: LiveToolCall = {
			callId: slot.callId,
			name: slot.name,
			arguments: redactJson(maskVaultArguments(slot.name, slot.arguments as Json), (text) => guard.redact(text)),
			state: slot.status === "waiting" ? "sleeping" : slot.status,
			output: tail(guard.redact(slot.output ?? "")),
			startedAt: seen(extras.firstSeen, `call:${slot.callId}`),
			parentCallId: slot.parentCallId,
		};
		const host = obj(slot.arguments)?.host;
		if (typeof host === "string") tool.host = host;
		result.tools.push(tool);
	}

	for (const item of inbox?.items ?? []) {
		if (item.mode === "write") continue;
		const data = obj(obj(item.entry)?.data);
		const queued: QueuedInput = {
			id: String(item.id),
			text: textOf(typedContent(item.content as UserMessage["content"], data)),
			mode: item.mode === "steer" ? "steer" : "follow_up",
		};
		if (typeof data?.requestId === "string") queued.requestId = data.requestId;
		const attachments = attachmentsOf(data);
		if (attachments.length > 0) queued.attachments = attachments;
		result.queue.push(queued);
	}

	const failure = running ? undefined : runFailureOf(live, agent?.model?.provider, guard);
	if (failure !== undefined) result.failure = failure;
	if ((live.compactions?.length ?? 0) > 0) result.compacting = true;
	else if (live.compactionFailure !== undefined && live.runFailure === undefined) result.summaryFailed = true;
	if (running) result.startedAt = seen(extras.firstSeen, `run:${live.run!.taskId}`);
	const runFirst = (live.run?.first ?? live.runFailure?.first) as number | undefined;
	// The remembered starter belongs to one run: a later run never inherits it.
	const remembered = extras.starter?.first === runFirst ? extras.starter?.userId : undefined;
	const startedBy = runFirst === undefined ? undefined : (runStarter(view.entries, runFirst) ?? remembered);
	if (startedBy !== undefined) result.startedBy = startedBy;
	const runUsage = usageSince(view.entries, runFirst);
	if (runUsage !== undefined) result.runUsage = runUsage;
	const model = agent?.model?.modelId ?? extras.model;
	if (model !== undefined) result.model = model;

	const byModel = usageByModel(usage);
	if (byModel !== undefined) result.usageByModel = byModel;
	if (extras.contextWindow !== undefined && extras.contextWindow > 0) {
		const used = nextRequestTokens(view.entries);
		if (used > 0) result.contextUsed = Math.min(1, used / extras.contextWindow);
	}
	return result;
}
