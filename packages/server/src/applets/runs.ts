/**
 * Executing applet runs. `AppletQueue` is what is in memory: which applet runs, what waits, how much was dropped and
 * which version switch waits; a restart forgets all of it (a waiting follow-up stays in its table). `executeRun` is one
 * execution: `run`, then `forPerson` once per person, or for a person's follow-up only theirs. AppletService decides
 * what may run and records it.
 */
import type { Json } from "@jeffi/shared/protocol";
import { SecretMask } from "../vault/mask.ts";
import type { AppletModel } from "./ai.ts";
import { type AppletContent, CheckTimedOut, misfit } from "./model.ts";
import { shortened } from "./record.ts";
import { type AppletExecution, type AppletResult, type AppletState, ERROR_MAX, runApplet, type RunnerDeps } from "./runner.ts";
import { reportProblem } from "../diagnostics/problem.ts";
import type { RunOutcome } from "./state-store.ts";

const MAX_WAITING = 10;
const MAX_RUNNING = 4;
const PERSON_AI = { aiCalls: 2, aiTokens: 5_000 };

/** How a run or a part ended, as it is stored. */
export function outcomeOf({ ok, steps, calls, callsLeftOut, log, aiCalls, aiTokens, ...rest }: AppletResult): RunOutcome {
	return { ok, steps, calls, callsLeftOut, log, aiCalls, aiTokens, value: "value" in rest ? rest.value : null, ...("error" in rest ? { error: rest.error } : {}) };
}

export interface RunRequest {
	appletId: number;
	trigger: AppletExecution["trigger"];
	/** A test run of this version; absent: a real run of the active one. */
	testVersion?: number;
	/** The saved inputs when a button or input asked for this run; absent: read as the run begins. */
	inputs?: ReadonlyMap<string, Json>;
	/** The schedule that ticked, by its place among the triggers: one tick of it waits at most. */
	tick?: number;
	/** The follow-up that is due. It does not count toward what may wait, and its row goes as its run begins. */
	followUp?: { key: string; dueAt: number; userId?: number };
	/** Told once: the id of its run as it begins, or nothing when it will have none. Not told of a dropped one. */
	began?: (runId?: number) => void;
	/** The run had begun and was lost: how it ended will not be told. Not told at a shutdown. */
	lost?: () => void;
}

export type Requested = "started" | "waiting" | "dropped";

/** Runs one request. `began` says which version it took, before anything is awaited. */
type Execute = (request: RunRequest, began: (version: number) => void) => Promise<void>;

/** One run at a time per applet, `MAX_RUNNING` over all of them, the rest in order of arrival. */
export class AppletQueue {
	/** The version each running applet took. */
	readonly #running = new Map<number, number>();
	#waiting: RunRequest[] = [];
	readonly #dropped = new Map<number, number>();
	readonly #idle = new Map<number, (() => void)[]>();
	/** The version each applet switches to when its run ends; `cancel` says at once that it does not. */
	readonly switching = new Map<number, { version: number; cancel: () => void }>();
	readonly #execute: Execute;
	readonly #redact: (text: string) => string;
	/** What runs, waits or was dropped changed. */
	readonly #changed: () => void;
	#closed = false;

	constructor(execute: Execute, redact: (text: string) => string, changed: () => void) {
		this.#execute = execute;
		this.#redact = redact;
		this.#changed = changed;
	}

	add(request: RunRequest): Requested {
		const id = request.appletId;
		const mine = this.#waiting.filter((r) => r.appletId === id);
		if (request.tick !== undefined && mine.some((r) => r.tick === request.tick)) return "waiting";
		const free = !this.#running.has(id) && this.#running.size < MAX_RUNNING;
		if (!free && request.followUp === undefined && mine.filter((r) => r.followUp === undefined).length >= MAX_WAITING) {
			this.#dropped.set(id, this.dropped(id) + 1);
			this.#changed();
			return "dropped";
		}
		this.#waiting.push(request);
		this.#pump();
		this.#changed();
		return free ? "started" : "waiting";
	}

	/** Throws while a version switch waits. */
	refuseSwitching(id: number): void {
		const next = this.switching.get(id);
		if (next !== undefined) throw new Error(`v${next.version} starts when the current run ends.`);
	}

	/** Throws while a switch waits or a run goes or waits: `version` cannot be made the active one then. */
	refuseBusy(id: number, version: number): void {
		this.refuseSwitching(id);
		const running = this.runningVersion(id);
		if (running !== undefined) throw new Error(`v${running} is running now. Wait for it to finish, then start v${version}.`);
		const waiting = this.waiting(id);
		if (waiting > 0) throw new Error(`${waiting === 1 ? "1 run is waiting. Wait for it" : `${waiting} runs are waiting. Wait for them`} to finish, then start v${version}.`);
	}

	runningVersion(id: number): number | undefined {
		return this.#running.get(id);
	}

	waiting(id: number): number {
		return this.#waiting.filter((r) => r.appletId === id).length;
	}

	hasFollowUp(id: number, { key, dueAt, testVersion, userId }: { key: string; dueAt: number; testVersion?: number; userId?: number }): boolean {
		return this.#waiting.some((r) => r.appletId === id && r.testVersion === testVersion && r.followUp?.key === key && r.followUp.dueAt === dueAt && r.followUp.userId === userId);
	}

	/** The run that goes, a waiting switch or a waiting test run takes this version. */
	needs(id: number, version: number): boolean {
		return this.#running.get(id) === version || this.switching.get(id)?.version === version || this.#waiting.some((r) => r.appletId === id && r.testVersion === version);
	}

	/** Since the server started. */
	dropped(id: number): number {
		return this.#dropped.get(id) ?? 0;
	}

	/** Drop what waits and the waiting switch. A run that goes finishes. */
	clear(id: number): void {
		const gone = this.#waiting.filter((r) => r.appletId === id);
		this.#waiting = this.#waiting.filter((r) => r.appletId !== id);
		for (const request of gone) request.began?.();
		this.switching.get(id)?.cancel();
		this.switching.delete(id);
	}

	/** Shut down: what waits and the waiting switches are forgotten, and nothing starts any more. */
	close(): void {
		this.#closed = true;
		this.#waiting = [];
		this.switching.clear();
	}

	/** Resolves when the applet's run ends. */
	whenIdle(id: number): Promise<void> {
		return new Promise((resolve) => {
			this.#idle.set(id, [...(this.#idle.get(id) ?? []), resolve]);
			this.#settle(id);
		});
	}

	#settle(id: number): void {
		if (this.#running.has(id)) return;
		for (const resolve of this.#idle.get(id) ?? []) resolve();
		this.#idle.delete(id);
	}

	#pump(): void {
		while (!this.#closed && this.#running.size < MAX_RUNNING) {
			const next = this.#waiting.findIndex((r) => !this.#running.has(r.appletId));
			if (next < 0) return;
			const request = this.#waiting.splice(next, 1)[0]!;
			const id = request.appletId;
			this.#running.set(id, 0);
			let begun = false;
			void this.#execute(request, (version) => {
				begun = true;
				this.#running.set(id, version);
			})
				.catch((error: Error) => {
					// Shut down: the database is closed, and the next start marks the run as interrupted.
					if (this.#closed) return;
					reportProblem("warn", "applet_run_lost", { appletId: id }, `[applets] a run of applet ${id} was lost: ${this.#redact(error.message)}`, error);
					// One that did not begin was already told so.
					if (begun) request.lost?.();
				})
				.finally(() => {
					this.#running.delete(id);
					this.#settle(id);
					this.#pump();
					this.#changed();
				});
		}
	}
}

export interface PartResult {
	userId: number;
	ms: number;
	result: AppletResult;
}

/** What one run needs, read as it began. */
export interface BegunRun {
	version: number;
	content: AppletContent;
	trigger: AppletExecution["trigger"];
	test: boolean;
	/** Keep what each call of `run` and of every part sent and was answered. Absent: of `run` in a test run. */
	contents?: boolean;
	model: AppletModel;
	inputs: Record<string, Json>;
	/** Of `run`. */
	state: AppletState;
	/** A person's follow-up: `run` is not executed, and `people` is only them. */
	personal: boolean;
	/** What is left of the applet's daily AI limit; the run and every part together get no more. */
	tokensLeft: number;
	/** Empty when the version has no `forPerson`. */
	people: readonly { userId: number; name: string; fields: Record<string, Json>; state: AppletState }[];
	/** Record how it ended. */
	finish(result: AppletResult, parts: readonly PartResult[]): void;
}

export async function executeRun(deps: RunnerDeps, run: BegunRun): Promise<void> {
	const { settings, forPerson } = run.content;
	let left = run.tokensLeft;
	const runStarted = performance.now();

	/** A body that could not be run at all is a failed result like any other. */
	async function execute(body: string, ai: { aiCalls: number; aiTokens: number }, state: AppletState, more: Pick<AppletExecution, "person" | "shared">): Promise<AppletResult> {
		try {
			const result = await runApplet(deps, {
				body,
				trigger: run.trigger,
				inputs: run.inputs,
				applet: { name: settings.name, version: run.version },
				test: run.test,
				contents: run.contents ?? (run.test && more.person === undefined),
				runStarted,
				model: run.model,
				limits: { timeoutMs: settings.limits.timeoutMs, memoryBytes: settings.limits.memoryMb * 1024 * 1024, aiCalls: ai.aiCalls, aiTokens: Math.min(ai.aiTokens, left) },
				state,
				...more,
			});
			left = Math.max(0, left - result.aiTokens);
			return result;
		} catch (error) {
			const mask = new SecretMask();
			mask.add(state.secrets.values());
			return { ok: false, error: shortened((error as Error).message, ERROR_MAX, (text) => deps.redact(mask.apply(text))), steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 };
		}
	}

	const result: AppletResult = run.personal
		? { ok: true, value: null, returned: null, steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 }
		: await execute(run.content.run, settings.limits, run.state, {});
	const parts: PartResult[] = [];
	if (result.ok && forPerson !== undefined) {
		for (const { userId, name, fields, state } of run.people) {
			const since = performance.now();
			const part = await execute(forPerson, PERSON_AI, state, { person: { name, fields }, shared: result.returned });
			parts.push({ userId, ms: Math.round(performance.now() - since), result: part });
		}
	}
	// After the parts: the work is done, only the answer to the automation is wrong.
	run.finish(checkAnswer(deps, run, result), parts);
}

/** The run of an automation call failed if what `run` returned does not fit the declared `output`. */
function checkAnswer(deps: RunnerDeps, run: BegunRun, result: AppletResult): AppletResult {
	if (!result.ok || run.trigger.kind !== "call") return result;
	const schema = run.content.settings.triggers.find((t) => t.kind === "call")?.output;
	const mask = new SecretMask();
	mask.add(run.state.secrets.values());
	const clean = (text: string) => deps.redact(mask.apply(text));
	let problem: string;
	try {
		const wrong = schema === undefined ? undefined : misfit(schema, result.returned);
		if (wrong === undefined) return result;
		// Cut here too: a long list of places must not push the rest of the sentence out.
		problem = `its answer does not fit the declared format: ${shortened(wrong, ERROR_MAX / 2, clean)}`;
	} catch (error) {
		// A schema the draft check could not see through: the run must still end.
		const why = (error as Error).message;
		problem = error instanceof CheckTimedOut ? `its answer could not be checked: ${why}` : `its answer does not fit the declared format: the format cannot be checked (${why})`;
	}
	const error = `The applet did its work, but ${problem}. Calling it again does the work again.`;
	const { steps, calls, callsLeftOut, log, aiCalls, aiTokens } = result;
	return { ok: false, error: shortened(error, ERROR_MAX, clean), steps, calls, callsLeftOut, log, aiCalls, aiTokens };
}
