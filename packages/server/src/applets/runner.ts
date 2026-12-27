/**
 * Runs one applet body in a fresh sandbox: `run`, or `forPerson` when `person` is given. It answers the helpers the
 * body calls, records its steps, calls (record.ts) and log lines, and returns only redacted text. A run is over when every host call it
 * made has settled, also after a timeout. What the body returns and exposes keeps ordinary words: only the applet's own
 * secrets are masked there. Steps, calls, log lines and errors also get the pattern redaction.
 */
import type { AppletCall, AppletStep, Json } from "@jeffi/shared/protocol";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { randomInt } from "node:crypto";
import { SecretMask } from "../vault/mask.ts";
import { type AiLimits, type AppletModel, type AppletModels, createAi } from "./ai.ts";
import { ANSWER_MAX_BYTES, haCall, haRead, httpRequest, type RunnerHa } from "./calls.ts";
import { instantFrom, localTime } from "./clock.ts";
import { dayIn } from "./model.ts";
import { bodyLine, checkBody, frame, HOST_GLOBAL } from "./prelude.ts";
import { callRecord, maskedAgain, redactedForms, shortened } from "./record.ts";
import { checkSensorSize } from "./state.ts";
import { workTurns } from "./turns.ts";

const LOG_MAX_CHARS = 256 * 1024;
const LOG_MAX_LINES = 5000;
const STEPS_MAX = 1000;
/** Of a step's name and of the reason it was skipped. */
const STEP_TEXT_MAX = 200;
/** Of an error's text. */
export const ERROR_MAX = 4000;
const CALLS_MAX = 10_000;
const UNCOUNTED: ReadonlySet<string> = new Set(["log", "idle", "step.start", "step.end", "step.skip"]);
const TOO_MANY_CALLS = "Too many calls: a run can make at most 10,000.";
/** Of a call that did not start before the run ended. Nothing reads it. */
const ENDED = { ok: false, error: { message: "the run has ended" } };
const TOO_LARGE = "What the applet returned is over 2 MB. Return less.";
const TIMED_OUT = "Timed out. The last call may still have happened.";
const EXITED = "exit() is not one of the helpers: the run ended without waiting for its calls";

export interface RunnerDeps {
	ha: RunnerHa;
	models: AppletModels;
	/** The daemon's redaction (`Guard.redact`). */
	redact: (text: string) => string;
	fetch: typeof fetch;
	now?: () => number;
	/** Ends the script, as a try of a draft does when its time is up. */
	signal?: AbortSignal;
	/** The script's clock reads `now()`, not the machine's: for a try at a chosen time. */
	scriptClock?: boolean;
	/** Instead of `TIMED_OUT`, for a run whose calls do not happen. */
	timedOut?: string;
}

/** The helpers whose state belongs to the applet, not to the run. */
export interface AppletState {
	store: {
		get(key: string): unknown;
		has(key: string): boolean;
		set(key: string, value: unknown, options?: { expires?: string }): void;
		delete(key: string): void;
	};
	later: {
		schedule(delay: string, options: { key: string; data?: unknown }): void;
		cancel(key: string): boolean;
	};
	expose: {
		sensor(key: string, value: unknown, attributes?: Record<string, unknown>): void;
		binary(key: string, on: boolean): void;
	};
	secrets: {
		get(name: string): string;
		/** What to mask: the value of every secret a kept version of this applet declares, read in this run or not. */
		values(): string[];
	};
}

export interface AppletExecution {
	body: string;
	/** Present for `forPerson`: the person, and what `run` returned. */
	person?: { name: string; fields: Record<string, unknown> };
	shared?: unknown;
	trigger: { kind: "schedule" | "state" | "event" | "button" | "input" | "call" | "follow_up" | "manual"; data?: unknown };
	inputs: Record<string, unknown>;
	applet: { name: string; version: number };
	test: boolean;
	/** Keep what each call sent and was answered. */
	contents: boolean;
	/** `performance.now()` when the run began: `run` and every part count from it. Absent: now. */
	runStarted?: number;
	model: AppletModel;
	limits: AiLimits & { timeoutMs: number; memoryBytes: number };
	state: AppletState;
}

/**
 * `value` has the secrets masked and may be stored. `returned` is what the body returned, only for `forPerson`'s `shared`: never
 * store or show it.
 */
export type AppletResult = { steps: AppletStep[]; calls: AppletCall[]; callsLeftOut: number; log: string[]; aiCalls: number; aiTokens: number } & ({ ok: true; value: Json; returned: unknown } | { ok: false; error: string; line?: number });

type Op = (args: any[], signal: AbortSignal) => unknown;
type Host = (args: unknown[], signal: AbortSignal) => Promise<unknown>;

/**
 * `execute()` with the script's clock at `now()`. A run that the caller answers has no time limit of its own, gives a
 * call no abort signal and takes only JSON, so all three are seen to here.
 */
async function executeAt(sandbox: CodemodeSandbox, code: string, host: Host, { startedAt, now, timeoutMs, signal }: { startedAt: number; now: () => number; timeoutMs: number; signal?: AbortSignal }) {
	const ended = new AbortController();
	let answered = 0;
	const run = sandbox.start(code, {
		startedAt,
		seed: randomInt(2 ** 32),
		timeoutMs,
		signal,
		globals: [{ name: HOST_GLOBAL, spread: true }],
		onCall: ({ id, args }) =>
			void host(args as unknown[], ended.signal).then((reply) => {
				// Numbered as the answers come, like the calls of `execute()`.
				const seq = ++answered;
				try {
					run.deliver(seq, now(), id, { ok: true, value: reply });
				} catch (error) {
					run.deliver(seq, now(), id, { ok: false, message: (error as Error).message });
				}
			}),
	});
	try {
		return await run.result;
	} finally {
		ended.abort();
	}
}

export async function runApplet(deps: RunnerDeps, execution: AppletExecution): Promise<AppletResult> {
	const personal = execution.person !== undefined;
	const refused = checkBody(execution.body, personal);
	if (refused !== undefined) return { ok: false, error: refused, steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 };

	const { ha } = deps;
	const { state } = execution;
	const now = new Date((deps.now ?? Date.now)());
	const timeZone = ha.homeConfig().time_zone ?? "UTC";
	const turns = workTurns();
	const ai = createAi(deps.models, execution.model, execution.limits, turns.run);
	const mask = new SecretMask();
	mask.add(state.secrets.values());
	// Masked and redacted whole, as each text arrives, and only the short result is kept.
	const clean = (text: string) => deps.redact(mask.apply(text));
	const shown = (text: string, max: number) => shortened(text, max, clean);
	const steps: (Omit<AppletStep, "status"> & { status: AppletStep["status"] | "running"; since: number })[] = [];
	let stepsLeftOut = 0;
	/** The id of the step, or -1 for one that is left out. */
	const addStep = (name: unknown, more: Pick<(typeof steps)[number], "status" | "since" | "detail">) => {
		if (steps.length >= STEPS_MAX) {
			stepsLeftOut++;
			return -1;
		}
		return steps.push({ name: shown(String(name), STEP_TEXT_MAX), at: sinceRun(more.since || performance.now()), ms: 0, ...more }) - 1;
	};
	const log: string[] = [];
	let logged = 0;
	let logFull = false;
	const runStarted = execution.runStarted ?? performance.now();
	const sinceRun = (at: number) => Math.round(at - runStarted);
	const record = callRecord({ secrets: state.secrets.values(), redact: deps.redact, contents: execution.contents, runStarted });

	/** A `Map`: the script names the helper, and only these names are one. */
	const ops = new Map<unknown, Op>(Object.entries<Op>({
		"time.local": ([at]) => localTime(instantFrom(at), timeZone),
		"ha.read": ([entityId]) => haRead(ha, entityId),
		"ha.call": ([action, data, options]) => haCall(ha, action, data ?? undefined, options ?? undefined),
		http: ([method, url, options], signal) => httpRequest(deps.fetch, method, url, options ?? undefined, signal),
		"ai.text": ([prompt, options], signal) => ai.text(prompt, options ?? undefined, signal),
		"ai.json": ([prompt, schema, options], signal) => ai.json(prompt, schema, options ?? undefined, signal),
		"ai.choose": ([prompt, choices, options], signal) => ai.choose(prompt, choices, options ?? undefined, signal),
		"store.get": ([key]) => state.store.get(key),
		"store.has": ([key]) => state.store.has(key),
		"store.set": ([key, value, options]) => state.store.set(key, value, options ?? undefined),
		"store.delete": ([key]) => state.store.delete(key),
		later: ([delay, options]) => state.later.schedule(delay, options),
		"later.cancel": ([key]) => state.later.cancel(key),
		// Only the secrets are masked: the pattern redaction would change ordinary text such as "Session: Tuesday".
		"expose.sensor": ([key, value, attributes]) => {
			checkSensorSize(value, attributes ?? undefined);
			state.expose.sensor(key, mask.applyDeep(value), mask.applyDeep(attributes ?? undefined));
		},
		"expose.binary": ([key, on]) => {
			checkSensorSize(on);
			state.expose.binary(key, on);
		},
		"secrets.get": ([name]) => {
			const value = state.secrets.get(name);
			const forms = [value, ...redactedForms(value, deps.redact)];
			mask.add(forms);
			record.hide(forms);
			return value;
		},
		idle: () => undefined,
		log: ([line]) => {
			if (logFull) return;
			const text = String(line);
			logged += text.length + 1;
			logFull = logged > LOG_MAX_CHARS || log.length === LOG_MAX_LINES;
			log.push(logFull ? "The log is full (256 KB or 5,000 lines)." : clean(text));
		},
		"step.start": ([name]) => addStep(name, { status: "running", since: performance.now() }),
		"step.end": ([id, error]) => {
			// Only the id of a step of this run that still runs: the script names it.
			const step = Number.isInteger(id) ? steps[id] : undefined;
			if (step?.status !== "running") return;
			step.status = error === undefined || error === null ? "ok" : "failed";
			step.ms = performance.now() - step.since;
			if (step.status === "failed") step.detail = shown(String(error), ERROR_MAX);
		},
		"step.skip": ([name, reason]) => void addStep(name, { status: "skipped", since: 0, detail: shown(String(reason), STEP_TEXT_MAX) }),
	}));

	/** The one step that is open; none with no open step, and with several (side by side or nested): no guess. */
	const openStep = () => {
		const open = steps.flatMap((step, i) => (step.status === "running" ? [i] : []));
		return open.length === 1 ? open[0] : undefined;
	};

	let helperCalls = 0;
	const pending = new Set<Promise<unknown>>();
	/** What a helper call does in its turn. A call that waits for nothing is over, and recorded, at once. */
	const answer = (op: unknown, args: unknown[], signal: AbortSignal): unknown => {
		const run = ops.get(op);
		if (run === undefined) return { ok: false, error: { message: "there is no such helper" } };
		const done = record.begin(op as string, args, openStep);
		const worked = (value: unknown) => {
			done?.(true, value);
			return { ok: true, value };
		};
		const failed = (error: unknown) => {
			const { message, status, code } = error as { message: string; status?: number; code?: string };
			done?.(false, message);
			return { ok: false, error: { message, status, code } };
		};
		try {
			const value = run(args, signal);
			// An answer that arrives later is recorded in a turn of its own; once the run is over, at once.
			const inTurn = (record: () => unknown) => turns.run(record).catch(record);
			return value instanceof Promise ? value.then((v) => inTurn(() => worked(v)), (e: unknown) => inTurn(() => failed(e))) : worked(value);
		} catch (error) {
			return failed(error);
		}
	};
	const host: Host = (args, signal) => {
		const [op, ...rest] = args;
		const tooMany = !UNCOUNTED.has(op as string) && ++helperCalls > CALLS_MAX;
		// Calls start in turns (turns.ts); those that wait for something then run side by side.
		const call = turns.run(() => (tooMany ? { ok: false, error: { message: TOO_MANY_CALLS } } : answer(op, rest, signal))).catch(() => ENDED);
		pending.add(call);
		// A body may log without end: what has settled is not kept.
		void call.then(() => pending.delete(call));
		return call;
	};
	const sandbox = new CodemodeSandbox({
		timeoutMs: execution.limits.timeoutMs,
		memoryLimitBytes: execution.limits.memoryBytes,
		globals: [{ name: HOST_GLOBAL, spread: true, execute: (args, { signal }) => host(args as unknown[], signal) }],
	});

	const ctx = {
		trigger: execution.trigger,
		inputs: execution.inputs,
		today: dayIn(timeZone, now),
		now: now.toISOString(),
		local: localTime(now.getTime(), timeZone),
		timeZone,
		applet: execution.applet,
		test: execution.test,
	};
	const code = frame(execution.body, { ctx, ...(personal ? { person: execution.person, shared: execution.shared ?? null } : {}) });
	const result = deps.scriptClock
		? await executeAt(sandbox, code, host, { startedAt: now.getTime(), now: deps.now ?? Date.now, timeoutMs: execution.limits.timeoutMs, signal: deps.signal })
		: await sandbox.execute(code, { signal: deps.signal });
	// QuickJS throws `null` when it has no memory left even for its error.
	const noMemory = !result.ok && result.error.kind === "script" && result.error.name === undefined && result.error.message === "null";
	let failure = result.ok ? EXITED : result.error.kind === "timeout" ? (deps.timedOut ?? TIMED_OUT) : noMemory ? "out of memory" : result.error.message;
	const line = result.ok ? undefined : bodyLine(execution.body, result.error.stack);
	turns.end();
	let answered = result.ok ? (result.value as { value?: unknown } | undefined) : undefined;
	// Before anything walks it.
	if (answered !== undefined && Buffer.byteLength(JSON.stringify(answered.value ?? null)) > ANSWER_MAX_BYTES) [answered, failure] = [undefined, TOO_LARGE];
	// Before the wait: a call that only ends after the run did has failed it.
	record.end(answered === undefined ? failure : undefined);
	await Promise.all(pending);
	await sandbox.close();

	const error = answered === undefined ? shown(failure, ERROR_MAX) : undefined;
	const ended = performance.now();
	const kept = {
		steps: steps.map(({ name, status, at, ms, detail, since }): AppletStep => ({
			name: maskedAgain(mask, name, STEP_TEXT_MAX),
			// A step the script never closed: the run ended inside it.
			status: status === "running" ? "failed" : status,
			at,
			ms: Math.round(status === "running" ? ended - since : ms),
			...(detail === undefined ? (status === "running" && error !== undefined ? { detail: error } : {}) : { detail: maskedAgain(mask, detail, status === "skipped" ? STEP_TEXT_MAX : ERROR_MAX) }),
		})),
		...record.result(),
		log: [
			...log.map((line) => mask.apply(line)),
			...(stepsLeftOut === 0 ? [] : [`Steps left out: ${stepsLeftOut}. A run records at most 1,000.`]),
		],
		...ai.used(),
	};
	return answered === undefined ? { ...kept, ok: false, error: error!, ...(line === undefined ? {} : { line }) } : { ...kept, ok: true, value: mask.applyDeep((answered.value ?? null) as Json), returned: answered.value ?? null };
}
