/** An `AppletService` on a real jeffi.sqlite in a temp dir, with a clock the test moves. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppletRunView } from "@jeffi/shared/protocol";
import { afterEach } from "vitest";
import { ModelManager } from "../src/models/manager.ts";
import type { AppletHa } from "../src/applets/calls.ts";
import { checkDraft } from "../src/applets/draft-check.ts";
import { AppletService, type DailyLimit } from "../src/applets/service.ts";
import { redactText } from "../src/guard/redact.ts";
import { HaEvents } from "../src/ha/events.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { fauxModels } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

export const ADMIN = { userId: 1, admin: true, wholeHome: true };
export const SAM = { userId: 2, admin: false, wholeHome: true };
export const KIM = { userId: 3, admin: false, wholeHome: true };

/** What the applet's HTTP calls get: each waits until the test lets it answer, so a run can be held open. */
function heldFetch() {
	const held: { path: string; release: () => void }[] = [];
	const arrived: (() => void)[] = [];
	const fetcher = ((url: URL, init?: RequestInit) =>
		new Promise<Response>((resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
			held.push({ path: url.pathname.slice(1), release: () => resolve(new Response("ok")) });
			for (const wake of arrived.splice(0)) wake();
		})) as typeof fetch;
	/** The paths of the held calls, once there are `count`. */
	const calls = async (count: number) => {
		while (held.length < count) await new Promise<void>((wake) => arrived.push(wake));
		return held.map((h) => h.path);
	};
	/** Let the oldest held call of `path` (or of all) answer. */
	const release = (path?: string) => {
		const at = path === undefined ? 0 : held.findIndex((h) => h.path === path);
		held.splice(at, 1)[0]!.release();
	};
	return { fetcher, calls, release };
}

/**
 * Home Assistant as the applets see it: the real event hub over subscriptions that are only listed. `time_zone` and
 * `connected` are the test's to set.
 */
function fakeHa() {
	const home: { time_zone?: string; connected: boolean } = { time_zone: "Europe/Amsterdam", connected: false };
	const subscriptions = new Map<number, string>();
	const refusedEvents = new Set<string>();
	/** Subscriptions whose command times out, although Home Assistant still takes them. */
	const lateEvents = new Set<string>();
	let nextId = 0;
	const events = new HaEvents((command) => {
		const id = ++nextId;
		if (command.type === "unsubscribe_events") subscriptions.delete(command.subscription as number);
		// An event type, or the topic of an MQTT subscription.
		else if (refusedEvents.has((command.event_type ?? command.topic) as string)) return { id, done: Promise.reject(new Error("Unauthorized")) };
		else subscriptions.set(id, (command.event_type ?? command.topic) as string);
		return { id, done: lateEvents.has((command.event_type ?? command.topic) as string) ? Promise.reject(new Error("timed out")) : Promise.resolve() };
	});
	const ha = {
		events,
		homeConfig: () => home,
		subsetOf: () => ({ connected: home.connected, states: [] }),
		callService: async () => null,
		notifyServices: () => [],
		snapshot: () => ({ connected: home.connected, states: [] }),
		serviceNames: () => [],
	} as unknown as AppletHa;
	const connect = () => {
		home.connected = true;
		events.connected();
	};
	/** A live state change; `undefined` for an entity that was not, or is no longer, there. */
	const change = (entity: string, from: string | undefined, to: string | undefined) => {
		const state = (value: string | undefined) => (value === undefined ? undefined : { entity_id: entity, state: value, attributes: {} });
		events.stateChanged(entity, state(from), state(to));
	};
	const emit = (type: string, data: Record<string, unknown> = {}) => {
		for (const [id, of] of subscriptions) if (of === type) events.deliver(id, { data });
	};
	return { ha, home, subscriptions, refusedEvents, lateEvents, connect, change, emit };
}

/** `fetch`: the test's own server, instead of calls held until it releases them. */
export function serviceRig(options: { fetch?: typeof fetch; redact?: (text: string) => string } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "jeffi-applets-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const clock = { at: Date.parse("2026-12-21T07:00:00Z") };
	const http = heldFetch();
	const { faux, setup: base } = fauxModels();
	const people = [{ userId: 2, name: "Sam" }, { userId: 3, name: "Kim" }];
	const limitReached: DailyLimit[] = [];
	const open = () => {
		const settings = SettingsStore.open(dir);
		cleanups.push(() => settings.close());
		const models = new ModelManager({ dataDir: dir, settings, env: {}, base });
		const home = fakeHa();
		const timers = new Set<{ at: number; run: () => void }>();
		const timer = (run: () => void, ms: number) => {
			const set = { at: clock.at + ms, run };
			timers.add(set);
			return () => void timers.delete(set);
		};
		/** Move the clock to `to`, running every timer that comes due on the way. */
		const advance = (to: number) => {
			for (let fired = 0; ; fired++) {
				const [next] = [...timers].sort((a, b) => a.at - b.at);
				if (next === undefined || next.at > to) break;
				if (fired === 10_000) throw new Error("the timer does not stop firing");
				timers.delete(next);
				clock.at = Math.max(clock.at, next.at);
				next.run();
			}
			clock.at = to;
		};
		const service = new AppletService({ settings, redact: options.redact ?? redactText, now: () => clock.at, timer, ha: home.ha, models, people: () => people, fetch: options.fetch ?? http.fetcher });
		cleanups.push(() => service.close());
		service.onDailyLimit((applet) => limitReached.push(applet));
		return { settings, models, service, home, timers, advance };
	};
	const first = open();
	const { settings, service, models } = first;
	/** Close the database and open it again, as a new process would. */
	const restart = () => {
		service.close();
		settings.close();
		return open();
	};
	for (const [id, user, role] of [[1, "owner", "admin"], [2, "sam", "member"], [3, "kim", "member"]] as const) {
		settings.db.prepare("INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (?, ?, 'x', ?, 1, 1)").run(id, user, role);
	}
	/** Draft, approve and return the numbers. */
	const approved = (content: unknown, id?: number) => {
		const draft = service.draft(content, id);
		service.approve(draft.id, draft);
		return draft;
	};
	return { ...first, clock, open, restart, approved, faux, http, people, limitReached };
}

/** Every run in full, the newest first. */
export function fullRuns(service: AppletService, id: number): AppletRunView[] {
	const found: AppletRunView[] = [];
	for (let more = true; more; ) {
		const page = service.runs(id, ADMIN, { before: found.at(-1)?.id, limit: 100 });
		found.push(...page.runs.map((run) => service.readRun(run.id, ADMIN)!));
		more = page.more;
	}
	return found;
}

export const content = (settings: Record<string, unknown> = {}, run = "return 1", forPerson?: string): { settings: Record<string, unknown>; run: string; forPerson?: string } => {
	const written = {
		settings: { name: "Bin day", description: "When the bins go out.", change: "First version", triggers: [], ...settings },
		run,
		...(forPerson === undefined ? {} : { forPerson }),
	};
	// Every body the applet tests write is one the agent could save.
	checkDraft(written);
	return written;
};
