/** The mock's runs: starting and finishing one, and the `RunContext` a scenario drives (sleep, think, say, call, tool, approval...). */
import type { ApprovalDecision, ApprovalRequest, FormattedShell, GuardVerdict, HostInfo, Item, Json, LiveToolCall, TargetTier, ToolCall, ToolResultItem, VaultApproval, ModelErrorKind } from "@jeffi/shared/protocol";
import type { Scenario } from "./scenario.ts";
import { pickScenario } from "./scenarios.ts";
import { MockBrowser } from "./browser.ts";
import { MOCK_MODEL, nextId } from "./world.ts";
import type { MockServer } from "./server.ts";

export interface RunContext {
	readonly convId: string;
	readonly text: string;
	sleep(ms: number, label?: string): Promise<void>;
	think(text: string): Promise<void>;
	say(text: string, cps?: number): Promise<void>;
	call(name: string, args: { [k: string]: Json }): Promise<ToolCall>;
	/** Commit the streamed message as an assistant item. */
	commit(extra?: { stop?: "aborted" | "error" | "length"; errorText?: string }): void;
	tool(call: ToolCall, out: ToolOutcome): Promise<ToolResultItem>;
	approval(call: ToolCall, verdict: GuardVerdict, ttlMs: number, label?: string, vault?: VaultApproval, browser?: ApprovalRequest["browser"], formatted?: FormattedShell, home?: ApprovalRequest["home"]): Promise<ApprovalDecision | "expired">;
	/** The note given with the last approval decision. */
	lastNote(): string | undefined;
	/** The mock's browser (status frame, live view). */
	readonly browser: MockBrowser;
	/** Park until the mock vault is unlocked (resolves at once when it already is). */
	vaultUnlocked(call: ToolCall, summary: string): Promise<void>;
	notice(level: "info" | "warn" | "error", code: string, text: string): void;
	retrying(attempt: number, inMs: number, error: string): Promise<void>;
	fail(reason: string, detail?: string, modelError?: ModelErrorKind): void;
	/** A background summary failed; the run goes on. */
	summaryFailed(): void;
	queue(text: string, mode?: "follow_up" | "steer"): void;
	items(items: Item[]): void;
	usage(input: number, output: number): void;
	setHost(name: string, patch: Partial<HostInfo>): void;
}

export interface ToolOutcome {
	output?: string;
	/** Streamed in chunks with this delay between them. */
	chunks?: string[];
	chunkMs?: number;
	label?: string;
	exitCode?: number;
	isError?: boolean;
	diagnostic?: string;
	diff?: string;
	verdict?: GuardVerdict;
	durationMs?: number;
	childConversationId?: string;
	approval?: ToolResultItem["approval"];
	/** Tool-specific details (subagent role/status, web results, MCP server, memory kind). */
	info?: ToolResultItem["info"];
	/** Live info while running (e.g. a subagent's "running" status); defaults to `info`. */
	liveInfo?: ToolResultItem["info"];
}

export interface PendingApproval {
	req: ApprovalRequest;
	resolve: (d: { decision: ApprovalDecision; note?: string } | "expired") => void;
	timer: ReturnType<typeof setTimeout>;
}

export interface Run {
	convId: string;
	aborted: boolean;
	abort: () => void;
	abortWaiters: Set<() => void>;
}

export const TIERS: Record<string, TargetTier> = {};

class Aborted extends Error {}

let lastNote: string | undefined;

	// -------------------------------------------------------------- runs

export function startRun(server: MockServer, convId: string, text: string, scenario?: Scenario, addUser = true, requestId?: string): void {
	const c = server.convs.get(convId)!;
	// In a household chat the sender's name rides along, as the server's mapping does (the mock's people: 1 admin, 2 Robin, 3 Guest).
	const userId = server.opts.userId ?? 1;
	const author = c.summary.visibility === "household" ? { author: { userId, name: userId === 2 ? "Robin" : userId === 3 ? "Guest" : "admin" } } : {};
	if (addUser && text) server.appendItems(convId, [{ type: "user", id: nextId(), at: Date.now(), text, source: "owner", ...author, ...(requestId ? { requestId } : {}) }]);
	if (c.summary.title === "New conversation" && text) {
		c.summary.title = text.length > 42 ? `${text.slice(0, 41)}…` : text;
	}
	const run: Run = { convId, aborted: false, abort: () => {}, abortWaiters: new Set() };
	run.abort = () => {
		if (run.aborted) return;
		run.aborted = true;
		for (const w of run.abortWaiters) w();
	};
	server.runs.set(convId, run);
	c.live.failure = undefined;
	c.live.retry = undefined;
	c.live.startedAt = Date.now();
	c.live.usage = { ...c.live.usage };
	c.live.runUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
	server.setStatus(convId, "running");
	const sc = scenario ?? pickScenario(text);
	const ctx = createRunContext(server, run, text);
	sc.run(ctx)
		.then(() => finishRun(server, run))
		.catch((err: unknown) => {
			if (err instanceof Aborted) {
					const live = c.live;
				for (const t of live.tools) {
					server.appendItems(convId, [{ type: "tool_result", id: nextId(), at: Date.now(), callId: t.callId, name: t.name, arguments: t.arguments, host: t.host, output: t.output, isError: true, diagnostic: "aborted" }]);
				}
				live.tools = [];
				for (const a of live.approvals) {
					const p = server.approvals.get(a.id);
					if (p) clearTimeout(p.timer);
					server.approvals.delete(a.id);
				}
				if (live.approvals.length) server.pushApprovals();
				live.approvals = [];
				const s = live.streaming;
				server.appendItems(convId, [{ type: "assistant", id: nextId(), at: Date.now(), text: s?.text ?? "", thinking: s?.thinking, toolCalls: [], stop: "aborted", model: MOCK_MODEL }]);
				live.streaming = undefined;
				live.failure = { reason: "aborted" };
				finishRun(server, run, true);
			} else {
				console.error("[mock] scenario crashed", err);
				finishRun(server, run);
			}
		});
}

function finishRun(server: MockServer, run: Run, aborted = false): void {
	const c = server.convs.get(run.convId)!;
	if (server.runs.get(run.convId) === run) server.runs.delete(run.convId);
	c.live.streaming = undefined;
	c.live.retry = undefined;
	c.live.startedAt = undefined;
	server.setStatus(run.convId, c.live.failure && !aborted ? "failed" : "idle");
	server.touch(run.convId);
	if (aborted) return;
	const next = c.live.queue.shift();
	if (next) {
		server.touch(run.convId);
		setTimeout(() => startRun(server, run.convId, next.text, undefined, true, next.requestId), 400);
	}
}

function createRunContext(server: MockServer, run: Run, text: string): RunContext {
	const convId = run.convId;
	const c = server.convs.get(convId)!;
	const speed = server.opts.speed ?? 1;
	const freeze = server.opts.freeze;
	const check = () => {
		if (run.aborted) throw new Aborted();
	};
	const sleep = (ms: number, label?: string) =>
		new Promise<void>((resolve, reject) => {
			check();
			const done = () => {
				run.abortWaiters.delete(onAbort);
				resolve();
			};
			const onAbort = () => {
				clearTimeout(t);
				reject(new Aborted());
			};
			run.abortWaiters.add(onAbort);
			const t = label && freeze && label === freeze ? undefined : setTimeout(done, ms * speed);
		});
	const stream = () => (c.live.streaming ??= { text: "", toolCalls: [] });
	const usage = (input: number, output: number) => {
		const u = c.live.usage;
		c.live.usage = {
			...u,
			inputTokens: u.inputTokens + input,
			outputTokens: u.outputTokens + output,
			costUsd: u.costUsd + input * 3e-6 + output * 15e-6,
		};
		c.live.contextUsed = Math.min(0.97, (c.live.contextUsed ?? 0) + input / 400_000);
		const r = c.live.runUsage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
		c.live.runUsage = { ...r, inputTokens: r.inputTokens + input, outputTokens: r.outputTokens + output, costUsd: r.costUsd + input * 3e-6 + output * 15e-6 };
	};

	const ctx: RunContext = {
		convId,
		text,
		sleep,
		lastNote: () => lastNote,
		async think(t) {
			const s = stream();
			s.thinking = "";
			for (const word of t.split(/(?<=\s)/)) {
				s.thinking += word;
				usage(0, 1);
				server.touch(convId);
				await sleep(18);
			}
		},
		async say(t, cps = 160) {
			const s = stream();
			const parts = t.match(/\S+\s*|\s+/g) ?? [];
			let i = 0;
			while (i < parts.length) {
				const n = 1 + Math.floor(Math.random() * 3);
				s.text += parts.slice(i, i + n).join("");
				i += n;
				usage(0, n);
				server.touch(convId);
				await sleep((n * 5 * 1000) / cps);
			}
		},
		async call(name, args) {
			const s = stream();
			const callId = `call-${nextId()}`;
			const call: ToolCall = { callId, name, arguments: args };
			s.toolCalls = [...s.toolCalls, call];
			server.touch(convId);
			await sleep(250);
			return call;
		},
		commit(extra) {
			const s = c.live.streaming;
			if (!s) return;
			server.appendItems(convId, [
				{ type: "assistant", id: nextId(), at: Date.now(), text: s.text, thinking: s.thinking || undefined, toolCalls: s.toolCalls, model: MOCK_MODEL, ...extra },
			]);
			c.live.streaming = undefined;
			usage(1800 + Math.floor(Math.random() * 900), 0);
			server.touch(convId);
		},
		async tool(call, out) {
			check();
			const host = typeof (call.arguments as { host?: unknown }).host === "string" ? ((call.arguments as { host: string }).host) : undefined;
			const startedAt = Date.now();
			let lt: LiveToolCall | undefined = c.live.tools.find((t) => t.callId === call.callId);
			if (!lt) {
				lt = {
					...call,
					host,
					state: "running",
					output: "",
					startedAt,
					verdict: out.verdict,
					...(out.childConversationId ? { childConversationId: out.childConversationId } : {}),
					...(out.liveInfo ?? out.info ? { info: out.liveInfo ?? out.info } : {}),
				};
				c.live.tools = [...c.live.tools, lt];
			}
			lt.state = "running";
			server.touch(convId);
			const chunks = out.chunks ?? (out.output !== undefined ? [out.output] : [""]);
			for (let i = 0; i < chunks.length; i++) {
				await sleep(out.chunkMs ?? 160, i === Math.floor(chunks.length / 2) ? out.label : undefined);
				lt.output = (lt.output + chunks[i]).split("\n").slice(-40).join("\n"); // a tail, like the server
				c.live.tools = c.live.tools.map((t) => (t.callId === call.callId ? { ...lt! } : t));
				server.touch(convId);
			}
			const result: ToolResultItem = {
				type: "tool_result",
				id: nextId(),
				at: Date.now(),
				callId: call.callId,
				name: call.name,
				arguments: call.arguments,
				host,
				output: out.output ?? chunks.join(""),
				isError: out.isError ?? (out.exitCode !== undefined && out.exitCode !== 0),
				diagnostic: out.diagnostic,
				durationMs: out.durationMs ?? Date.now() - startedAt,
				exitCode: out.exitCode,
				diff: out.diff,
				verdict: out.verdict,
				approval: out.approval,
				childConversationId: out.childConversationId,
				info: out.info,
			};
			c.live.tools = c.live.tools.filter((t) => t.callId !== call.callId);
			server.appendItems(convId, [result]);
			server.touch(convId);
			return result;
		},
		vaultUnlocked(call, summary) {
			check();
			if (server.vaultStatus.state === "unlocked") return Promise.resolve();
			const now = Date.now();
			const host = (call.arguments as { host?: string }).host;
			const wait = { id: `vw-${nextId()}`, conversationId: convId, callId: call.callId, tool: call.name, host, summary, createdAt: now, expiresAt: now + 30 * 60_000 };
			server.setVault({ waiting: [...server.vaultStatus.waiting, wait] });
			return new Promise((resolve, reject) => {
				const onAbort = () => {
					off();
					server.setVault({ waiting: server.vaultStatus.waiting.filter((w) => w.id !== wait.id) });
					reject(new Aborted());
				};
				const off = server.addVaultWaiter(() => {
					off();
					run.abortWaiters.delete(onAbort);
					resolve();
				});
				run.abortWaiters.add(onAbort);
			});
		},
		browser: server.browser,
		approval(call, verdict, ttlMs, label, vault, browser, formatted, home) {
			check();
			const host = (call.arguments as { host?: string }).host;
			const now = Date.now();
			const req: ApprovalRequest = {
				id: `appr-${nextId()}`,
				conversationId: convId,
				callId: call.callId,
				tool: vault?.action === "passkey" ? "browser.passkey" : call.name,
				host,
				tier: host ? TIERS[host] : undefined,
				summary: vault?.action === "passkey" && browser ? `Sign in to ${new URL(browser.origin).hostname} with a vault passkey` : String((call.arguments as { command?: string; path?: string }).command ?? (call.arguments as { path?: string }).path ?? (call.name.startsWith("ha_") ? `${call.name} ${JSON.stringify(call.arguments)}` : call.name)),
				arguments: call.arguments,
				verdict,
				createdAt: now,
				expiresAt: now + ttlMs,
				...(vault ? { vault } : {}),
				...(browser ? { browser } : {}),
				...(formatted ? { formatted } : {}),
				...(home ? { home } : {}),
				...(verdict.class === "destructive" || vault?.perUse ? {} : { grant: { minutes: 60, idleMinutes: 15, scope: vault?.action === "privileged" ? ("run" as const) : ("timed" as const) } }),
				...(vault?.action === "privileged" ? { identity: { kind: "privileged" as const, ...(vault.user ? { user: vault.user } : {}), ...(vault.items[0] ? { item: vault.items[0] } : {}) } } : {}),
			};
			c.live.tools = [...c.live.tools.filter((t) => t.callId !== call.callId), { ...call, host, state: "sleeping", output: "", startedAt: now, verdict }];
			c.live.approvals = [...c.live.approvals, req];
			server.setStatus(convId, "waiting_approval");
			server.touch(convId);
			server.pushApprovals();
			void label;
			return new Promise((resolve, reject) => {
				const onAbort = () => reject(new Aborted());
				run.abortWaiters.add(onAbort);
				const finish = (d: { decision: ApprovalDecision; note?: string } | "expired") => {
					run.abortWaiters.delete(onAbort);
					server.approvals.delete(req.id);
					c.live.approvals = c.live.approvals.filter((a) => a.id !== req.id);
					server.setStatus(convId, "running");
					server.pushApprovals();
					server.touch(convId);
					lastNote = d === "expired" ? undefined : d.note;
					resolve(d === "expired" ? "expired" : d.decision);
				};
				const timer = setTimeout(() => finish("expired"), freeze ? 3_600_000 : ttlMs);
				server.approvals.set(req.id, { req, resolve: finish, timer });
			});
		},
		notice(level, code, t) {
			server.appendItems(convId, [{ type: "notice", id: nextId(), at: Date.now(), level, code, text: t }]);
		},
		async retrying(attempt, inMs, error) {
			c.live.retry = { attempt, at: Date.now() + inMs, error };
			server.touch(convId);
			await sleep(inMs, `retry-${attempt}`);
			c.live.retry = undefined;
			server.touch(convId);
		},
		fail(reason, detail, modelError) {
			c.live.failure = { reason, detail, modelError };
			server.touch(convId);
		},
		summaryFailed() {
			c.live.summaryFailed = true;
			server.touch(convId);
		},
		queue(t, mode = "follow_up") {
			c.live.queue = [...c.live.queue, { id: nextId(), text: t, mode }];
			server.touch(convId);
		},
		items(list) {
			server.appendItems(convId, list);
		},
		usage,
		setHost(name, patch) {
			server.setHost(name, patch);
		},
	};
	return ctx;
}
