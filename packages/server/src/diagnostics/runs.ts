/**
 * What a run did, read off the commits pi-durable stores: its start, each model request, each tool call and each
 * compaction, by one `observeCommits` observer; its end by the `onRunEnd` hook. Both only pick fields.
 */
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { type CommitObserver, type CommitPublication, type DocumentCommitChange, defineExtension, type EntryRecord, type Extension, GenerationTask, hook, type LiveState, type RunEnd, type TaskRecord } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { callId, type DiagnosticEvent, type DiagnosticLevel, identifier, providerError } from "./events.ts";

type Run = { first: number | undefined };
type Task = TaskRecord<JsonValue, JsonValue, JsonValue>;
type LiveChange = Extract<DocumentCommitChange, { kind: "change" }>;

/** `pi.live.run` was set by this commit: a new run, not one this process finds already under way after a restart. */
const startsRun = (change: LiveChange): boolean => change.ops.length === 0 || change.ops.some((op) => op[0] === "s" && op[1].length === 1 && op[1][0] === "run");

const runKey = (chatId: number, first: number | undefined): string => `${chatId}:${first ?? 0}`;

export class RunRecorder {
	readonly #record: (event: DiagnosticEvent) => void;
	readonly #now: () => number;
	/** Is this a name on the owner's list of hosts? Set when the recorder is attached. */
	isHost: (name: string) => boolean = () => false;
	/** The run under way in each conversation. */
	readonly #runs = new Map<number, Run>();
	/** When each run started, in this process only: a run that crossed a restart has no duration. */
	readonly #started = new Map<string, number>();
	readonly #attempts = new Map<number, number>();
	/** The inventory host a tool call named, until its result. */
	readonly #hosts = new Map<string, string>();
	/** The newest attempt of each running compaction. */
	readonly #compactions = new Map<number, number>();

	constructor(record: (event: DiagnosticEvent) => void, now: () => number = () => performance.now()) {
		this.#record = record;
		this.#now = now;
	}

	readonly observer: CommitObserver = {
		advance: (publication) => {
			// A throw would detach the observer for good.
			try {
				this.#commit(publication);
			} catch (error) {
				console.error("[diagnostics] a commit could not be read:", error);
			}
		},
		end: () => undefined,
	};

	readonly extension: Extension = defineExtension({
		name: "jeffi-diagnostics",
		hooks: [hook(GenerationTask, { onRunEnd: (end, api) => this.runEnded(api.conversationId, end) })],
	});

	runEnded(chatId: number, end: RunEnd): void {
		const key = runKey(chatId, end.first);
		const started = this.#started.get(key);
		this.#started.delete(key);
		const aborted = end.kind === "unanswered" ? end.reason === "aborted" : end.cut === "aborted";
		this.#record({
			event: "run_end",
			level: aborted ? "warn" : end.kind === "unanswered" || end.cut !== undefined ? "error" : "info",
			chatId,
			runId: end.first,
			entryId: end.last,
			result: end.kind,
			...(end.kind === "unanswered" ? { reason: end.reason } : { cut: end.cut }),
			durationMs: started === undefined ? undefined : Math.round(this.#now() - started),
		});
	}

	#commit(publication: CommitPublication): void {
		const created = new Set<number>();
		const live: LiveChange[] = [];
		const entries: EntryRecord[] = [];
		const tasks: Task[] = [];
		for (const change of publication.changes) {
			if (change.type === "conversation") created.add(change.value.id);
			else if (change.type === "entry") entries.push(change.value);
			else if (change.type === "task") tasks.push(change.value);
			else if (change.type === "document" && change.kind === "change" && change.record.kind === "pi.live") live.push(change);
		}
		const states = new Map<number, LiveState>(live.map((change) => [change.conversationId!, change.value as unknown as LiveState]));
		// An entry belongs to the run that was under way before this commit; a commit may end one run and start the next.
		const runOf = (chatId: number) => this.#runs.get(chatId)?.first ?? states.get(chatId)?.run?.first;
		// The entries of a conversation this very commit created are copies of another's, not work of its own.
		for (const entry of entries.sort((a, b) => a.id - b.id)) {
			if (!created.has(entry.conversationId)) this.#entry(entry, runOf(entry.conversationId));
		}
		for (const task of tasks) if (task.kind === "pi.compaction") this.#compaction(task, runOf(task.conversationId));
		for (const change of live) this.#live(change);
	}

	#live(change: LiveChange): void {
		const chatId = change.conversationId!;
		const state = change.value as unknown as LiveState;
		for (const status of state.compactions ?? []) this.#compactions.set(status.taskId, status.attempt);
		const generation = state.generation;
		if (generation === undefined) this.#attempts.delete(chatId);
		else this.#attempts.set(chatId, generation.attempt + (generation.retry === undefined ? 0 : 1));
		if (state.run === undefined) {
			this.#runs.delete(chatId);
			return;
		}
		const current = this.#runs.get(chatId);
		const first = state.run.first;
		this.#runs.set(chatId, { first });
		if (current !== undefined && (current.first === first || current.first === undefined)) {
			// A run that had no first entry gets one with its first tool-calling answer.
			const at = this.#started.get(runKey(chatId, current.first));
			if (current.first !== first && at !== undefined) {
				this.#started.delete(runKey(chatId, current.first));
				this.#started.set(runKey(chatId, first), at);
			}
		} else if (current !== undefined || startsRun(change)) {
			this.#started.set(runKey(chatId, first), this.#now());
			this.#record({ event: "run_start", level: "info", chatId, runId: first, entryId: first });
		}
	}

	#entry(entry: EntryRecord, runId: number | undefined): void {
		const message = entry.model?.[0];
		const ids = { chatId: entry.conversationId, runId, entryId: entry.id };
		if (entry.kind === "pi.assistant" && message?.role === "assistant") this.#request(ids, message);
		else if (entry.kind === "pi.tool-result" && message?.role === "toolResult") this.#toolCall(ids, message, entry.data);
	}

	#request(ids: { chatId: number; runId: number | undefined; entryId: number }, message: AssistantMessage): void {
		for (const block of message.content) {
			const host = block.type === "toolCall" ? (block.arguments as { host?: unknown }).host : undefined;
			if (block.type === "toolCall" && typeof host === "string" && this.isHost(host)) this.#hosts.set(`${ids.chatId}:${block.id}`, host);
		}
		const level: DiagnosticLevel = message.stopReason === "error" ? "error" : message.stopReason === "aborted" ? "warn" : "info";
		this.#record({
			event: "model_request",
			level,
			...ids,
			provider: identifier(message.provider),
			// The configured id, not text the model wrote; ids such as `vendor/model` are kept as they are.
			model: message.model,
			attempt: this.#attempts.get(ids.chatId) ?? 1,
			durationMs: message.durationMs,
			inputTokens: message.usage?.input,
			outputTokens: message.usage?.output,
			cacheReadTokens: message.usage?.cacheRead,
			cacheWriteTokens: message.usage?.cacheWrite,
			stopReason: message.stopReason,
			...providerError(message.errorMessage),
		});
	}

	#toolCall(ids: { chatId: number; runId: number | undefined; entryId: number }, message: ToolResultMessage, data: unknown): void {
		const diagnostics = (data as { diagnostics?: { code?: unknown }[] } | undefined)?.diagnostics ?? [];
		const codes = diagnostics.flatMap((diagnostic) => identifier(diagnostic.code) ?? []);
		const details = message.details as { host?: unknown; exitCode?: unknown } | undefined;
		const key = `${ids.chatId}:${message.toolCallId}`;
		const named = this.#hosts.get(key) ?? details?.host;
		this.#hosts.delete(key);
		this.#record({
			event: "tool_call",
			level: message.isError ? "warn" : "info",
			...ids,
			// The model wrote the name of a tool that does not exist.
			tool: codes.includes("tool_unavailable") ? undefined : identifier(message.toolName),
			host: typeof named === "string" && this.isHost(named) ? named : undefined,
			toolCallId: callId(message.toolCallId),
			durationMs: message.durationMs,
			ok: !message.isError,
			codes: codes.length === 0 ? undefined : codes,
			exitCode: typeof details?.exitCode === "number" ? details.exitCode : undefined,
		});
	}

	/** The model calls of a compaction are not requests of the chat: only how it ended is recorded. */
	#compaction(task: Task, runId: number | undefined): void {
		if (task.state.status !== "terminal") return;
		const outcome = task.state.outcome;
		const attempt = this.#compactions.get(task.id) ?? 1;
		this.#compactions.delete(task.id);
		const result = outcome.status !== "completed" ? outcome.status : Object.keys((outcome.result ?? {}) as object).length > 0 ? "summarized" : "nothing";
		const error = "error" in outcome ? outcome.error : undefined;
		this.#record({
			event: "compaction",
			level: result === "summarized" || result === "nothing" ? "info" : result === "aborted" ? "warn" : "error",
			chatId: task.conversationId,
			runId,
			entryId: outcome.status === "completed" ? (outcome.result as { entryId?: number } | null)?.entryId : undefined,
			trigger: identifier((task.input as { reason?: unknown }).reason),
			result,
			attempt,
			reason: identifier((error?.detail as { reason?: unknown } | undefined)?.reason),
			...providerError(error?.message.replace(/^Summarization failed: /, "")),
		});
	}
}
