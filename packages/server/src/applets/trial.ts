/**
 * A try of a saved version: the real engine (`executeRun`) with made-up surroundings. Home Assistant states are real
 * ones with the agent's on top; service calls, web requests, AI answers, secrets and people are made up; storage,
 * sensors and follow-ups are kept in a database in memory, the storage of `run` begun as a copy of the real one when
 * that is asked for. Nothing is sent and nothing is recorded. It finds
 * mistakes; it is no proof. trial-answer.ts writes what the agent reads; trial-thread.ts runs both apart from the server.
 */
import { STATUS_CODES } from "node:http";
import type { AppletCall, AppletStep, AppletVersion, Json } from "@jeffi/shared/protocol";
import { redactJson, redactText } from "../guard/redact.ts";
import { openScratchDb } from "../store/db.ts";
import type { AppletModels } from "./ai.ts";
import type { AppletHa, RunnerHa } from "./calls.ts";
import { localTime } from "./clock.ts";
import { inputValues } from "./model.ts";
import type { AppletExecution, AppletResult, RunnerDeps } from "./runner.ts";
import { executeRun, type PartResult } from "./runs.ts";
import type { AppletSecrets } from "./secrets.ts";
import type { AppletService } from "./service.ts";
import { AppletStateStore } from "./state-store.ts";
import { appletState, type StateDeps, type StoreCopy } from "./state.ts";
import { AppletStore } from "./store.ts";
import { answerKey, checkRuns, isObject, SERVICE, wouldNotStart } from "./trial-check.ts";
import { standingOf } from "./views.ts";

/** All runs together. */
export const TRY_MS = 30_000;
const MEMORY_MAX_MB = 128;
const PEOPLE_NAMES = ["Alex", "Robin"];
const NO_BODY = new Set([204, 205, 304]);
const OUT_OF_TIME = "The try ran out of time: all runs together have 30 s.";
export const STOPPED = "The try was stopped with the chat's run.";
const TIMED_OUT = "The run ran out of time.";

export type TriggerKind = AppletExecution["trigger"]["kind"];
export interface TrialAnswer {
	to: string;
	value?: unknown;
	status?: number;
	error?: string;
}
export interface TrialRun {
	trigger?: { kind: TriggerKind; data?: unknown };
	at?: string;
	states?: Record<string, { state: string; attributes?: Record<string, unknown> }>;
	inputs?: Record<string, unknown>;
	answers?: TrialAnswer[];
}
export interface TrialParams {
	id: number;
	/** Without it: the draft, else the active version, else the newest approved one. */
	version?: number;
	/** `run`'s store starts as a copy of the real one, with `store` on top. */
	real_store?: boolean;
	runs: TrialRun[];
	store?: Record<string, unknown>;
	people?: Record<string, unknown>[];
}

export interface TrialDeps {
	/** All a try takes of the applets: the version, the copy of its store, and which secrets are set. */
	applets: Pick<AppletService, "versionFor" | "storeCopy"> & { secrets: Pick<AppletSecrets, "isSet"> };
	ha: Pick<AppletHa, "subsetOf" | "homeConfig" | "serviceNames">;
	now?: () => number;
}

export interface TriedCall extends Pick<AppletCall, "name" | "ok" | "sent" | "answer"> {
	step?: string;
}
/** What `run`, or one person's part, did. */
export interface TriedBody {
	ok: boolean;
	error?: string;
	/** Where the tried code's own lines threw. */
	line?: string;
	/** Instead of a line: the helper call that failed. */
	failedCall?: string;
	calls: TriedCall[];
	callsLeftOut: number;
	steps: Pick<AppletStep, "name" | "status" | "detail">[];
	log: string[];
	returned: Json;
	/** Entries the body wrote or deleted (`null`). */
	storeChanged: Record<string, Json>;
}
export interface TriedRun extends TriedBody {
	kind: TriggerKind;
	data?: unknown;
	test: boolean;
	at: string;
	local: string;
	sensors: Record<string, { value: Json; attributes: Json }>;
	followUps: { followUp: string; person?: string; due: string; data: Json }[];
	people: (TriedBody & { person: string })[];
}
export interface Trial {
	version: number;
	revision: number;
	hash: string;
	/** What ran: a draft, the active version or another approved one, and whether none was named. */
	standing: "draft" | "active" | "approved";
	named: boolean;
	/** Of a try that began with a copy of the real store. */
	realStore?: { entries: number; hidden: number; leftOut: number };
	runs: TriedRun[];
	/** What Home Assistant does not have, of all that was named. */
	unknown: { entities: string[]; services: string[] };
	/** Why the list did not finish. */
	stopped?: string;
	notRun: number;
	unanswered: string[];
	unused: string[];
	warnings: string[];
	states: { real: string[]; madeUp: string[] };
}

/** An answer of the agent's, and whether a call took it. */
type Given = TrialAnswer & { run: number; used: boolean };

const asText = (value: unknown) => (value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value));
const placeholder = (secret: string) => `made-up-${secret}`;

/** The made-up world of one try. */
function surroundings(deps: TrialDeps) {
	const answers = new Map<string, { list: Given[]; next: number }>();
	const given: Given[] = [];
	const unanswered = new Set<string>();
	const services = new Set<string>();
	const targets = new Set<string>();
	const read = { real: new Set<string>(), madeUp: new Set<string>() };
	const states = new Map<string, { state: string; attributes?: Record<string, unknown>; last_changed: string }>();

	/** The next answer to a call; the last one repeats. */
	function take(key: string): Given | undefined {
		const queue = answers.get(key);
		if (queue === undefined) return undefined;
		const found = queue.list[Math.min(queue.next++, queue.list.length - 1)]!;
		found.used = true;
		return found;
	}
	const missing = (key: string) => {
		unanswered.add(key);
		return `no made-up answer was given for ${key}`;
	};

	const ha: RunnerHa = {
		homeConfig: () => deps.ha.homeConfig(),
		subsetOf(ids) {
			const wanted = [...ids];
			const snapshot = deps.ha.subsetOf(wanted);
			const found = wanted.flatMap((entity_id) => {
				const real = snapshot.states.find((s) => s.entity_id === entity_id);
				const mine = states.get(entity_id);
				// Real attributes can hold credentials (a camera's access token), and what is tried need not be approved code.
				const attributes = () => redactJson(real?.attributes ?? {}) as Record<string, unknown>;
				if (mine !== undefined) {
					read.madeUp.add(entity_id);
					return [{ entity_id, state: mine.state, attributes: mine.attributes ?? attributes(), last_changed: mine.last_changed }];
				}
				if (real === undefined) return [];
				read.real.add(entity_id);
				// A state can hold a credential as an attribute can.
				return [{ ...real, state: redactText(real.state), attributes: attributes() }];
			});
			return { ...snapshot, connected: snapshot.connected || wanted.some((id) => states.has(id)), states: found };
		},
		async callService(domain, service, data, target, returnResponse) {
			// Named outside the fences, and the code may have put it together from anything.
			const full = `${domain}.${service}`;
			const name = SERVICE.test(full) ? full : "(not a service name)";
			services.add(name);
			// Home Assistant takes them in the target and in the data.
			for (const id of [target?.entity_id, isObject(data) ? data.entity_id : undefined].flat()) {
				if (typeof id === "string" && SERVICE.test(id)) targets.add(id);
			}
			const answer = take(name);
			if (answer?.error !== undefined) throw new Error(answer.error);
			if (returnResponse !== true) return null;
			if (answer === undefined) throw new Error(missing(name));
			return { response: answer.value ?? null };
		},
	};

	const fetcher = (async (input: URL, init?: RequestInit) => {
		// Refuses what a real request refuses: a method that is none, a GET with a body, a login in the address.
		const { method } = new Request(input, init);
		const key = `${method} ${input.origin}${input.pathname}`;
		const answer = take(key);
		if (answer === undefined) throw new Error(missing(key));
		if (answer.error !== undefined) throw new Error(answer.error);
		const { value, status = 200 } = answer;
		const headers: Record<string, string> = typeof value === "string" || value === undefined ? {} : { "content-type": "application/json" };
		return new Response(NO_BODY.has(status) ? null : asText(value), { status, statusText: STATUS_CODES[status] ?? "", headers });
	}) as typeof fetch;

	const models = {
		available: async () => true,
		models: {
			getModel: () => ({ maxTokens: Number.MAX_SAFE_INTEGER, contextWindow: Number.MAX_SAFE_INTEGER }),
			completeSimple: async (_model: unknown, context: unknown) => {
				const answer = take("ai");
				const problem = answer === undefined ? missing("ai") : answer.error;
				const text = problem === undefined ? asText(answer!.value) : "";
				// About four characters to a token, so that the applet's token limit can be reached.
				const usage = { totalTokens: Math.ceil((JSON.stringify(context).length + text.length) / 4) };
				return { content: [{ type: "text", text }], usage, stopReason: problem === undefined ? "stop" : "error", errorMessage: problem };
			},
		},
	} as unknown as AppletModels;

	return {
		ha,
		fetch: fetcher,
		models,
		states,
		read,
		unanswered,
		services,
		targets,
		/** The answers of one run: they take the place of earlier ones to the same call. */
		answer(run: number, list: readonly TrialAnswer[]): void {
			const added = new Map<string, Given[]>();
			for (const answer of list) {
				const key = answerKey(answer.to)!;
				const one = { ...answer, run, used: false };
				given.push(one);
				added.set(key, [...(added.get(key) ?? []), one]);
			}
			for (const [key, queue] of added) answers.set(key, { list: queue, next: 0 });
		},
		unused: () => given.filter((a) => !a.used).map((a) => `${answerKey(a.to)} (run ${a.run})`),
	};
}

function triedBody(body: "run" | "forPerson", result: AppletResult, storeChanged: Record<string, Json>, madeUp: ReadonlySet<string>): TriedBody {
	const { ok, steps, calls, callsLeftOut, log } = result;
	const failed = result.ok || result.line !== undefined ? undefined : calls.findLast((c) => !c.ok && c.answer !== undefined && result.error.startsWith(c.answer));
	const step = steps.findLast((s) => s.status === "failed")?.name;
	return {
		ok,
		...(result.ok ? {} : { error: result.error }),
		...(result.ok || result.line === undefined ? {} : { line: `${body}, line ${result.line}` }),
		...(failed === undefined ? {} : { failedCall: step === undefined ? failed.name : `${failed.name}, in step "${step}"` }),
		calls: calls.map((c) => {
			// Of the answers only what the agent did not write itself: errors, and states read from Home Assistant.
			const real = c.name.startsWith("ha.read ") && !madeUp.has(c.name.slice("ha.read ".length));
			return { name: c.name, ...(c.step === undefined ? {} : { step: steps[c.step]?.name }), ok: c.ok, sent: c.sent, ...(c.ok && !real ? {} : { answer: c.answer }) };
		}),
		callsLeftOut,
		steps: steps.map(({ name, status, detail }) => ({ name, status, detail })),
		log,
		returned: result.ok ? result.value : null,
		storeChanged,
	};
}

/** Try a version, in the caller's thread; `signal` is the chat's run. */
export async function tryVersion(deps: TrialDeps, params: TrialParams, signal?: AbortSignal): Promise<Trial> {
	const { tried, activeVersion, dailyAiTokens } = deps.applets.versionFor(params.id, params.version);
	const copy = params.real_store === true ? deps.applets.storeCopy(params.id) : undefined;
	const realNow = deps.now ?? Date.now;
	const ats = checkRuns(tried, params, realNow());

	const ended = new AbortController();
	const timer = setTimeout(() => ended.abort(new Error(OUT_OF_TIME)), TRY_MS);
	const stop = () => ended.abort(new Error(STOPPED));
	let db: ReturnType<typeof openScratchDb> | undefined;
	try {
		signal?.addEventListener("abort", stop, { once: true });
		if (signal?.aborted) stop();
		db = openScratchDb();
		const trial = await runList(deps, params, { version: tried, copy, ats, db, signal: ended.signal, dailyAiTokens });
		return {
			...trial,
			standing: standingOf({ activeVersion }, tried),
			named: params.version !== undefined,
			...(copy === undefined ? {} : { realStore: { entries: copy.entries.length, hidden: copy.hidden, leftOut: copy.leftOut } }),
		};
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", stop);
		db?.close();
	}
}

interface Begun {
	version: AppletVersion;
	copy: StoreCopy | undefined;
	ats: (number | undefined)[];
	db: ReturnType<typeof openScratchDb>;
	signal: AbortSignal;
	dailyAiTokens: number;
}

async function runList(deps: TrialDeps, params: TrialParams, { version: saved, copy, ats, db, signal, dailyAiTokens }: Begun): Promise<Omit<Trial, "standing" | "named" | "realStore">> {
	const { version, revision, hash, run, forPerson } = saved;
	// The version's own limits, never over what a whole try has.
	const limits = { ...saved.settings.limits, timeoutMs: Math.min(saved.settings.limits.timeoutMs, TRY_MS), memoryMb: Math.min(saved.settings.limits.memoryMb, MEMORY_MAX_MB) };
	const content = { settings: { ...saved.settings, limits }, run, forPerson };
	const { settings } = content;

	/** Set by the first run with `at`: from then on the try has its own time, which moves with the real one. */
	let clock: { at: number; since: number } | undefined;
	const now = () => (clock === undefined ? (deps.now ?? Date.now)() : Math.floor(clock.at + performance.now() - clock.since));
	const iso = (at: number) => new Date(at).toISOString();

	const applets = new AppletStore(db);
	const id = applets.create("draft");
	applets.putDraft(id, { ...content, version, revision, hash });
	// "Counts as on": `later` is refused for an applet that is off.
	applets.setOn(id, true);
	const kept = new AppletStateStore(db, now);
	const stateDeps: StateDeps = {
		applets,
		kept,
		secrets: { get: placeholder, declaredBy: (versions) => versions.flatMap((v) => v.settings.secrets.map(placeholder)) },
		now,
		followUpScheduled: () => {},
		changed: () => {},
	};
	const stateFor = (test: boolean, kind: string, userId?: number) => appletState(stateDeps, id, settings, { version, test, kind, userId });
	const people = (params.people ?? []).map((fields, i) => ({ userId: i + 1, name: PEOPLE_NAMES[i]!, fields: fields as Record<string, Json> }));
	const nameOf = (userId: number) => PEOPLE_NAMES[userId - 1]!;
	for (const [key, value] of Object.entries(params.store ?? {})) stateFor(false, "manual").store.set(key, value);
	// Under those, and not by `store.set`: a copy near the limit, with what is hidden spelled out, must not stop the start.
	kept.load(id, copy?.entries ?? []);

	const world = surroundings(deps);
	const made: RunnerDeps = { ha: world.ha, models: world.models, redact: redactText, fetch: world.fetch, now, signal, timedOut: TIMED_OUT };
	const inputs = new Map<string, Json>();
	const changed = (before: Map<string, string>, userId?: number) => {
		const after = kept.values(id, userId);
		return Object.fromEntries([...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key)).map((key) => [key, JSON.parse(after.get(key) ?? "null") as Json]));
	};
	const sensorsNow = () => new Map([...kept.entities(id)].map(([key, { value, attributes }]) => [key, JSON.stringify({ value, attributes })]));

	const tried: TriedRun[] = [];
	const warnings: string[] = [];
	const timeZone = deps.ha.homeConfig().time_zone ?? "UTC";
	for (const [i, asked] of params.runs.entries()) {
		if (signal.aborted) break;
		const at = ats[i];
		if (at !== undefined) clock = { at, since: performance.now() };
		made.scriptClock = clock !== undefined;
		const started = now();
		const { kind = "manual", data } = asked.trigger ?? {};
		for (const [entity, own] of Object.entries(asked.states ?? {})) world.states.set(entity, { ...own, last_changed: iso(started) });
		world.answer(i + 1, asked.answers ?? []);

		let trigger: AppletExecution["trigger"] = { kind, data: kind === "call" ? (data ?? {}) : data };
		let test = kind === "manual";
		let personal: number | undefined;
		let refused: string | undefined;
		let dueAt: number | undefined;
		if (kind === "state") {
			const { entity, to } = data as { entity: string; to: string };
			if (asked.states?.[entity] === undefined) world.states.set(entity, { ...world.states.get(entity), state: to, last_changed: iso(started) });
		} else if (kind === "input") {
			const { input, value } = data as { input: string; value: Json };
			inputs.set(input, value);
		} else if (kind === "follow_up") {
			const { followUp, person } = data as { followUp: string; person?: number };
			const row = kept.followUps(id).find((f) => f.key === followUp && f.userId === person);
			if (row === undefined) refused = `No follow-up "${followUp}"${person === undefined ? "" : ` of ${nameOf(person)}`} waits, so it did not run.`;
			else {
				kept.takeFollowUp(id, row);
				dueAt = row.dueAt;
				trigger = { kind, data: { followUp, data: row.data } };
				test = row.testVersion !== undefined;
				personal = row.userId;
			}
		}
		for (const [key, value] of Object.entries(asked.inputs ?? {})) inputs.set(key, value as Json);

		const why = refused === undefined ? wouldNotStart(settings, { kind, data }, started, timeZone, dueAt) : undefined;
		if (why !== undefined) warnings.push(`Run ${i + 1}: a real run would not start: ${why}.`);
		const head = { kind, data: trigger.data, test, at: iso(started), local: (({ date, time, weekday }) => `${weekday} ${date} ${time}`)(localTime(started, timeZone)) };
		const storeBefore = kept.values(id);
		const own = new Map(people.map((p) => [p.userId, kept.values(id, p.userId)]));
		const sensorsBefore = sensorsNow();
		let result: AppletResult = { ok: false, error: refused ?? "", steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 };
		let parts: readonly PartResult[] = [];
		if (refused === undefined) {
			await executeRun(made, {
				version,
				content,
				trigger,
				test,
				contents: true,
				model: { provider: "made-up", modelId: "made-up", name: "made-up" },
				inputs: inputValues(settings, inputs),
				state: stateFor(test, kind),
				personal: personal !== undefined,
				tokensLeft: dailyAiTokens,
				people: forPerson === undefined ? [] : people.filter((p) => personal === undefined || p.userId === personal).map((p) => ({ ...p, state: stateFor(test, kind, p.userId) })),
				finish: (whole, each) => {
					[result, parts] = [whole, each];
				},
			});
		}
		tried.push({
			...head,
			...triedBody("run", result, changed(storeBefore), world.read.madeUp),
			sensors: Object.fromEntries(
				[...sensorsNow()].filter(([key, value]) => sensorsBefore.get(key) !== value).map(([key, value]) => [key, JSON.parse(value) as { value: Json; attributes: Json }]),
			),
			followUps: kept.followUps(id).map((f) => ({ followUp: f.key, ...(f.userId === undefined ? {} : { person: nameOf(f.userId) }), due: iso(f.dueAt), data: f.data })),
			people: parts.map((part) => ({ person: nameOf(part.userId), ...triedBody("forPerson", part.result, changed(own.get(part.userId)!, part.userId), world.read.madeUp) })),
		});
	}

	const declared = [...settings.reads, ...settings.triggers.flatMap((t) => (t.kind === "state" ? [t.entity] : []))];
	const named = [...new Set([...declared, ...world.states.keys(), ...world.read.real, ...world.targets])].filter((entity) => SERVICE.test(entity));
	const snapshot = deps.ha.subsetOf(named);
	const unknown: Trial["unknown"] = { entities: [], services: [] };
	if (!snapshot.connected) warnings.push("Home Assistant is not connected, so no service or entity was checked.");
	else {
		const known = new Set(snapshot.states.map((s) => s.entity_id));
		unknown.entities = named.filter((entity) => !known.has(entity));
		const listed = new Set(deps.ha.serviceNames());
		unknown.services = [...world.services].filter((name) => !listed.has(name));
	}
	const notSet = settings.secrets.filter((name) => !deps.applets.secrets.isSet(name));
	if (notSet.length > 0) warnings.push(`Secrets not set yet: ${notSet.join(", ")}.`);
	if (forPerson !== undefined && people.length === 0) warnings.push('No "people" were given, so forPerson did not run.');

	return {
		version,
		revision,
		hash,
		runs: tried,
		...(signal.aborted ? { stopped: (signal.reason as Error).message } : {}),
		notRun: params.runs.length - tried.length,
		unanswered: [...world.unanswered],
		unused: world.unused(),
		warnings,
		unknown,
		states: { real: [...world.read.real], madeUp: [...world.read.madeUp] },
	};
}
