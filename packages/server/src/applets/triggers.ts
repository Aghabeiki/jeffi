/**
 * What starts an applet by itself. While it is on, the triggers of its active version are listened to: state changes
 * and named events here, schedules and follow-ups through the clock, and Jeffi's own finished runs. While a version
 * switch waits, nothing starts a run.
 */
import type { AppletNotConnected, AppletTrigger } from "@jeffi/shared/protocol";
import type { HaEntityState } from "../ha/types.ts";
import type { AppletHa } from "./calls.ts";
import { AppletClock, inWindow, type Timer } from "./clock.ts";
import type { AppletQueue, RunRequest } from "./runs.ts";
import type { AppletStateStore } from "./state-store.ts";
import type { FinishedRun } from "./service.ts";
import type { AppletStore } from "./store.ts";

type StateTrigger = Extract<AppletTrigger, { kind: "state" }>;

export interface TriggerDeps {
	ha: AppletHa;
	applets: AppletStore;
	kept: AppletStateStore;
	queue: AppletQueue;
	now: () => number;
	timer?: Timer;
	/** What `notConnected` answers changed. */
	changed: () => void;
}

/** The event of a finished run: Jeffi's own, never one of Home Assistant. `applet` in its data is the slug. */
const FINISHED_EVENT = "jeffi_applet_finished";
/** A change to or from these counts only when the trigger names them. */
const NO_VALUE = new Set(["unavailable", "unknown"]);

/** What a run that ended is told as, to triggers and over MQTT. */
export const finishedData = ({ applet, runId, ok, error, result }: FinishedRun) => ({ applet, run_id: runId, ok, ...(error === undefined ? {} : { error }), result });
export type FinishedData = ReturnType<typeof finishedData>;

/** Whether a change of state is what a `from`/`to` trigger fires on. */
export function changes({ from, to }: StateTrigger, old: string, next: string): boolean {
	return old !== next && (from === undefined || from === old) && (to === undefined || to === next) && [old, next].every((v) => !NO_VALUE.has(v) || from === v || to === v);
}

/** Whether a number is in the range of an `above`/`below` trigger. */
const inRange = ({ above, below }: StateTrigger, value: number) => (above === undefined || value > above) && (below === undefined || value < below);

/** Whether an `above`/`below` trigger fires: the number crossed into its range. */
export const crosses = (trigger: StateTrigger, before: number, after: number) => !inRange(trigger, before) && inRange(trigger, after);

/** Whether an event's data is what the trigger asks for. */
export const eventMatches = ({ data: wanted }: Extract<AppletTrigger, { kind: "event" }>, data: Record<string, unknown>) => Object.entries(wanted ?? {}).every(([key, value]) => data[key] === value);

export function numberOf(state: string | undefined): number | undefined {
	return state === undefined || state.trim() === "" || !Number.isFinite(Number(state)) ? undefined : Number(state);
}

interface Listening {
	version: number;
	triggers: AppletTrigger[];
	off: (() => void)[];
	refused: Map<AppletTrigger, string>;
}

export class AppletTriggers {
	readonly #deps: TriggerDeps;
	readonly #clock: AppletClock;
	readonly #listening = new Map<number, Listening>();
	#started = false;
	#offConnected: (() => void) | undefined;
	/** Whether schedules had a time zone when Home Assistant last connected. */
	#zoneKnown = false;

	constructor(deps: TriggerDeps) {
		this.#deps = deps;
		this.#clock = new AppletClock({ ...deps, tick: (request) => this.#fire(request) });
	}

	/** Listen for every applet that is on. Before this, nothing starts by itself. */
	listen(): void {
		this.#started = true;
		this.#clock.start();
		const { ha, changed } = this.#deps;
		this.#zoneKnown = ha.homeConfig().time_zone !== undefined;
		this.#offConnected = ha.events.onConnected(() => {
			const known = ha.homeConfig().time_zone !== undefined;
			if (known === this.#zoneKnown) return;
			this.#zoneKnown = known;
			if ([...this.#listening.values()].some((l) => l.triggers.some((t) => t.kind === "schedule"))) changed();
		});
		for (const { id } of this.#deps.applets.list()) this.sync(id);
	}

	close(): void {
		this.#started = false;
		this.#offConnected?.();
		for (const id of [...this.#listening.keys()]) this.#drop(id);
		this.#clock.close();
	}

	/** Make what is listened to follow the applet as it now is: on or off, and its active version. */
	sync(id: number): void {
		if (!this.#started) return;
		const applet = this.#deps.applets.get(id);
		const version = applet?.on === true ? applet.activeVersion : undefined;
		if (this.#listening.get(id)?.version !== version) {
			this.#drop(id);
			if (version !== undefined) this.#add(id, version);
		}
		this.#clock.arm();
	}

	/** A run ended: start the applets that listen for it, but never the one that ran. */
	finished(run: FinishedRun): void {
		const data: Record<string, unknown> = finishedData(run);
		for (const [appletId, { triggers }] of this.#listening) {
			if (this.#deps.applets.get(appletId)!.slug === run.applet) continue;
			for (const trigger of triggers) {
				if (trigger.kind === "event" && trigger.event === FINISHED_EVENT) this.#event(appletId, trigger, data);
			}
		}
	}

	/** A follow-up was scheduled. */
	followUpsChanged(): void {
		this.#clock.arm();
	}

	retryLater(appletId: number, followUp: { key: string; dueAt: number; testVersion?: number; userId?: number }): void {
		this.#clock.retryLater(appletId, followUp);
	}

	/** The triggers that cannot fire at the moment, and why. */
	notConnected(id: number): AppletNotConnected[] {
		const listening = this.#listening.get(id);
		if (listening === undefined) return [];
		const noZone = this.#deps.ha.homeConfig().time_zone === undefined;
		return listening.triggers.flatMap((trigger) => {
			const refused = listening.refused.get(trigger);
			if (refused !== undefined) return [{ trigger, reason: `Home Assistant refused the event: ${refused}` }];
			return trigger.kind === "schedule" && noZone ? [{ trigger, reason: "Home Assistant's time zone is not known yet" }] : [];
		});
	}

	#drop(id: number): void {
		for (const off of this.#listening.get(id)?.off ?? []) off();
		this.#listening.delete(id);
		this.#clock.schedule(id, []);
	}

	#add(id: number, version: number): void {
		const { events } = this.#deps.ha;
		const { triggers } = this.#deps.applets.version(id, version)!.settings;
		const listening: Listening = { version, triggers, off: [], refused: new Map() };
		this.#listening.set(id, listening);
		this.#clock.schedule(
			id,
			triggers.flatMap((t, index) => (t.kind === "schedule" ? [{ index, every: t.every, at: t.at }] : [])),
		);
		for (const trigger of triggers) {
			if (trigger.kind === "state") listening.off.push(events.onState(trigger.entity, this.#stateListener(id, trigger)));
			if (trigger.kind !== "event" || trigger.event === FINISHED_EVENT) continue;
			listening.off.push(
				events.onEvent(trigger.event, {
					event: (data) => this.#event(id, trigger, data),
					refused: (reason) => {
						if (listening.refused.get(trigger) === reason) return;
						if (reason === undefined) listening.refused.delete(trigger);
						else listening.refused.set(trigger, reason);
						this.#deps.changed();
					},
				}),
			);
		}
	}

	#event(appletId: number, trigger: Extract<AppletTrigger, { kind: "event" }>, data: Record<string, unknown>): void {
		if (eventMatches(trigger, data)) this.#fire({ appletId, trigger: { kind: "event", data } });
	}

	#stateListener(id: number, trigger: StateTrigger) {
		const { above, below, between, entity } = trigger;
		/** The last number seen, for when the state before a change is none. */
		let last: number | undefined;
		return (old: HaEntityState | undefined, next: HaEntityState | undefined) => {
			let fires: boolean;
			if (above === undefined && below === undefined) fires = old !== undefined && next !== undefined && changes(trigger, old.state, next.state);
			else {
				const before = numberOf(old?.state) ?? last;
				const after = numberOf(next?.state);
				last = after ?? before;
				fires = before !== undefined && after !== undefined && crosses(trigger, before, after);
			}
			if (!fires || (between !== undefined && !inWindow(between, this.#deps.now(), this.#deps.ha.homeConfig().time_zone ?? "UTC"))) return;
			this.#fire({ appletId: id, trigger: { kind: "state", data: { entity, from: old?.state, to: next?.state } } });
		};
	}

	#fire(request: RunRequest): void {
		if (!this.#deps.queue.switching.has(request.appletId)) this.#deps.queue.add(request);
	}
}
