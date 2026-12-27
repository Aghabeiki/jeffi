/**
 * Runs one applet body in a fresh sandbox: `run`, or `forPerson` when `person` is given. It answers the helpers the
 * body calls, records its steps, calls (record.ts) and log lines, and returns only redacted text. A run is over when every host call it
 * made has settled, also after a timeout. What the body returns and exposes keeps ordinary words: only the applet's own
 * secrets are masked there. Steps, calls, log lines and errors also get the pattern redaction.
 */
import type { AppletCall, AppletStep, Json } from "@jeffi/shared/protocol";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { SecretMask } from "../vault/mask.ts";
import { type AiLimits, type AppletModel, type AppletModels, createAi } from "./ai.ts";
import { type AppletHa, haCall, haRead, httpRequest } from "./calls.ts";
import { instantFrom, localTime } from "./clock.ts";
import { dayIn } from "./model.ts";
import { checkBody, frame, HOST_GLOBAL } from "./prelude.ts";
import { callRecord } from "./record.ts";

const LOG_MAX_CHARS = 256 * 1024;
const TIMED_OUT = "Timed out. The last call may still have happened.";
const EXITED = "exit() is not one of the helpers: the run ended without waiting for its calls";

export interface RunnerDeps {
	ha: AppletHa;
	models: AppletModels;
	/** The daemon's redaction (`Guard.redact`). */
	redact: (text: string) => string;
	fetch?: typeof fetch;
	now?: () => number;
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
export type AppletResult = { steps: AppletStep[]; calls: AppletCall[]; callsLeftOut: number; log: string[]; aiCalls: number; aiTokens: number } & ({ ok: true; value: Json; returned: unknown } | { ok: false; error: string });

type Op = (args: any[], signal: AbortSignal) => unknown;

export async function runApplet(deps: RunnerDeps, execution: AppletExecution): Promise<AppletResult> {
	const personal = execution.person !== undefined;
	const refused = checkBody(execution.body, personal);
	if (refused !== undefined) return { ok: false, error: refused, steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 };

	const { ha } = deps;
	const { state } = execution;
	const now = new Date((deps.now ?? Date.now)());
	const timeZone = ha.homeConfig().time_zone ?? "UTC";
	const ai = createAi(deps.models, execution.model, execution.limits);
	const mask = new SecretMask();
	mask.add(state.secrets.values());
	const scrub = (text: string) => deps.redact(mask.apply(text));
	const steps: (Omit<AppletStep, "status"> & { status: AppletStep["status"] | "running"; since: number })[] = [];
	const log: string[] = [];
	let logged = 0;
	const runStarted = execution.runStarted ?? performance.now();
	const sinceRun = (at: number) => Math.round(at - runStarted);
	const record = callRecord({ secrets: state.secrets.values(), redact: deps.redact, contents: execution.test && !personal, runStarted });

	const ops: Record<string, Op> = {
		"time.local": ([at]) => localTime(instantFrom(at), timeZone),
		"ha.read": ([entityId]) => haRead(ha, entityId),
		"ha.call": ([action, data, options]) => haCall(ha, action, data ?? undefined, options ?? undefined),
		http: ([method, url, options], signal) => httpRequest(deps.fetch ?? fetch, method, url, options ?? undefined, signal),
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
		"expose.sensor": ([key, value, attributes]) => state.expose.sensor(key, mask.applyDeep(value), mask.applyDeep(attributes ?? undefined)),
		"expose.binary": ([key, on]) => state.expose.binary(key, on),
		"secrets.get": ([name]) => {
			const value = state.secrets.get(name);
			mask.add([value]);
			record.hide([value]);
			return value;
		},
		idle: () => undefined,
		log: ([line]) => {
			if (logged > LOG_MAX_CHARS) return;
			logged += String(line).length + 1;
			log.push(logged > LOG_MAX_CHARS ? "The log is full (256 KB)." : String(line));
		},
		"step.start": ([name]) => {
			const since = performance.now();
			return steps.push({ name: String(name), status: "running", at: sinceRun(since), ms: 0, since }) - 1;
		},
		"step.end": ([id, error]) => {
			const step = steps[id]!;
			step.status = error === undefined || error === null ? "ok" : "failed";
			step.ms = performance.now() - step.since;
			if (step.status === "failed") step.detail = String(error);
		},
		"step.skip": ([name, reason]) => void steps.push({ name: String(name), status: "skipped", at: sinceRun(performance.now()), ms: 0, since: 0, detail: String(reason) }),
	};

	/** The one step that is open; none with no open step, and with several (side by side or nested): no guess. */
	const openStep = () => {
		const open = steps.flatMap((step, i) => (step.status === "running" ? [i] : []));
		return open.length === 1 ? open[0] : undefined;
	};

	const pending = new Set<Promise<unknown>>();
	const answer = async (op: string, args: unknown[], signal: AbortSignal) => {
		const done = record.begin(op, args, openStep);
		try {
			const value = await ops[op]!(args, signal);
			done?.(true, value);
			return { ok: true, value };
		} catch (error) {
			const { message, status, code } = error as { message: string; status?: number; code?: string };
			done?.(false, message);
			return { ok: false, error: { message, status, code } };
		}
	};
	const sandbox = new CodemodeSandbox({
		timeoutMs: execution.limits.timeoutMs,
		memoryLimitBytes: execution.limits.memoryBytes,
		globals: [
			{
				name: HOST_GLOBAL,
				spread: true,
				execute(args, { signal }) {
					const [op, ...rest] = args as [string, ...unknown[]];
					const call = answer(op, rest, signal);
					pending.add(call);
					return call;
				},
			},
		],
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
	const result = await sandbox.execute(frame(execution.body, { ctx, ...(personal ? { person: execution.person, shared: execution.shared ?? null } : {}) }));
	const failure = result.ok ? EXITED : result.error.kind === "timeout" ? TIMED_OUT : result.error.message;
	const answered = result.ok ? (result.value as { value?: unknown } | undefined) : undefined;
	// Before the wait: a call that only ends after the run did has failed it.
	record.end(answered === undefined ? failure : undefined);
	await Promise.all(pending);
	await sandbox.close();

	const error = answered === undefined ? scrub(failure) : undefined;
	const kept = {
		steps: steps.map(({ name, status, at, ms, detail, since }): AppletStep => ({
			name: scrub(name),
			// A step the script never closed: the run ended inside it.
			status: status === "running" ? "failed" : status,
			at,
			ms: Math.round(status === "running" ? performance.now() - since : ms),
			...(detail === undefined ? (status === "running" && error !== undefined ? { detail: error } : {}) : { detail: scrub(detail) }),
		})),
		...record.result(),
		log: log.map(scrub),
		...ai.used(),
	};
	return answered === undefined ? { ...kept, ok: false, error: error! } : { ...kept, ok: true, value: mask.applyDeep((answered.value ?? null) as Json), returned: answered.value ?? null };
}
