/** The texts and decisions of an applet's runs, without React: the list, and what one run says about itself. */
import type { AppletRunSummary, AppletSettings, Json } from "@jeffi/shared/protocol";
import { dateParts, valueText } from "./applets-lib.ts";

const field = (data: Json, key: string): string | undefined => {
	const value = data !== null && typeof data === "object" && !Array.isArray(data) ? data[key] : undefined;
	return typeof value === "string" ? value : undefined;
};

/** What started a run, with what the settings of its version say about it. */
export function triggerText(trigger: AppletRunSummary["trigger"], settings?: AppletSettings): string {
	const { kind, data } = trigger;
	const triggers = settings?.triggers ?? [];
	switch (kind) {
		case "schedule":
			return "Schedule";
		case "state": {
			const entity = field(data, "entity");
			return ["State", entity?.slice(entity.indexOf(".") + 1), field(data, "to")].filter(Boolean).join(" ");
		}
		case "event": {
			// The record holds the event's data, not its name.
			const events = triggers.flatMap((t) => (t.kind === "event" ? [t.event] : []));
			return events.length === 1 ? `Event ${events[0]}` : "Event";
		}
		case "button": {
			const key = field(data, "button");
			const name = triggers.find((t) => t.kind === "button" && t.key === key);
			return name?.kind === "button" ? `Button ${name.name}` : "Button";
		}
		case "input": {
			const key = field(data, "input");
			return key ? `Input ${key}` : "Input";
		}
		case "call":
			return "Automation";
		case "follow_up": {
			const key = field(data, "followUp");
			return settings?.followUps.find((f) => f.key === key)?.name ?? (key ? `Follow-up ${key}` : "Follow-up");
		}
		default:
			return "Run now";
	}
}

export type RunStatus = "running" | "ok" | "failed" | "timeout" | "memory" | "interrupted" | "offline";

/** The server only gives the words of an error (`applets/runner.ts`, `applets/service.ts`, `applets/calls.ts`). */
export function runStatus({ ok, finishedAt, error = "" }: Pick<AppletRunSummary, "ok" | "finishedAt" | "error">): RunStatus {
	if (finishedAt === undefined) return "running";
	if (ok) return "ok";
	if (error === "Timed out. The last call may still have happened.") return "timeout";
	if (error === "Interrupted by a restart") return "interrupted";
	if (/^(InternalError: )?out of memory$/i.test(error)) return "memory";
	if (error === "Home Assistant is not connected") return "offline";
	return "failed";
}

export const STATUS_TEXT: Record<RunStatus, string> = {
	running: "in progress",
	ok: "ok",
	failed: "failed",
	timeout: "timed out",
	memory: "out of memory",
	interrupted: "interrupted",
	offline: "not connected",
};

/** What the list says of a run: its error, or what it returned. Nothing while it goes. */
export function listResult(run: Pick<AppletRunSummary, "ok" | "finishedAt" | "error" | "value" | "parts">): string {
	if (run.finishedAt === undefined) return "";
	if (!run.ok) return run.error ?? "";
	const failed = run.parts.failed ? ` · ${run.parts.failed} of ${run.parts.total} people failed` : "";
	return `${run.value === null ? "—" : valueText(run.value)}${failed}`;
}

/** "11:42:07". */
export function clockText(at: number, timeZone?: string): string {
	const p = dateParts(at, timeZone, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
	return `${p.hour}:${p.minute}:${p.second}`;
}

/** "11:42:07.012". */
export const preciseClockText = (at: number, timeZone?: string): string => `${clockText(at, timeZone)}.${String(((at % 1000) + 1000) % 1000).padStart(3, "0")}`;

/** "Today · Mon 21 Dec", "Sun 20 Dec", with the year when it is another one. */
export function dayText(at: number, now: number, timeZone?: string): string {
	const options: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short", year: "numeric" };
	const then = dateParts(at, timeZone, options);
	const today = dateParts(now, timeZone, options);
	const day = `${then.weekday} ${then.day} ${then.month}${then.year === today.year ? "" : ` ${then.year}`}`;
	return then.day === today.day && then.month === today.month && then.year === today.year ? `Today · ${day}` : day;
}

export function groupByDay<T extends Pick<AppletRunSummary, "startedAt">>(runs: readonly T[], now: number, timeZone?: string): { day: string; runs: T[] }[] {
	const groups: { day: string; runs: T[] }[] = [];
	for (const run of runs) {
		const day = dayText(run.startedAt, now, timeZone);
		if (groups.at(-1)?.day === day) groups.at(-1)!.runs.push(run);
		else groups.push({ day, runs: [run] });
	}
	return groups;
}
