/**
 * The time side of the triggers: when a schedule ticks, whether a time is in a part of the day, and the one timer that
 * fires due schedules and follow-ups. Times of day are read in Home Assistant's time zone.
 */
import { dayIn, durationMs } from "./model.ts";
import type { AppletQueue, RunRequest } from "./runs.ts";
import type { AppletStateStore, FollowUp } from "./state-store.ts";

const DAY_MS = 86_400_000;
/** A timer does not count the time the machine was suspended, so the clock never sleeps longer than this. */
const MAX_DELAY_MS = 60_000;
/** How long overdue follow-ups wait for Home Assistant after a start. */
const HA_WAIT_MS = 5 * 60_000;
/** A follow-up whose run could not be recorded stays in the table and is tried again. */
const RETRY_MS = 60_000;

/** Run `run` in `ms`; the answer cancels it. */
export type Timer = (run: () => void, ms: number) => () => void;

export const realTimer: Timer = (run, ms) => {
	const timeout = setTimeout(run, ms);
	timeout.unref();
	return () => clearTimeout(timeout);
};

/** What that zone's clock shows at `at`, as if it were UTC. */
function wallOf(at: number, timeZone: string): number {
	const format = new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
	const part = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, Number(p.value)])) as Record<string, number>;
	return Date.UTC(part.year!, part.month! - 1, part.day, part.hour, part.minute);
}

/** The first instant of `date` at which the clock shows `time`, or has passed it where daylight saving skips it. */
function instantOf(date: string, time: string, timeZone: string): number {
	const wall = Date.parse(`${date}T${time}:00Z`);
	// The offsets a day before and after: the two there can be around a change.
	const [earlier, later] = [wall - DAY_MS, wall + DAY_MS].map((probe) => wall - (wallOf(probe, timeZone) - probe)).sort((a, b) => a - b) as [number, number];
	const exact = [earlier, later].find((at) => wallOf(at, timeZone) === wall);
	if (exact !== undefined) return exact;
	let at = earlier;
	while (wallOf(at, timeZone) < wall) at += 60_000;
	return at;
}

/** The first tick after `after`: a multiple of `every` since the Unix epoch, or once per local day `at` that time. */
export function nextTick({ every, at }: { every?: string; at?: string }, after: number, timeZone: string): number {
	if (every !== undefined) {
		const ms = durationMs(every)!;
		return (Math.floor(after / ms) + 1) * ms;
	}
	const today = Date.parse(dayIn(timeZone, new Date(after)));
	for (let day = -1; ; day++) {
		const tick = instantOf(new Date(today + day * DAY_MS).toISOString().slice(0, 10), at!, timeZone);
		if (tick > after) return tick;
	}
}

/** Start included, end not; a start later than the end spans midnight. */
export function inWindow({ start, end }: { start: string; end: string }, at: number, timeZone: string): boolean {
	const time = new Date(wallOf(at, timeZone)).toISOString().slice(11, 16);
	return start < end ? time >= start && time < end : time >= start || time < end;
}

type Due = Pick<FollowUp, "key" | "dueAt" | "testVersion" | "userId">;

const retryKey = (appletId: number, { key, dueAt, testVersion, userId }: Due) => JSON.stringify([appletId, key, dueAt, testVersion, userId]);

export interface Schedule {
	/** Its place among the version's triggers. */
	index: number;
	every?: string;
	at?: string;
}

export interface ClockDeps {
	ha: { homeConfig(): { time_zone?: string }; subsetOf(ids: string[]): { connected: boolean }; events: { onConnected(listener: () => void): () => void } };
	kept: AppletStateStore;
	queue: AppletQueue;
	now: () => number;
	timer?: Timer;
	/** A schedule ticked. */
	tick: (request: RunRequest) => void;
}

export class AppletClock {
	readonly #deps: ClockDeps;
	readonly #timer: Timer;
	readonly #schedules = new Map<number, (Schedule & { due?: number; zone?: string })[]>();
	readonly #retryAt = new Map<string, number>();
	/** No follow-up fires before this. */
	#notBefore = 0;
	/** Set while the clock goes. */
	#close: (() => void) | undefined;
	#cancel: (() => void) | undefined;

	constructor(deps: ClockDeps) {
		this.#deps = deps;
		this.#timer = deps.timer ?? realTimer;
	}

	start(): void {
		const { ha, now } = this.#deps;
		this.#notBefore = ha.subsetOf([]).connected ? 0 : now() + HA_WAIT_MS;
		this.#close = ha.events.onConnected(() => {
			this.#notBefore = 0;
			this.arm();
		});
	}

	close(): void {
		this.#close?.();
		this.#close = undefined;
		this.#cancel?.();
		this.#schedules.clear();
	}

	/** The schedules of an applet; none removes it. Missed ticks are not made up: the next one counts from now. */
	schedule(appletId: number, schedules: readonly Schedule[]): void {
		if (schedules.length === 0) this.#schedules.delete(appletId);
		else this.#schedules.set(appletId, schedules.map((s) => ({ ...s })));
	}

	/** A follow-up's run could not begin. */
	retryLater(appletId: number, followUp: Due): void {
		this.#retryAt.set(retryKey(appletId, followUp), this.#deps.now() + RETRY_MS);
		this.arm();
	}

	/** Set the timer to the next thing due. Call it whenever that may have changed. */
	arm(): void {
		if (this.#close === undefined) return;
		this.#cancel?.();
		const now = this.#deps.now();
		const timeZone = this.#deps.ha.homeConfig().time_zone;
		let next = Number.POSITIVE_INFINITY;
		for (const schedule of [...this.#schedules.values()].flat()) {
			if (timeZone === undefined) delete schedule.due;
			else {
				if (schedule.due === undefined || schedule.zone !== timeZone) [schedule.due, schedule.zone] = [nextTick(schedule, now, timeZone), timeZone];
				next = Math.min(next, schedule.due);
			}
		}
		for (const followUp of this.#open()) next = Math.min(next, this.#dueAt(followUp));
		if (next === Number.POSITIVE_INFINITY) return;
		this.#cancel = this.#timer(() => this.#wake(), Math.min(Math.max(0, next - now), MAX_DELAY_MS));
	}

	/** The follow-ups that neither wait in the queue nor for a version switch. */
	#open(): FollowUp[] {
		const { kept, queue } = this.#deps;
		return kept.allFollowUps().filter((f) => !queue.switching.has(f.appletId) && !queue.hasFollowUp(f.appletId, f));
	}

	#dueAt(followUp: FollowUp): number {
		return Math.max(followUp.dueAt, this.#notBefore, this.#retryAt.get(retryKey(followUp.appletId, followUp)) ?? 0);
	}

	#wake(): void {
		const now = this.#deps.now();
		for (const [appletId, schedules] of this.#schedules) {
			for (const schedule of schedules) {
				if (schedule.due === undefined || schedule.due > now) continue;
				delete schedule.due;
				this.#deps.tick({ appletId, trigger: { kind: "schedule" }, tick: schedule.index });
			}
		}
		for (const followUp of this.#open()) {
			if (this.#dueAt(followUp) > now) continue;
			const { appletId, key, dueAt, data, testVersion, userId } = followUp;
			this.#deps.queue.add({ appletId, trigger: { kind: "follow_up", data: { followUp: key, data } }, followUp: { key, dueAt, userId }, ...(testVersion === undefined ? {} : { testVersion }) });
		}
		this.arm();
	}
}
