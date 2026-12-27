/**
 * What the agent reads of a try (trial.ts). Outside the fences stands only what we say ourselves, numbers, and names the
 * draft declares or the try was given. What the script built or Home Assistant holds is in an untrusted-data fence: a
 * list of names, then each run. All of it is at most `ANSWER_MAX` bytes. A run that does not fit is shortened and says
 * so; failed runs get their space first. Every value is redacted whole before it is cut.
 */
import type { Json } from "@jeffi/shared/protocol";
import { redactJson, redactText } from "../guard/redact.ts";
import { wrapUntrusted } from "../guard/untrusted.ts";
import { shortened, TEXT_LIMIT, TEXT_MAX } from "./record.ts";
import type { Trial, TriedBody, TriedRun } from "./trial.ts";

const ANSWER_MAX = 24 * 1024;
const FINISHED = "This try finished with made-up answers. It does not show that the applet works.";
/** Of a list outside the fences. */
const NAMED_MAX = 10;
const NAME_MAX = 100;
const WARNING_MAX = 400;

interface Room {
	/** Of an error. */
	error: number;
	/** Of any other text or value. */
	text: number;
	calls: number;
	steps: number;
	logs: number;
	entries: number;
	/** Whether the calls' contents, and what is kept, are shown at all. */
	contents: boolean;
}

/** From all of a run to its bare result. */
const ROOMS: readonly Room[] = [
	{ error: 2000, text: 600, calls: 40, steps: 40, logs: 40, entries: 20, contents: true },
	{ error: 1000, text: 150, calls: 15, steps: 15, logs: 10, entries: 8, contents: true },
	{ error: 500, text: 80, calls: 10, steps: 5, logs: 3, entries: 4, contents: false },
	{ error: 150, text: 60, calls: 0, steps: 0, logs: 0, entries: 0, contents: false },
];

/** Redacted by the names in it, written as JSON, and redacted once more as a text. */
const redactedJson = (json: string) => redactText(JSON.stringify(redactJson(JSON.parse(json))));

/** A value redacted whole: what stands for it when it fits, and the text that is cut when it does not. */
function redacted(value: unknown): { whole: Json; text: string } {
	if (typeof value === "string") {
		const text = shortened(value, Number.POSITIVE_INFINITY, redactText);
		return { whole: text, text };
	}
	const json = JSON.stringify(value) ?? "null";
	const text = shortened(json, Number.POSITIVE_INFINITY, redactedJson);
	// The structure stays unless the second look, or the length, changed it.
	return { whole: text === json ? (value as Json) : text, text };
}

/** `value`, under the name it is kept by, which may say that it is a secret. A value too long to show stays as it is. */
function under(name: string, value: unknown): unknown {
	if ((JSON.stringify(value) ?? "").length > TEXT_LIMIT) return value;
	return (redactJson({ [name]: value }) as Record<string, Json>)[name];
}

/** Each value is redacted once, and that serves every size a run is tried at. */
function redactions() {
	const values = new Map<unknown, ReturnType<typeof redacted>>();
	const kept = new Map<unknown, Map<string, unknown>>();
	return {
		of(value: unknown) {
			const done = values.get(value) ?? redacted(value);
			values.set(value, done);
			return done;
		},
		under(name: string, value: unknown): unknown {
			const names = kept.get(value) ?? new Map<string, unknown>();
			kept.set(value, names);
			if (!names.has(name)) names.set(name, under(name, value));
			return names.get(name);
		},
	};
}

/** One run as far as `room` lets it, and what of it was left out. */
function view(run: TriedRun, room: Room, once: ReturnType<typeof redactions>) {
	const cuts = new Set<string>();
	const cut = (what: string, value: unknown, max = room.text): unknown => {
		if (value === undefined) return undefined;
		const { whole, text } = once.of(value);
		if (text.length <= max) return whole;
		cuts.add(what);
		return `${text.slice(0, max)}… (cut)`;
	};
	const list = <T>(what: string, items: readonly T[], max: number) => {
		if (items.length > max) cuts.add(`${items.length - max} ${what}`);
		return items.slice(0, max);
	};
	const map = (what: string, entries: Record<string, unknown>) => {
		const kept = list(what, Object.entries(entries), room.entries).map(([name, value]) => [cut(`the ends of ${what}`, name), cut(`the ends of ${what}`, once.under(name, value))]);
		return kept.length === 0 ? undefined : (Object.fromEntries(kept) as Record<string, unknown>);
	};
	/** A call's text that the record already cut says so too. */
	const recorded = (what: string, text: string | undefined) => {
		if (!room.contents || text === undefined) return undefined;
		const kept = cut(what, text) as string;
		return text.length >= TEXT_MAX && room.text >= TEXT_MAX ? `${kept}… (cut)` : kept;
	};
	const body = ({ ok, error, line, failedCall, calls, callsLeftOut, steps, log, returned, storeChanged }: TriedBody) => {
		if (!room.contents && calls.some((c) => c.sent !== undefined)) cuts.add("what calls sent");
		if (callsLeftOut > 0) cuts.add(`${callsLeftOut} calls that were not recorded`);
		if (log.length > room.logs) cuts.add(`${log.length - room.logs} older log lines`);
		return {
			ok,
			error: cut("the end of the error", error, room.error),
			line,
			failedCall,
			calls: list("calls", calls, room.calls).map((c) => ({ name: c.name, step: c.step, ok: c.ok, sent: recorded("what calls sent", c.sent), answer: recorded("answers", c.answer) })),
			steps: list("steps", steps, room.steps).map((s) => ({ name: s.name, status: s.status, detail: cut("step details", s.detail) })),
			log: log.slice(Math.max(0, log.length - room.logs)).map((entry) => cut("the ends of log lines", entry)),
			returned: cut("the end of what was returned", returned, room.contents ? room.text * 3 : room.text),
			storeChanged: map("store entries", storeChanged),
		};
	};
	const { kind, data, test, at, local, sensors, followUps, people } = run;
	if (room.entries === 0 && (Object.keys(sensors).length > 0 || followUps.length > 0 || Object.keys(run.storeChanged).length > 0)) cuts.add("sensors, store and follow-ups");
	const shown = {
		trigger: kind,
		data: room.contents ? cut("the end of the trigger's data", data) : undefined,
		test,
		at,
		local,
		...body(run),
		sensors: room.entries === 0 ? undefined : map("sensors", sensors),
		followUps: room.entries === 0 ? undefined : list("follow-ups", followUps, room.entries).map((f) => ({ ...f, data: cut("follow-up data", f.data) })),
		people: people.map((part) =>
			room.calls === 0 ? { person: part.person, ok: part.ok, line: part.line } : { person: part.person, ...body(part) },
		),
	};
	if (room.calls === 0) cuts.add("calls, steps, log and what was returned");
	// `calls`, `steps` and the like that are empty say nothing.
	const compact = JSON.parse(JSON.stringify(shown, (_key, value: unknown) => (Array.isArray(value) && value.length === 0 ? undefined : value))) as Record<string, unknown>;
	if (room.calls === 0) delete compact.returned;
	return cuts.size === 0 ? compact : { ...compact, leftOut: [...cuts].join(", ") };
}

/** The first names of a list, and how many more there are. */
function named(items: readonly string[]): string[] {
	const shown = items.slice(0, NAMED_MAX).map((item) => {
		const { text } = redacted(item);
		return text.length <= NAME_MAX ? text : `${text.slice(0, NAME_MAX)}…`;
	});
	return items.length > shown.length ? [...shown, `and ${items.length - shown.length} more`] : shown;
}

function summary(run: TriedRun, i: number): string {
	const failed = run.people.filter((p) => !p.ok).length;
	return `run ${i + 1} (${run.kind}) ${run.ok ? "ok" : "failed"}${failed === 0 ? "" : `, ${failed} of ${run.people.length} people's parts failed`}`;
}

export function writeTrial(trial: Trial): string {
	const { runs, states, unknown, notRun } = trial;
	// Built by the script or read from Home Assistant: only their numbers stand outside.
	const lists = {
		callsWithNoMadeUpAnswer: trial.unanswered,
		statesReadFromHomeAssistant: states.real,
		entitiesHomeAssistantDoesNotKnow: unknown.entities,
		servicesHomeAssistantDidNotList: unknown.services,
	};
	const many = (items: readonly string[], say: (n: number) => string) => (items.length === 0 ? undefined : `${say(items.length)} (listed below).`);
	const said = [
		trial.stopped === undefined ? FINISHED : `This try did not finish. ${trial.stopped}`,
		`Draft v${trial.version}, revision ${trial.revision}, hash ${trial.hash}.`,
		runs.length === 0 ? "No run ran." : `Results: ${runs.map(summary).join("; ")}.`,
		notRun === 0 ? undefined : `${notRun} run(s) did not run.`,
		many(trial.unanswered, (n) => `${n} call(s) had no made-up answer`),
		trial.unused.length === 0 ? undefined : `Answers no call used: ${named(trial.unused).join(", ")}.`,
		many(states.real, (n) => `${n} state(s) were read from Home Assistant`),
		states.madeUp.length === 0 ? undefined : `States you made up: ${named(states.madeUp).join(", ")}.`,
		many(unknown.entities, (n) => `Warning: Home Assistant does not know ${n} of the entities`),
		many(unknown.services, (n) => `Warning: Home Assistant did not list ${n} of the services`),
		...trial.warnings.map((warning) => `Warning: ${warning.length > WARNING_MAX ? `${warning.slice(0, WARNING_MAX)}…` : warning}`),
	]
		.filter((line) => line !== undefined)
		.join("\n");
	const listed = Object.entries(lists).flatMap(([what, items]) => (items.length === 0 ? [] : [[what, named(items)] as const]));
	const head = listed.length === 0 ? said : `${said}\n\nListed:\n${wrapUntrusted("applet-try", JSON.stringify(Object.fromEntries(listed)))}`;

	const once = redactions();
	const block = (run: TriedRun, i: number, room: Room) => `\n\nRun ${i + 1}:\n${wrapUntrusted("applet-try", JSON.stringify(view(run, room, once)))}`;
	const chosen = runs.map((run, i) => block(run, i, ROOMS.at(-1)!));
	let size = Buffer.byteLength(head + chosen.join(""));
	const failed = (run: TriedRun) => !run.ok || run.people.some((p) => !p.ok);
	const order = [...runs.keys()].sort((a, b) => Number(failed(runs[b]!)) - Number(failed(runs[a]!)));
	for (const i of order) {
		for (const room of ROOMS) {
			const text = block(runs[i]!, i, room);
			const grown = size - Buffer.byteLength(chosen[i]!) + Buffer.byteLength(text);
			if (grown > ANSWER_MAX) continue;
			[chosen[i], size] = [text, grown];
			break;
		}
	}
	return head + chosen.join("");
}
