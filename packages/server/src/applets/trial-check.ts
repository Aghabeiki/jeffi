/**
 * What is looked at before and between the runs of a try (trial.ts): what is refused before anything runs, and whether a
 * real run would start at all, by the rules of the triggers themselves.
 */
import type { AppletTrigger, AppletVersion } from "@jeffi/shared/protocol";
import { inWindow, instantFrom } from "./clock.ts";
import { acceptsInput, type AppletSettings, fitsFields, misfit } from "./model.ts";
import type { TrialParams, TrialRun } from "./trial.ts";
import { changes, crosses, eventMatches, numberOf } from "./triggers.ts";

const WEB = /^([A-Za-z]+) (https?:\/\/\S+)$/;
/** A service, and an entity id, which have one shape. */
export const SERVICE = /^[a-z0-9_]+\.[a-z0-9_]+$/;
/** A try's run takes some real time itself: a follow-up due within this is due. */
const DUE_SLACK_MS = 1000;

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** An answer's `to` as a call is looked up: a method and an address without its query, a service, or `ai`. */
export function answerKey(to: string): string | undefined {
	if (to === "ai" || SERVICE.test(to)) return to;
	const web = WEB.exec(to);
	if (web === null || !URL.canParse(web[2]!)) return undefined;
	const url = new URL(web[2]!);
	return `${web[1]!.toUpperCase()} ${url.origin}${url.pathname}`;
}

function refuse(run: number, why: string): never {
	throw new Error(`Run ${run}: ${why}`);
}

/** The trigger of one run, checked against what the version declares; the data is as `ctx.trigger.data` has it. */
function checkTrigger(settings: AppletSettings, run: TrialRun, n: number, people: number): void {
	const { kind = "manual", data } = run.trigger ?? {};
	const declared = <K extends AppletTrigger["kind"]>(of: K) => settings.triggers.filter((t): t is Extract<AppletTrigger, { kind: K }> => t.kind === of);
	const need = <K extends AppletTrigger["kind"]>(of: K) => {
		const found = declared(of);
		if (found.length === 0) refuse(n, `this version has no ${of} trigger. It takes: ${["manual", ...new Set(settings.triggers.map((t) => t.kind))].join(", ")}.`);
		return found;
	};
	/** The keys of `data`: all of `required`, and none but those and `optional`. */
	const shape = (required: string[], optional: string[] = []) => {
		if (isObject(data) && required.every((k) => k in data) && Object.keys(data).every((k) => required.includes(k) || optional.includes(k))) return data;
		return refuse(n, `the data of a ${kind} trigger is {${[...required, ...optional.map((k) => `${k}?`)].join(", ")}}.`);
	};
	const oneOf = (what: string, value: unknown, allowed: string[]) => {
		if (!allowed.includes(value as string)) refuse(n, `this version has no ${what} "${String(value)}". It has: ${allowed.join(", ") || "none"}.`);
	};
	switch (kind) {
		case "manual":
		case "schedule":
			if (kind === "schedule") need("schedule");
			if (data !== undefined) refuse(n, `a ${kind} trigger has no data.`);
			return;
		case "state": {
			const found = need("state");
			const given = shape(["entity", "to"], ["from"]);
			oneOf("state trigger on", given.entity, found.map((t) => t.entity));
			if (typeof given.to !== "string" || (given.from !== undefined && typeof given.from !== "string")) refuse(n, '"from" and "to" are states, so texts.');
			return;
		}
		case "event":
			need("event");
			if (!isObject(data)) refuse(n, "the data of an event trigger is the event's data, an object.");
			return;
		case "button": {
			const found = need("button");
			oneOf("button", shape(["button"]).button, found.map((t) => t.key));
			return;
		}
		case "input": {
			const found = need("input");
			const given = shape(["input", "value"]);
			oneOf("input trigger on", given.input, found.map((t) => t.key));
			if (!acceptsInput(settings.inputs.find((i) => i.key === given.input)!, given.value)) refuse(n, `the input "${String(given.input)}" does not take this value.`);
			return;
		}
		case "call": {
			const [trigger] = need("call");
			const input = data ?? {};
			const wrong = !isObject(input) ? "it is not an object" : trigger!.input === undefined ? undefined : misfit(trigger!.input, input);
			if (wrong !== undefined) refuse(n, `the data of the call does not fit its input: ${wrong}.`);
			return;
		}
		case "follow_up": {
			const given = shape(["followUp"], ["person"]);
			oneOf("follow-up", given.followUp, settings.followUps.map((f) => f.key));
			const person = given.person;
			if (person !== undefined && !(Number.isInteger(person) && (person as number) >= 1 && (person as number) <= people)) refuse(n, `"person" is the number of a person in "people", of which there are ${people}.`);
		}
	}
}

/** Everything that is refused before anything runs. Returns each run's `at` in milliseconds. */
export function checkRuns(version: AppletVersion, params: TrialParams, now: number): (number | undefined)[] {
	const { settings, forPerson } = version;
	const people = params.people ?? [];
	if (people.length > 0 && forPerson === undefined) throw new Error('This version has no forPerson, so leave "people" out.');
	if (!people.every((fields) => fitsFields(settings.personalFields, fields))) {
		throw new Error(`"people" takes this version's personal fields only: ${settings.personalFields.map((f) => `${f.key} (${f.type === "text" ? "a text" : 'a list such as ["mon"]'})`).join(", ") || "none"}.`);
	}
	let before: number | undefined;
	return params.runs.map((run, i) => {
		const n = i + 1;
		checkTrigger(settings, run, n, people.length);
		for (const [key, value] of Object.entries(run.inputs ?? {})) {
			const input = settings.inputs.find((declared) => declared.key === key);
			if (input === undefined) refuse(n, `this version has no input "${key}". It has: ${settings.inputs.map((d) => d.key).join(", ") || "none"}.`);
			if (!acceptsInput(input, value)) refuse(n, `the input "${key}" does not take this value.`);
		}
		for (const entity of Object.keys(run.states ?? {})) {
			if (!SERVICE.test(entity)) refuse(n, `"${entity}" is not an entity id such as light.hall.`);
		}
		for (const { to, status } of run.answers ?? []) {
			const key = answerKey(to);
			if (key === undefined) refuse(n, `an answer is "to" a call such as "GET https://host/path", "weather.get_forecasts" or "ai", not "${to}".`);
			if (status !== undefined && !(WEB.test(key) && status >= 200 && status <= 599)) refuse(n, '"status" is for a web request, from 200 to 599.');
		}
		if (run.at === undefined) {
			before ??= now;
			return undefined;
		}
		let at: number;
		try {
			at = instantFrom(run.at);
		} catch (error) {
			return refuse(n, `"at": ${(error as Error).message}`);
		}
		if (at < 0) refuse(n, '"at" is 1970 or later.');
		if (before !== undefined && at < before) refuse(n, '"at" is before the run before it. Runs go forward in time.');
		before = at;
		return at;
	});
}

type StateTrigger = Extract<AppletTrigger, { kind: "state" }>;

/** Without `from` the change is from the trigger's own, or from some other value. */
function stateFires(trigger: StateTrigger, from: string | undefined, to: string): boolean {
	if (trigger.above === undefined && trigger.below === undefined) return changes(trigger, from ?? trigger.from ?? "", to);
	const after = numberOf(to);
	// A number that is not known is in no range.
	return after !== undefined && crosses(trigger, numberOf(from) ?? Number.NaN, after);
}

/**
 * Why a real run would not start at `at` for this trigger, or undefined. `dueAt`: of the follow-up that waits. The data
 * passed `checkRuns`.
 */
export function wouldNotStart(settings: AppletSettings, { kind, data }: { kind: string; data?: unknown }, at: number, timeZone: string, dueAt?: number): string | undefined {
	if (kind === "state") {
		const { entity, from, to } = data as { entity: string; from?: string; to: string };
		const fires = settings.triggers.some((t) => t.kind === "state" && t.entity === entity && (t.between === undefined || inWindow(t.between, at, timeZone)) && stateFires(t, from, to));
		return fires ? undefined : "no state trigger fires for this change at this time";
	}
	if (kind === "event") return settings.triggers.some((t) => t.kind === "event" && eventMatches(t, data as Record<string, unknown>)) ? undefined : "no event trigger matches this data";
	return dueAt !== undefined && dueAt - at >= DUE_SLACK_MS ? "the follow-up is not due yet at this time" : undefined;
}
