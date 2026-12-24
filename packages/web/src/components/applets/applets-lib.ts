/** The texts and decisions of the applet pages, without React: trigger chips, times, values, the personal form. */
import type { AppletDetail, AppletSettings, AppletSummary, AppletTrigger, AppletWeekday, Json, MemberApplet } from "@jeffi/shared/protocol";
import { formatDuration } from "../../lib/format.ts";
import { type AppletPage, type AppletsState, isAdminDetail, type ListedApplet } from "../../state/applets-state.ts";

export const isSummary = (a: ListedApplet): a is AppletSummary => "on" in a;

/** A prompt goes below what is already typed, with an empty line between. */
export const withPrefill = (typed: string, prompt: string): string => (typed.trim() ? `${typed.trimEnd()}\n\n${prompt}` : prompt);

/** What a prefill left in the input, and what was typed before it. */
export interface Prefilled {
	text: string;
	before: string;
}

/** A prefill nobody changed since is replaced by the next one; anything else in the input counts as typed. */
export function nextPrefill(input: string, last: Prefilled | undefined, prompt: string): Prefilled {
	const before = input === last?.text ? last.before : input;
	return { before, text: withPrefill(before, prompt) };
}

/** Which page it is: each one gets its own pane, so it opens at the top. */
export const pageKey = (page: AppletPage): string => (page.kind === "list" ? "list" : page.kind === "applet" ? `${page.id}` : `${page.id}/${page.runId}`);

type Failure = { error?: string };
export type AppletsView =
	| { kind: "loading" }
	| { kind: "failed"; error: string }
	| { kind: "gone" }
	| ({ kind: "admin-list"; applets: AppletSummary[] } & Failure)
	| ({ kind: "member-list"; applets: MemberApplet[] } & Failure)
	| ({ kind: "admin-applet"; name: string; detail?: AppletDetail } & Failure)
	| ({ kind: "member-applet"; applet: MemberApplet } & Failure);

/** Which page the pane shows. `error` beside a page: what is on screen was read before, and reading it again failed. */
export function appletsView({ page, list, listError, open }: AppletsState, admin: boolean): AppletsView | undefined {
	if (!page) return undefined;
	const unread = (error: string | undefined): AppletsView => (error === undefined ? { kind: "loading" } : { kind: "failed", error });
	if (page.kind === "list") {
		if (!list) return unread(listError);
		return admin ? { kind: "admin-list", applets: list.filter(isSummary), error: listError } : { kind: "member-list", applets: list.filter((a): a is MemberApplet => !isSummary(a)), error: listError };
	}
	const listed = list?.find((a) => a.id === page.id);
	// A list without it is the server saying it is gone, or no longer for this person.
	if (list && !listed) return { kind: "gone" };
	const found = open?.detail ?? listed;
	const error = open?.error ?? listError;
	if (!found) return unread(error);
	if (admin) {
		const detail = open?.detail && isAdminDetail(open.detail) ? open.detail : undefined;
		return { kind: "admin-applet", name: found.name, error, ...(detail ? { detail } : {}) };
	}
	// An admin's shape on a member's page is not for showing.
	return isSummary(found) ? unread(error) : { kind: "member-applet", applet: found, error };
}

/** On, and its last run failed. A run that still goes has not. */
export const isFailing = (a: AppletSummary): boolean => a.on && a.lastRun?.ok === false;

export const failingCount = (list: readonly ListedApplet[]): number => list.filter((a) => isSummary(a) && isFailing(a)).length;

const UNIT: Record<string, [one: string, short: string]> = { s: ["second", "s"], m: ["minute", "min"], h: ["hour", "h"], d: ["day", "days"] };

function everyText(every: string): string {
	const match = /^(\d+)([smhd])$/.exec(every);
	if (!match) return `Every ${every}`;
	const [one, short] = UNIT[match[2]!]!;
	return match[1] === "1" ? `Every ${one}` : `Every ${match[1]} ${short}`;
}

/** `time`: what the clock starts; `home`: what Home Assistant does. */
export interface TriggerChip {
	text: string;
	kind: "time" | "home";
}

function triggerChip(t: AppletTrigger): TriggerChip {
	switch (t.kind) {
		case "schedule":
			return { kind: "time", text: t.at ? `Daily ${t.at}` : everyText(t.every ?? "") };
		case "state":
			return { kind: "home", text: `State ${t.entity.slice(t.entity.indexOf(".") + 1)}` };
		case "event":
			return { kind: "home", text: `Event ${t.event}` };
		case "button":
			return { kind: "home", text: "Button" };
		case "input":
			return { kind: "home", text: `Input ${t.key}` };
		case "call":
			return { kind: "home", text: "Automation" };
	}
}

/** Two chips at most: with more, the first and how many are left. */
export function triggerChips(applet: Pick<AppletSummary, "triggers" | "hasFollowUps">): TriggerChip[] {
	const chips = applet.triggers.map(triggerChip);
	if (applet.hasFollowUps) chips.push({ kind: "time", text: "Follow-up" });
	return chips.length <= 2 ? chips : [chips[0]!, { kind: "time", text: `+${chips.length - 1}` }];
}

export const dateParts = (ms: number, timeZone?: string, options?: Intl.DateTimeFormatOptions) =>
	Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone, ...options }).formatToParts(ms).map((p) => [p.type, p.value]));

/** "Today 11:42", "Yesterday 18:00", else "21 Dec 07:00" (with the year when it is another one). */
export function whenText(at: number, now: number, timeZone?: string): string {
	const parts = (ms: number) => dateParts(ms, timeZone, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
	const then = parts(at);
	const today = parts(now);
	const day = (p: typeof then) => `${p.day} ${p.month} ${p.year}`;
	const clock = `${then.hour}:${then.minute}`;
	if (day(then) === day(today)) return `Today ${clock}`;
	// Calendar days counted as numbers: right also on the days the clocks change.
	const dayNumber = (ms: number) => {
		const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms).split("-").map(Number);
		return Date.UTC(y!, m! - 1, d!) / 86_400_000;
	};
	if (dayNumber(now) - dayNumber(at) === 1) return `Yesterday ${clock}`;
	return `${then.day} ${then.month}${then.year === today.year ? "" : ` ${then.year}`} ${clock}`;
}

/** "35 ms", "2.6 s", "1m 05s". */
export function runTime(ms: number): string {
	if (ms < 100) return `${Math.round(ms)} ms`;
	return ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : formatDuration(ms);
}

/** When the last run began and how long it took; a run that still goes has no length. */
export function lastRunText(run: AppletSummary["lastRun"], now: number, timeZone?: string): string | undefined {
	if (!run) return undefined;
	const when = whenText(run.startedAt, now, timeZone);
	return run.finishedAt === undefined ? when : `${when} · ${runTime(run.finishedAt - run.startedAt)}`;
}

/** A value as one text: a string as it is, anything else as compact JSON. */
export const valueText = (value: Json): string => (typeof value === "string" ? value : JSON.stringify(value));

/** When a member's applet last wrote something they see. */
export function memberTime(applet: MemberApplet): number | undefined {
	const times = [applet.result?.at, ...applet.sensors.map((s) => s.at)].filter((at) => at !== undefined);
	return times.length ? Math.max(...times) : undefined;
}

export const hasFilledIn = (applet: MemberApplet): boolean => applet.personalFields.some((f) => fieldValue(f, applet.fields[f.key]).length > 0);

export const WEEKDAYS: readonly AppletWeekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

type Field = AppletSettings["personalFields"][number];
export type FieldValues = Record<string, Json>;

/** What a field holds, whatever an older version of the applet stored under its key. */
export function fieldValue(field: Field, value: Json | undefined): string | AppletWeekday[] {
	if (field.type === "text") return typeof value === "string" ? value : "";
	return Array.isArray(value) ? WEEKDAYS.filter((day) => value.includes(day)) : [];
}

const same = (a: Json | undefined, b: Json | undefined) => JSON.stringify(a) === JSON.stringify(b);

/** What the person typed that the server does not have yet: a new read of the applet never replaces it. */
export function pendingEdits(fields: readonly Field[], edits: FieldValues, saved: FieldValues): FieldValues {
	return Object.fromEntries(Object.entries(edits).filter(([key, value]) => {
		const field = fields.find((f) => f.key === key);
		return field !== undefined && !same(fieldValue(field, value), fieldValue(field, saved[key]));
	}));
}

/** What Save sends: every declared field as the form shows it, and nothing else. */
export function fieldsToSave(fields: readonly Field[], edits: FieldValues, saved: FieldValues): FieldValues {
	return Object.fromEntries(fields.map((f) => [f.key, fieldValue(f, f.key in edits ? edits[f.key] : saved[f.key])]));
}
