/**
 * What the agent reads of a try (trial.ts). Outside the fences stands only what we say ourselves, numbers, and names the
 * version declares or the try was given. What the script built or Home Assistant holds is in an untrusted-data fence: a
 * list of names, then each run. All of it is at most `ANSWER_MAX` bytes, what stands before the runs at most `HEAD_MAX`.
 * Every run gets its space, a little at a time and failed runs first; a run that does not fit is shortened and says so.
 * Every value is redacted whole before it is cut.
 */
import type { Json } from "@jeffi/shared/protocol";
import { redactJson, redactText } from "../guard/redact.ts";
import { defuse, wrapUntrusted } from "../guard/untrusted.ts";
import { shortened, TEXT_LIMIT, TEXT_MAX } from "./record.ts";
import type { Trial, TriedBody, TriedRun } from "./trial.ts";

const ANSWER_MAX = 24 * 1024;
const HEAD_MAX = 5 * 1024;
const FINISHED = "This try finished with made-up answers. It does not show that the applet works.";
/** Of a list outside the fences. */
const NAMED_MAX = 10;
const NAME_MAX = 100;
const WARNING_MAX = 400;
/** Of `HEAD_MAX`, kept for the words around the lists. */
const HEAD_WORDS = 800;

interface Room {
	/** Of an error. */
	error: number;
	/** Of what the body returned. */
	returned: number;
	/** Of any other text or value. */
	text: number;
	calls: number;
	steps: number;
	logs: number;
	entries: number;
	/** Whether the calls' contents, and what is kept, are shown at all. */
	contents: boolean;
}

/** From a run's bare result to all of it. */
const ROOMS: readonly Room[] = [
	{ error: 150, returned: 0, text: 60, calls: 0, steps: 0, logs: 0, entries: 0, contents: false },
	{ error: 400, returned: 200, text: 80, calls: 0, steps: 0, logs: 0, entries: 3, contents: false },
	{ error: 500, returned: 300, text: 80, calls: 10, steps: 5, logs: 3, entries: 4, contents: false },
	{ error: 800, returned: 400, text: 100, calls: 10, steps: 8, logs: 5, entries: 6, contents: true },
	{ error: 1000, returned: 450, text: 150, calls: 15, steps: 15, logs: 10, entries: 8, contents: true },
	{ error: 1500, returned: 900, text: 300, calls: 25, steps: 25, logs: 20, entries: 12, contents: true },
	{ error: 2000, returned: 1800, text: 600, calls: 40, steps: 40, logs: 40, entries: 20, contents: true },
];
/** The room up to which failed runs go ahead of the others. */
const FAILED_AHEAD = 4;

/** Redacted by the names in it, written as JSON, and redacted once more as a text. */
const redactedJson = (json: string) => redactText(JSON.stringify(redactJson(JSON.parse(json))));

/** The start of `text` that takes at most `max` bytes in a JSON string. */
function within(text: string, max: number): string {
	let used = 0;
	let end = 0;
	for (const char of text) {
		used += Buffer.byteLength(JSON.stringify(char)) - 2;
		if (used > max) break;
		end += char.length;
	}
	return text.slice(0, end);
}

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
		if (typeof whole === "string" ? within(whole, max) === whole : Buffer.byteLength(text) <= max) return whole;
		cuts.add(what);
		return `${within(text, max)}… (cut)`;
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
			line: cut("the end of the line", line),
			failedCall: cut("the end of the failed call's name", failedCall),
			calls: list("calls", calls, room.calls).map((c) => ({ name: cut("the ends of names", c.name), step: cut("the ends of names", c.step), ok: c.ok, sent: recorded("what calls sent", c.sent), answer: recorded("answers", c.answer) })),
			steps: list("steps", steps, room.steps).map((s) => ({ name: cut("the ends of names", s.name), status: s.status, detail: cut("step details", s.detail) })),
			log: log.slice(Math.max(0, log.length - room.logs)).map((entry) => cut("the ends of log lines", entry)),
			returned: room.returned === 0 ? undefined : cut("the end of what was returned", returned, room.returned),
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
		followUps: room.entries === 0 ? undefined : list("follow-ups", followUps, room.entries).map((f) => ({ ...f, followUp: cut("the ends of names", f.followUp), data: cut("follow-up data", f.data) })),
		people: people.map((part) =>
			room.returned === 0 ? { person: part.person, ok: part.ok, line: cut("the end of the line", part.line) } : { person: part.person, ...body(part) },
		),
	};
	if (room.returned === 0) cuts.add("what was returned");
	// `calls`, `steps` and the like that are empty say nothing.
	const compact = JSON.parse(JSON.stringify(shown, (_key, value: unknown) => (Array.isArray(value) && value.length === 0 ? undefined : value))) as Record<string, unknown>;
	return cuts.size === 0 ? compact : { ...compact, leftOut: [...cuts].join(", ") };
}

/** The bytes a list takes as it is written: as JSON, and in a fence, which changes what reads as its tags. */
const written = (value: unknown) => Buffer.byteLength(defuse(JSON.stringify(value)));

/** The first names of a list that fit in `bytes`, and how many more there are. */
function named(items: readonly string[], bytes: number, max = NAME_MAX): string[] {
	const shown: string[] = [];
	let used = 0;
	for (const item of items.slice(0, NAMED_MAX)) {
		const { text } = redacted(item);
		const start = within(text, max);
		const short = start === text ? text : `${start}…`;
		used += written(short);
		if (used > bytes) break;
		shown.push(short);
	}
	return items.length > shown.length ? [...shown, `and ${items.length - shown.length} more`] : shown;
}

function summary(run: TriedRun, i: number): string {
	const failed = run.people.filter((p) => !p.ok).length;
	return `run ${i + 1} (${run.kind}) ${run.ok ? "ok" : "failed"}${failed === 0 ? "" : `, ${failed} of ${run.people.length} people's parts failed`}`;
}

/** What ran, and why that one when no version was named. */
function ran({ standing, named: asked, version, revision, hash }: Trial): string {
	const what = { draft: "Draft", active: "Active version", approved: "Version" }[standing];
	const why = asked || standing === "draft" ? "" : ` No version was named and there is no draft, so ${standing === "active" ? "the active version" : "the newest approved one"} ran.`;
	return `${what} v${version}, revision ${revision}, hash ${hash}.${why}`;
}

function copied({ entries, hidden, leftOut }: NonNullable<Trial["realStore"]>): string {
	const changed = hidden === 0 ? "" : ` ${hidden} of them had something hidden, so the applet may act differently there.`;
	const gone = leftOut === 0 ? "" : leftOut === 1 ? " 1 more was left out, since its key holds a secret." : ` ${leftOut} more were left out, since their keys hold a secret.`;
	return `The store began as a copy of the real store, with ${entries} ${entries === 1 ? "entry" : "entries"}.${changed}${gone} Nothing was changed in the real one.`;
}

/** All that stands before the runs. The lists share what `HEAD_MAX` leaves them, and say how much they left out. */
function headOf(trial: Trial): string {
	const { runs, states, unknown, notRun } = trial;
	// Built by the script or read from Home Assistant: only their numbers stand outside.
	const lists = {
		callsWithNoMadeUpAnswer: trial.unanswered,
		statesReadFromHomeAssistant: states.real,
		entitiesHomeAssistantDoesNotKnow: unknown.entities,
		servicesHomeAssistantDidNotList: unknown.services,
	};
	const fixed = [
		trial.stopped === undefined ? FINISHED : `This try did not finish. ${trial.stopped}`,
		ran(trial),
		trial.realStore === undefined ? undefined : copied(trial.realStore),
		runs.length === 0 ? "No run ran." : `Results: ${runs.map(summary).join("; ")}.`,
		notRun === 0 ? undefined : `${notRun} run(s) did not run.`,
	].filter((line) => line !== undefined);
	const listed = Object.entries(lists).filter(([, items]) => items.length > 0);
	let left = HEAD_MAX - HEAD_WORDS - Buffer.byteLength(fixed.join("\n"));
	/** How many lists are still to come: each takes at most its part of what is left. */
	let waiting = [trial.warnings, trial.unused, states.madeUp].filter((items) => items.length > 0).length + listed.length;
	const share = (items: readonly string[], part = 1 / waiting, max?: number) => {
		waiting--;
		const shown = named(items, Math.floor(left * part), max);
		left -= written(shown);
		return shown;
	};
	// First, with up to half of it: what they say is our own advice, not a list of names.
	const warnings = trial.warnings.length === 0 ? [] : share(trial.warnings, 1 / 2, WARNING_MAX).map((warning) => `Warning: ${warning}`);
	const many = (items: readonly string[], say: (n: number) => string) => (items.length === 0 ? undefined : `${say(items.length)} (listed below).`);
	const said = [
		...fixed,
		many(trial.unanswered, (n) => `${n} call(s) had no made-up answer`),
		trial.unused.length === 0 ? undefined : `Answers no call used: ${share(trial.unused).join(", ")}.`,
		many(states.real, (n) => `${n} state(s) were read from Home Assistant`),
		states.madeUp.length === 0 ? undefined : `States you made up: ${share(states.madeUp).join(", ")}.`,
		many(unknown.entities, (n) => `Warning: Home Assistant does not know ${n} of the entities`),
		many(unknown.services, (n) => `Warning: Home Assistant did not list ${n} of the services`),
		...warnings,
	]
		.filter((line) => line !== undefined)
		.join("\n");
	if (listed.length === 0) return said;
	return `${said}\n\nListed:\n${wrapUntrusted("applet-try", JSON.stringify(Object.fromEntries(listed.map(([what, items]) => [what, share(items)]))))}`;
}

export function writeTrial(trial: Trial): string {
	const { runs } = trial;
	const head = headOf(trial);
	const once = redactions();
	const block = (i: number, room: Room) => `\n\nRun ${i + 1}:\n${wrapUntrusted("applet-try", JSON.stringify(view(runs[i]!, room, once)))}`;
	const chosen = runs.map((_run, i) => block(i, ROOMS[0]!));
	const level = runs.map(() => 0);
	let size = Buffer.byteLength(head + chosen.join(""));
	const failed = (i: number) => !runs[i]!.ok || runs[i]!.people.some((p) => !p.ok);
	const all = [...runs.keys()].sort((a, b) => Number(failed(b)) - Number(failed(a)));
	/** Give each of these runs that stands just below the room `to` that room, if it still fits. */
	const step = (which: readonly number[], to: number) => {
		for (const i of which) {
			if (level[i] !== to - 1) continue;
			const text = block(i, ROOMS[to]!);
			const grown = size - Buffer.byteLength(chosen[i]!) + Buffer.byteLength(text);
			if (grown > ANSWER_MAX) continue;
			[chosen[i], level[i], size] = [text, to, grown];
		}
	};
	step(all, 1);
	for (let to = 2; to <= FAILED_AHEAD; to++) step(all.filter(failed), to);
	for (let to = 2; to < ROOMS.length; to++) step(all, to);
	return head + chosen.join("");
}
