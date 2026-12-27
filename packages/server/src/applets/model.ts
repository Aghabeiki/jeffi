/**
 * What an applet is: its settings as data and its two function bodies. `parseContent` is the one way in: it checks the
 * settings, fills the default limits and runs the draft check on both bodies.
 */
import { createHash } from "node:crypto";
import { createContext, Script } from "node:vm";
import { arr, bool, compile, int, lit, map, num, obj, oneOf, opt, str, union, unknown } from "@earendil-works/pi-schema";
import type { AppletSettings, AppletWeekday, Json } from "@jeffi/shared/protocol";
import { checkBody } from "./prelude.ts";

export const WEEKDAYS: readonly AppletWeekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const DEFAULT_LIMITS: AppletSettings["limits"] = { timeoutMs: 10_000, memoryMb: 128, aiCalls: 5, aiTokens: 20_000 };
/** The sensor every applet has; no declared sensor may use its key. */
const PROBLEM_KEY = "problem";
const MIN_SCHEDULE_MS = 10_000;
const MISFITS_NAMED = 10;
const PERSONAL_TEXT_MAX = 10_000;
const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
/** A schema's `pattern` can take without end on the right text, and it is checked on the server's main thread. */
const CHECK_MS = 200;
/** All the schema work of one execution together. */
const EXECUTION_CHECKS_MS = 1000;
/** Only here so that a check can be stopped: `vm` can end what runs inside `runInContext`. */
const checkContext = createContext({ check: undefined });
const checkScript = new Script("check()");

const name = str({ minLength: 1, maxLength: 60 });
/** Only keys Home Assistant keeps as they are in an entity id. */
const ENTITY_KEY = "^(?=.{1,40}$)[a-z][a-z0-9]*(_[a-z0-9]+)*$";
const ENTITY_KEY_ALLOWED = "an entity key is 1 to 40 lowercase letters, digits and underscores, starts with a letter, and has no double or trailing underscore";
const entityKey = str({ pattern: ENTITY_KEY });
const fieldKey = str({ pattern: "^[A-Za-z][A-Za-z0-9_]{0,39}$" });
const followUpKey = str({ pattern: "^[a-z][a-z0-9_-]{0,39}$" });
export const SECRET_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const secretName = str({ pattern: SECRET_NAME.source });
const entityId = str({ pattern: "^[a-z0-9_]+\\.[a-z0-9_]+$" });

const timeOfDay = str({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" });

const trigger = union([
	obj({ kind: lit("schedule"), every: opt(str()), at: opt(timeOfDay) }),
	/** `above`, `below`: fires when the number crosses into that range. `between`: only a change in that part of the day counts. */
	obj({ kind: lit("state"), entity: entityId, from: opt(str()), to: opt(str()), above: opt(num()), below: opt(num()), between: opt(obj({ start: timeOfDay, end: timeOfDay })) }),
	obj({ kind: lit("event"), event: str({ minLength: 1 }), data: opt(map(union([str(), num(), bool()]))) }),
	obj({ kind: lit("button"), key: entityKey, name }),
	obj({ kind: lit("input"), key: entityKey }),
	/** An automation call; `input` and `output` are JSON Schemas. */
	obj({ kind: lit("call"), input: opt(map(unknown())), output: opt(map(unknown())) }),
]);

const limits = obj({ timeoutMs: opt(int({ minimum: 1 })), memoryMb: opt(int({ minimum: 1 })), aiCalls: opt(int({ minimum: 0 })), aiTokens: opt(int({ minimum: 0 })) });

const settingsSchema = obj({
	name,
	description: str({ maxLength: 500 }),
	/** What this version changes, in one line. */
	change: str({ minLength: 1, maxLength: 200 }),
	triggers: arr(trigger),
	/** The Home Assistant entities the code says it reads. */
	reads: opt(arr(entityId)),
	sensors: opt(arr(obj({ kind: oneOf(["sensor", "binary_sensor"]), key: entityKey, name }))),
	inputs: opt(arr(obj({ type: oneOf(["number", "text", "select"]), key: entityKey, name, default: union([num(), str()]), unit: opt(str({ maxLength: 20 })), options: opt(arr(str(), { minItems: 1 })) }))),
	personalFields: opt(arr(obj({ type: oneOf(["text", "weekdays"]), key: fieldKey, name }))),
	followUps: opt(arr(obj({ key: followUpKey, name }))),
	secrets: opt(arr(secretName)),
	steps: opt(arr(name)),
	limits: opt(limits),
});

const contentSchema = obj({ settings: settingsSchema, run: str(), forPerson: opt(str()) });

export type { AppletSettings };
export interface AppletContent {
	settings: AppletSettings;
	run: string;
	forPerson?: string;
}

const validator = compile(contentSchema);

/** The milliseconds of `10s`, `3m`, `24h` or `1d`, or undefined. */
export function durationMs(text: unknown): number | undefined {
	const match = typeof text === "string" ? /^([1-9][0-9]{0,6})([smhd])$/.exec(text) : null;
	return match === null ? undefined : Number(match[1]) * UNIT_MS[match[2]!]!;
}

/** The date (YYYY-MM-DD) it is in that time zone: `ctx.today`, and the day of the daily AI limit. */
export function dayIn(timeZone: string, date: Date): string {
	return new Intl.DateTimeFormat("en-CA", { timeZone }).format(date);
}

/** The part of the entity ids that stays for the applet's whole life. */
export function slugOf(appletName: string): string {
	const slug = appletName.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
	return slug === "" ? "applet" : slug;
}

const entityIdOf = (domain: string, slug: string, key: string) => `${domain}.applet_${slug}_${key}`;

/** Every entity the applet has in Home Assistant with these settings. */
export function entitiesOf(slug: string, settings: AppletSettings): { id: string; domain: string; key: string; name: string }[] {
	const declared = [
		...settings.sensors.map((s) => ({ domain: s.kind, key: s.key, name: s.name })),
		...settings.inputs.map((i) => ({ domain: i.type, key: i.key, name: i.name })),
		...settings.triggers.flatMap((t) => (t.kind === "button" ? [{ domain: "button", key: t.key, name: t.name }] : [])),
		{ domain: "binary_sensor", key: PROBLEM_KEY, name: "Problem" },
	];
	return declared.map((entity) => ({ id: entityIdOf(entity.domain, slug, entity.key), ...entity }));
}

/** Whether a body calls the AI. The limits do not say it: they have defaults. */
export const usesAi = ({ run, forPerson = "" }: AppletContent) => /\bai\s*\.\s*(text|json|choose)\b/.test(`${run}\n${forPerson}`);

/** Covers the settings and both bodies. */
export function hashOf({ settings, run, forPerson }: AppletContent): string {
	return createHash("sha256").update(JSON.stringify([settings, run, forPerson ?? null])).digest("hex");
}

/** A JSON text with every object's keys in order, so that two of one value are the same text. */
const ordered = (value: unknown) =>
	JSON.stringify(value, (_key, v: unknown) => (v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

/** Whether two say the same: the settings without `change`, and both bodies, whatever the order of keys. */
export function sameContent(a: AppletContent, b: AppletContent): boolean {
	const said = ({ settings: { change: _change, ...settings }, run, forPerson }: AppletContent) => ordered([settings, run, forPerson ?? null]);
	return said(a) === said(b);
}

export function acceptsInput(input: AppletSettings["inputs"][number], value: unknown): boolean {
	return input.type === "number" ? Number.isFinite(value) : typeof value === "string" && (input.options === undefined || input.options.includes(value));
}

/** Whether these are values of the declared personal fields; a field may be missing. */
export function fitsFields(declared: AppletSettings["personalFields"], fields: unknown): boolean {
	const schema = obj(Object.fromEntries(declared.map((f) => [f.key, opt(f.type === "text" ? str({ maxLength: PERSONAL_TEXT_MAX }) : arr(oneOf(WEEKDAYS), { maxItems: WEEKDAYS.length }))])));
	return compile(schema).check(fields);
}

/** The value of every declared input: the saved one if this version still takes it, else the default. */
export function inputValues(settings: AppletSettings, saved: ReadonlyMap<string, Json>): Record<string, Json> {
	return Object.fromEntries(settings.inputs.map((i) => [i.key, acceptsInput(i, saved.get(i.key)) ? saved.get(i.key)! : i.default]));
}

export class CheckTimedOut extends Error {
	constructor() {
		super("the format could not be checked in time; its `pattern` is the likely reason");
	}
}

/** Schema work of at most `ms`. Every `compile`, check or explanation of an applet's schema goes through here. */
function bounded<T>(work: () => T, ms: number): T {
	checkContext.check = work;
	try {
		return checkScript.runInContext(checkContext, { timeout: ms }) as T;
	} catch (error) {
		if ((error as { code?: string }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw new CheckTimedOut();
		throw error;
	} finally {
		checkContext.check = undefined;
	}
}

/** The schema work of one execution: 200 ms a piece and `total` together. What is over that fails at once. */
export function schemaBudget(total = EXECUTION_CHECKS_MS) {
	let left = total;
	return <T>(work: () => T): T => {
		if (left <= 0) throw new CheckTimedOut();
		const since = performance.now();
		try {
			return bounded(work, Math.min(CHECK_MS, Math.ceil(left)));
		} finally {
			left -= performance.now() - since;
		}
	};
}

/**
 * What of `value` does not fit the JSON Schema; undefined if it fits. It names places and what the schema wants there,
 * never a value. Throws for a schema that cannot be used, and `CheckTimedOut`.
 */
export function misfit(schema: Record<string, unknown>, value: unknown): string | undefined {
	const errors = bounded(() => {
		const validator = compile(schema);
		return validator.check(value) ? [] : validator.errors(value);
	}, CHECK_MS);
	if (errors.length === 0) return undefined;
	// Unescaped, so that a field name is masked like any other text.
	const named = errors.slice(0, MISFITS_NAMED).map((e) => `${e.path.replaceAll("~1", "/").replaceAll("~0", "~") || "value"} ${e.message}`);
	// A long list of the same mistake would fill the run record and Home Assistant.
	if (errors.length > named.length) named.push(`and ${errors.length - named.length} more`);
	return named.join("; ");
}

function unique(what: string, keys: readonly string[]): void {
	const repeated = keys.find((key, i) => keys.indexOf(key) !== i);
	if (repeated !== undefined) throw new Error(`${what}: "${repeated}" is there twice`);
}

function checkSettings(settings: AppletSettings): void {
	unique("sensors", settings.sensors.map((s) => s.key));
	unique("inputs", settings.inputs.map((i) => i.key));
	unique("buttons", settings.triggers.flatMap((t) => (t.kind === "button" ? [t.key] : [])));
	unique("personalFields", settings.personalFields.map((f) => f.key));
	unique("followUps", settings.followUps.map((f) => f.key));
	if (settings.sensors.some((s) => s.key === PROBLEM_KEY)) throw new Error(`sensors: "${PROBLEM_KEY}" is the applet's own problem sensor, use another key`);
	for (const input of settings.inputs) {
		if ((input.type === "select") !== (input.options !== undefined)) throw new Error(`inputs: "${input.key}": a select has options, and only a select`);
		if (!acceptsInput(input, input.default)) throw new Error(`inputs: "${input.key}": the default is not a value it takes`);
		if (input.unit !== undefined && input.type !== "number") throw new Error(`inputs: "${input.key}": only a number has a unit`);
	}
	for (const t of settings.triggers) {
		if (t.kind === "state") {
			if ((t.above !== undefined || t.below !== undefined) && (t.from !== undefined || t.to !== undefined)) throw new Error('triggers: "above" and "below" do not go with "from" or "to"');
			if (t.above !== undefined && t.below !== undefined && t.above >= t.below) throw new Error('triggers: "above" must be lower than "below"');
			if (t.between !== undefined && t.between.start === t.between.end) throw new Error('triggers: "between" needs two different times');
		} else if (t.kind === "schedule") {
			if ((t.every === undefined) === (t.at === undefined)) throw new Error('triggers: a schedule has either "every" or "at"');
			if (t.every === undefined) continue;
			const ms = durationMs(t.every);
			if (ms === undefined) throw new Error(`triggers: "${t.every}" is not a duration such as 30s, 5m, 1h or 1d`);
			if (ms < MIN_SCHEDULE_MS) throw new Error("triggers: a schedule runs at most every 10 s");
		} else if (t.kind === "event" && t.event === "state_changed") {
			throw new Error('triggers: "state_changed" is refused as an event: use a state trigger on the entity');
		} else if (t.kind === "call") {
			for (const side of ["input", "output"] as const) {
				try {
					// Checking any value also finds a schema that only refers to itself.
					if (t[side] !== undefined) misfit(t[side], null);
				} catch (error) {
					const why = error instanceof RangeError ? "it refers to itself without end" : (error as Error).message;
					throw new Error(`triggers: the call's "${side}" is not a usable JSON Schema: ${why}`);
				}
			}
		} else if (t.kind === "input" && !settings.inputs.some((i) => i.key === t.key)) {
			throw new Error(`triggers: there is no input "${t.key}"`);
		}
	}
}

/** Parse what the agent wrote; the error says what to change. */
export function parseContent(raw: unknown): AppletContent {
	if (!validator.check(raw)) throw new Error(validator.errors(raw).map((e) => `${e.path || "applet"}: ${e.message.includes(ENTITY_KEY) ? ENTITY_KEY_ALLOWED : e.message}`).join("; "));
	const given = raw.settings;
	const settings: AppletSettings = {
		name: given.name,
		description: given.description,
		change: given.change,
		triggers: given.triggers,
		reads: given.reads ?? [],
		sensors: given.sensors ?? [],
		inputs: given.inputs ?? [],
		personalFields: given.personalFields ?? [],
		followUps: given.followUps ?? [],
		secrets: given.secrets ?? [],
		steps: given.steps ?? [],
		limits: { ...DEFAULT_LIMITS, ...given.limits },
	};
	checkSettings(settings);
	if (raw.forPerson === undefined && settings.personalFields.length > 0) throw new Error("personalFields: they need a forPerson body");
	for (const [label, body, personal] of [["run", raw.run, false], ["forPerson", raw.forPerson, true]] as const) {
		const refused = body === undefined ? undefined : checkBody(body, personal);
		if (refused !== undefined) throw new Error(`${label}: ${refused}`);
	}
	return { settings, run: raw.run, ...(raw.forPerson === undefined ? {} : { forPerson: raw.forPerson }) };
}
