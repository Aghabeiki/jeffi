/** What starts an applet by itself: schedules, state and event triggers, follow-ups. The clock and Home Assistant are the test's. */
import type { AppletDetail } from "@jeffi/shared/protocol";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { nextTick } from "../src/applets/clock.ts";
import { parseContent } from "../src/applets/model.ts";
import { answer } from "./helpers.ts";
import { ADMIN, content, fullRuns, serviceRig } from "./applets-service-rig.ts";

/** A run of this body stays open until the test releases its HTTP call. */
const HOLD = 'await tools.http("GET", "http://test.example/a")';
const DOOR = "binary_sensor.door";
const TEMP = "sensor.temp";
const OFF = { followUps: [{ key: "off", name: "Off" }] };
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const at = (iso: string) => Date.parse(iso);

type Rig = ReturnType<ReturnType<typeof serviceRig>["open"]> | ReturnType<typeof serviceRig>;

/** The helpers of one service on the database. */
function helpers(rig: Rig) {
	const { service } = rig;
	const detail = (id: number) => service.read(id, ADMIN) as AppletDetail;
	const idle = async (id: number) => {
		while (detail(id).running || detail(id).waiting > 0) await new Promise((wake) => setTimeout(wake, 2));
	};
	/** The runs, the first first, once nothing runs or waits. */
	const runs = async (id: number) => {
		await idle(id);
		return fullRuns(service, id).reverse();
	};
	return { detail, idle, runs };
}

function triggersRig() {
	const rig = serviceRig();
	rig.home.connect();
	rig.service.listen();
	const started = (settings: Record<string, unknown> = {}, run = "return 1") => {
		const { id } = rig.approved(content(settings, run));
		rig.service.start(id, 1);
		return id;
	};
	const on = (trigger: Record<string, unknown>, run?: string) => started({ triggers: [trigger] }, run);
	const later = (ms: number) => rig.advance(rig.clock.at + ms);
	return { ...rig, ...helpers(rig), started, on, later };
}

describe("trigger settings", () => {
	const state = (more: Record<string, unknown>) => () => parseContent(content({ triggers: [{ kind: "state", entity: TEMP, ...more }] }));

	it("takes above and below that make a range, without from or to", () => {
		expect(state({ above: 1 })).not.toThrow();
		expect(state({ below: 1 })).not.toThrow();
		expect(state({ above: 1, below: 2 })).not.toThrow();
		expect(state({ above: 2, below: 2 })).toThrow('"above" must be lower than "below"');
		expect(state({ above: 3, below: 2 })).toThrow('"above" must be lower than "below"');
		expect(state({ above: 1, from: "0" })).toThrow('do not go with "from" or "to"');
		expect(state({ below: 1, to: "0" })).toThrow('do not go with "from" or "to"');
	});

	it("refuses a window that starts where it ends", () => {
		expect(state({ between: { start: "06:00", end: "06:00" } })).toThrow("two different times");
	});

	it("refuses a state trigger on one of the applet's own entities, and takes another applet's", () => {
		const { service } = serviceRig();
		const watch = (entity: string) => content({ name: "Bin", sensors: [{ kind: "sensor", key: "next", name: "Next" }], triggers: [{ kind: "state", entity }] });
		expect(() => service.draft(watch("sensor.applet_bin_next"))).toThrow("sensor.applet_bin_next is the applet's own entity");
		expect(() => service.draft(watch("binary_sensor.applet_bin_problem"))).toThrow("own entity");
		expect(() => service.draft(watch("sensor.applet_bin_day_next"))).not.toThrow();
	});
});

describe("schedules", () => {
	it("ticks on multiples of the interval, which a restart does not shift", async () => {
		const rig = triggersRig();
		rig.clock.at = at("2026-12-21T07:00:03.500Z");
		const id = rig.on({ kind: "schedule", every: "10s" }, "return ctx.now");
		rig.advance(at("2026-12-21T07:00:09.999Z"));
		expect(await rig.runs(id)).toHaveLength(0);
		rig.advance(at("2026-12-21T07:00:10Z"));
		expect(await rig.runs(id)).toMatchObject([{ trigger: { kind: "schedule" }, value: "2026-12-21T07:00:10.000Z" }]);

		rig.clock.at = at("2026-12-21T07:00:13Z");
		const next = rig.restart();
		next.service.listen();
		next.advance(at("2026-12-21T07:00:20Z"));
		expect((await helpers(next).runs(id)).map((r) => r.value)).toEqual(["2026-12-21T07:00:10.000Z", "2026-12-21T07:00:20.000Z"]);
	});

	it("runs once a day at a time of Home Assistant's zone, and makes up nothing missed", async () => {
		const rig = triggersRig();
		const id = rig.on({ kind: "schedule", at: "09:00" });
		rig.advance(at("2026-12-21T07:59:59Z"));
		expect(await rig.runs(id)).toHaveLength(0);
		rig.advance(at("2026-12-21T08:00:00Z"));
		expect(await rig.runs(id)).toHaveLength(1);
		rig.advance(at("2026-12-22T08:00:00Z"));
		expect(await rig.runs(id)).toHaveLength(2);

		rig.clock.at = at("2026-12-25T12:00:00Z");
		const next = rig.restart();
		next.service.listen();
		next.advance(at("2026-12-26T07:59:59Z"));
		expect(await helpers(next).runs(id)).toHaveLength(2);
		next.advance(at("2026-12-26T08:00:00Z"));
		expect(await helpers(next).runs(id)).toHaveLength(3);
	});

	it("fires at the next moment that exists on the day daylight saving skips the time", () => {
		const skipped = nextTick({ at: "02:30" }, at("2027-03-27T12:00:00Z"), "Europe/Amsterdam");
		// 02:00 becomes 03:00 at 01:00 UTC.
		expect(new Date(skipped).toISOString()).toBe("2027-03-28T01:00:00.000Z");
		expect(new Date(nextTick({ at: "02:30" }, skipped, "Europe/Amsterdam")).toISOString()).toBe("2027-03-29T00:30:00.000Z");
	});

	it("fires once on the day the time comes twice", async () => {
		const rig = triggersRig();
		rig.clock.at = at("2027-10-30T12:00:00Z");
		const id = rig.on({ kind: "schedule", at: "02:30" }, "return ctx.now");
		rig.advance(at("2027-10-31T12:00:00Z"));
		expect((await rig.runs(id)).map((r) => r.value)).toEqual(["2027-10-31T00:30:00.000Z"]);
		rig.advance(at("2027-11-01T12:00:00Z"));
		expect((await rig.runs(id)).map((r) => r.value)).toEqual(["2027-10-31T00:30:00.000Z", "2027-11-01T01:30:00.000Z"]);
	});

	it("lets one tick of each schedule wait, and counts none as dropped", async () => {
		const rig = triggersRig();
		const id = rig.started({ triggers: [{ kind: "schedule", every: "10s" }, { kind: "schedule", every: "15s" }] }, HOLD);
		rig.later(2 * MINUTE);
		await rig.http.calls(1);
		expect(rig.detail(id)).toMatchObject({ running: true, waiting: 2, dropped: 0 });
		rig.service.stop(id);
		rig.http.release();
		await rig.idle(id);
	});

	it("moves the next tick when Home Assistant's time zone changes", async () => {
		const rig = triggersRig();
		const id = rig.on({ kind: "schedule", at: "09:00" }, "return ctx.now");
		rig.home.home.time_zone = "America/New_York";
		rig.home.connect();
		rig.later(8 * HOUR);
		expect((await rig.runs(id)).map((r) => r.value)).toEqual(["2026-12-21T14:00:00.000Z"]);
	});

	it("waits for Home Assistant's time zone, and says so", async () => {
		const rig = triggersRig();
		delete rig.home.home.time_zone;
		const id = rig.on({ kind: "schedule", every: "10s" });
		const reason = "Home Assistant's time zone is not known yet";
		expect(rig.detail(id).notConnected).toEqual([{ trigger: { kind: "schedule", every: "10s" }, reason }]);
		expect(rig.service.list(ADMIN)).toMatchObject([{ notConnected: [{ reason }] }]);
		rig.later(HOUR);
		expect(await rig.runs(id)).toHaveLength(0);
		rig.home.home.time_zone = "Europe/Amsterdam";
		rig.home.connect();
		expect(rig.detail(id).notConnected).toEqual([]);
		rig.later(10 * SECOND);
		expect(await rig.runs(id)).toHaveLength(1);
	});
});

describe("state triggers", () => {
	/** How many runs the changes start, each let finish before the next. */
	async function count(trigger: Record<string, unknown>, ...changes: [string | undefined, string | undefined][]) {
		const rig = triggersRig();
		const id = rig.on({ kind: "state", entity: DOOR, ...trigger });
		const fired: number[] = [];
		for (const [index, [from, to]] of changes.entries()) {
			const before = (await rig.runs(id)).length;
			rig.home.change(DOOR, from, to);
			if ((await rig.runs(id)).length > before) fired.push(index);
		}
		return fired;
	}

	it("fires when the state changes, not its attributes, and gives the change", async () => {
		const rig = triggersRig();
		const id = rig.on({ kind: "state", entity: DOOR }, "return ctx.trigger");
		rig.home.change(DOOR, "off", "off");
		rig.home.change(DOOR, "off", "on");
		rig.home.change("binary_sensor.window", "off", "on");
		expect((await rig.runs(id)).map((r) => r.value)).toEqual([{ kind: "state", data: { entity: DOOR, from: "off", to: "on" } }]);
	});

	it("leaves out changes to or from no value, and entities that appear or vanish", async () => {
		expect(await count({}, ["on", "unavailable"], ["unavailable", "off"], ["off", "unknown"], ["unknown", "on"], [undefined, "on"], ["on", undefined], ["on", "off"])).toEqual([6]);
	});

	it("matches from and to as text", async () => {
		expect(await count({ from: "off", to: "on" }, ["on", "off"], ["idle", "on"], ["off", "idle"], ["off", "on"])).toEqual([3]);
	});

	it("takes a change to or from unavailable only where the trigger names it", async () => {
		expect(await count({ to: "unavailable" }, ["on", "unavailable"], ["unavailable", "on"], ["unknown", "unavailable"])).toEqual([0]);
		expect(await count({ from: "unavailable" }, ["unavailable", "unknown"], ["unavailable", "on"])).toEqual([1]);
	});

	// A trigger per test: each run that starts is what costs time.
	it.each<[Record<string, number>, [string, string][], number[]]>([
		[{ above: 20 }, [["19", "20"], ["20", "21"], ["21", "25"], ["25", "19"], ["19", "22"]], [1, 4]],
		[{ above: 10, below: 20 }, [["25", "20"], ["20", "15"], ["15", "12"], ["12", "10"], ["10", "25"], ["25", "11"]], [1, 5]],
		[{ below: 5 }, [["9", "5"], ["5", "4.5"]], [1]],
	])("fires when a number crosses into the range %j, whose limits are outside it", async (range, changes, fired) => {
		expect(await count(range, ...changes)).toEqual(fired);
	});

	it("starts one run for 1,000 changes inside the range", async () => {
		const rig = triggersRig();
		const id = rig.on({ kind: "state", entity: TEMP, above: 20 });
		rig.home.change(TEMP, "19", "21");
		for (let i = 0; i < 1000; i++) rig.home.change(TEMP, String(21 + (i % 2)), String(22 - (i % 2)));
		expect(await rig.runs(id)).toHaveLength(1);
	});

	it("does not fire for a value that is in the range when listening begins", async () => {
		expect(await count({ above: 20 }, ["25", "26"])).toEqual([]);
		// No number yet: there is nothing it could have crossed from.
		expect(await count({ above: 20 }, ["unavailable", "26"], ["26", "27"])).toEqual([]);
	});

	it("compares with the last number when a state between is none", async () => {
		expect(await count({ above: 20 }, ["25", "unavailable"], ["unavailable", "26"])).toEqual([]);
		expect(await count({ above: 20 }, ["15", "unavailable"], ["unavailable", ""], ["", "abc"], ["abc", "26"])).toEqual([3]);
		// An empty state is no number, not zero.
		expect(await count({ below: 5 }, ["10", ""])).toEqual([]);
	});

	it("compares with the state before the change, also after changes it did not see", async () => {
		// Seen 25; while disconnected it fell to 15; then it rises again.
		expect(await count({ above: 20 }, ["19", "25"], ["15", "22"])).toEqual([0, 1]);
		// Seen 15; while disconnected it rose to 25, which is missed.
		expect(await count({ above: 20 }, ["19", "15"], ["25", "26"])).toEqual([]);
	});

	it("counts a window from its start to before its end, over midnight, in Home Assistant's zone", async () => {
		const rig = triggersRig();
		const id = rig.on({ kind: "state", entity: DOOR, between: { start: "22:00", end: "06:00" } }, "return ctx.now");
		// Amsterdam is an hour ahead of UTC.
		for (const time of ["2026-12-21T20:59:00Z", "2026-12-21T21:00:00Z", "2026-12-22T04:59:00Z", "2026-12-22T05:00:00Z"]) {
			rig.clock.at = at(time);
			rig.home.change(DOOR, "off", "on");
			await rig.idle(id);
		}
		expect((await rig.runs(id)).map((r) => r.value)).toEqual(["2026-12-21T21:00:00.000Z", "2026-12-22T04:59:00.000Z"]);
	});

	it("does not fire a crossing from outside the window when the window opens", async () => {
		const rig = triggersRig();
		const id = rig.on({ kind: "state", entity: TEMP, above: 20, between: { start: "09:00", end: "17:00" } });
		rig.home.change(TEMP, "19", "25");
		rig.clock.at = at("2026-12-21T09:00:00Z");
		rig.home.change(TEMP, "25", "26");
		expect(await rig.runs(id)).toHaveLength(0);
	});
});

describe("event triggers", () => {
	it("needs every key of the trigger's data, and gives the event's data", async () => {
		const rig = triggersRig();
		const id = rig.on({ kind: "event", event: "zha_event", data: { device: "remote", presses: 2 } }, "return ctx.trigger");
		rig.home.emit("zha_event", { device: "remote" });
		rig.home.emit("zha_event", { device: "remote", presses: "2" });
		rig.home.emit("zha_event", { device: "remote", presses: 2, button: "on" });
		expect((await rig.runs(id)).map((r) => r.value)).toEqual([{ kind: "event", data: { device: "remote", presses: 2, button: "on" } }]);
	});

	it("goes on for one applet when the other on the same event stops", async () => {
		const rig = triggersRig();
		const trigger = { kind: "event", event: "zha_event" };
		const a = rig.started({ name: "a", triggers: [trigger] });
		const b = rig.started({ name: "b", triggers: [trigger] });
		expect(rig.home.subscriptions.size).toBe(1);
		rig.home.emit("zha_event");
		rig.service.stop(a);
		rig.home.emit("zha_event");
		expect(await rig.runs(a)).toHaveLength(1);
		expect(await rig.runs(b)).toHaveLength(2);
		rig.service.stop(b);
		expect(rig.home.subscriptions.size).toBe(0);
	});

	it("says which event Home Assistant refused", async () => {
		const rig = triggersRig();
		rig.home.refusedEvents.add("secret_event");
		const trigger = { kind: "event", event: "secret_event" };
		const id = rig.started({ triggers: [{ kind: "event", event: "zha_event" }, trigger] });
		await vi.waitUntil(() => rig.detail(id).notConnected.length > 0, { interval: 2 });
		expect(rig.detail(id).notConnected).toEqual([{ trigger, reason: "Home Assistant refused the event: Unauthorized" }]);
		rig.service.stop(id);
		expect(rig.detail(id).notConnected).toEqual([]);
	});
});

describe("finished runs", () => {
	const finished = (data?: Record<string, unknown>) => ({ kind: "event", event: "jeffi_applet_finished", ...(data === undefined ? {} : { data }) });
	const button = { kind: "button", key: "go", name: "Go" };

	it("starts the applets that listen, with the run's data, from Jeffi and never from Home Assistant", async () => {
		const rig = triggersRig();
		const after = rig.started({ name: "after", triggers: [finished({ applet: "first", ok: true })] });
		const other = rig.started({ name: "other", triggers: [finished({ applet: "nope" })] });
		const first = rig.started({ name: "first", triggers: [button] }, "return 7");
		expect(rig.home.subscriptions.size).toBe(0);
		rig.home.emit("jeffi_applet_finished", { applet: "first", ok: true });
		expect(await rig.runs(after)).toHaveLength(0);
		rig.service.trigger(first, "button");
		expect((await rig.runs(first)).map((r) => r.ok)).toEqual([true]);
		expect((await rig.runs(after)).map((r) => r.trigger)).toEqual([{ kind: "event", data: { applet: "first", run_id: 1, ok: true, result: 7 } }]);
		expect(await rig.runs(other)).toHaveLength(0);
		expect(rig.detail(after).notConnected).toEqual([]);
	});

	it("never starts the applet that ran, and nothing while it is stopped or for a test run", async () => {
		const rig = triggersRig();
		const self = rig.started({ name: "self", triggers: [button, finished()] });
		const stopped = rig.started({ name: "stopped", triggers: [finished()] });
		rig.service.stop(stopped);
		rig.service.trigger(self, "button");
		expect(await rig.runs(self)).toHaveLength(1);
		expect(await rig.runs(stopped)).toHaveLength(0);
		rig.service.start(stopped, 1);
		rig.service.testRun(self, 1);
		await rig.runs(self);
		expect(await rig.runs(stopped)).toHaveLength(0);
	});
});

describe("listening", () => {
	const door = { kind: "state", entity: DOOR };
	const window = { kind: "state", entity: "binary_sensor.window" };
	const change = (rig: ReturnType<typeof triggersRig>, entity = DOOR) => rig.home.change(entity, "off", "on");

	it("follows the active version, and ends with Stop and delete", async () => {
		const rig = triggersRig();
		const id = rig.on(door, "return ctx.applet.version");
		rig.approved(content({ change: "Two", triggers: [window] }, "return ctx.applet.version"), id);
		change(rig, window.entity);
		expect(await rig.runs(id)).toHaveLength(0);
		rig.service.start(id, 2);
		change(rig);
		expect(await rig.runs(id)).toHaveLength(0);
		change(rig, window.entity);
		expect((await rig.runs(id)).map((r) => r.value)).toEqual([2]);
		rig.service.stop(id);
		change(rig, window.entity);
		expect(await rig.runs(id)).toHaveLength(1);
		rig.approved(content({ change: "Three", triggers: [{ kind: "event", event: "zha_event" }, { kind: "schedule", every: "10s" }] }), id);
		rig.service.start(id, 3);
		expect([rig.timers.size, rig.home.subscriptions.size]).toEqual([1, 1]);
		rig.service.delete(id, "Owner");
		expect([rig.timers.size, rig.home.subscriptions.size]).toEqual([0, 0]);
	});

	it("begins with listen, for what is on already, and ends with close", async () => {
		const rig = serviceRig();
		const { id } = rig.approved(content({ triggers: [door, { kind: "event", event: "zha_event" }, { kind: "schedule", every: "10s" }] }));
		rig.service.start(id, 1);
		const { runs } = helpers(rig);
		rig.home.change(DOOR, "off", "on");
		rig.advance(rig.clock.at + MINUTE);
		expect(await runs(id)).toHaveLength(0);
		expect([rig.timers.size, rig.home.subscriptions.size]).toEqual([0, 0]);

		rig.home.connect();
		rig.service.listen();
		rig.home.change(DOOR, "off", "on");
		expect(await runs(id)).toHaveLength(1);
		expect([rig.timers.size, rig.home.subscriptions.size]).toEqual([1, 1]);
		rig.service.close();
		rig.home.change(DOOR, "off", "on");
		rig.home.connect();
		expect(await runs(id)).toHaveLength(1);
		expect([rig.timers.size, rig.home.subscriptions.size]).toEqual([0, 0]);
	});

	it("ends when the daily limit stops the applet", async () => {
		const rig = triggersRig();
		rig.faux.setResponses([answer("hi")]);
		const id = rig.started({ triggers: [door, { kind: "event", event: "zha_event" }] }, 'return ai.text("x".repeat(400))');
		rig.service.setDailyAiTokens(id, 50);
		change(rig);
		await rig.idle(id);
		expect(rig.detail(id).on).toBe(false);
		expect(rig.home.subscriptions.size).toBe(0);
		change(rig);
		expect(await rig.runs(id)).toHaveLength(1);
	});

	it("starts nothing while a version switch waits", async () => {
		const rig = triggersRig();
		const triggers = [door, { kind: "event", event: "zha_event" }, { kind: "schedule", every: "10s" }];
		const id = rig.started({ triggers }, HOLD);
		rig.approved(content({ change: "Two", triggers }, HOLD), id);
		change(rig);
		await rig.http.calls(1);
		const switched = rig.service.stopThenStart(id, 2);
		change(rig);
		rig.home.emit("zha_event");
		rig.later(MINUTE);
		expect(rig.detail(id)).toMatchObject({ waiting: 0 });
		rig.http.release();
		await switched;
		expect(await rig.runs(id)).toHaveLength(1);
	});
});

describe("follow-ups", () => {
	/** An event makes it schedule a follow-up in 3 minutes. */
	const BODY = 'if (ctx.trigger.kind === "event") await later("3m", { key: "off", data: { n: 1 } }); return [ctx.applet.version, ctx.trigger]';
	const SETTINGS = { ...OFF, triggers: [{ kind: "event", event: "go" }] };

	/** A started applet whose follow-up is due in 3 minutes. */
	function pending(run = BODY) {
		const rig = triggersRig();
		const id = rig.started(SETTINGS, run);
		rig.service.state(id, 1).later.schedule("3m", { key: "off" });
		return { ...rig, id };
	}

	it("runs when due, once, with its key and data", async () => {
		const rig = triggersRig();
		const id = rig.started(SETTINGS, BODY);
		rig.home.emit("go");
		await rig.idle(id);
		rig.later(3 * MINUTE - 1);
		expect(await rig.runs(id)).toHaveLength(1);
		rig.later(1);
		expect((await rig.runs(id)).at(-1)).toMatchObject({
			test: false,
			value: [1, { kind: "follow_up", data: { followUp: "off", data: { n: 1 } } }],
			trigger: { kind: "follow_up", data: { followUp: "off", data: { n: 1 } } },
		});
		expect(rig.detail(id).followUps).toEqual([]);
		rig.later(HOUR);
		expect(await rig.runs(id)).toHaveLength(2);
	});

	it("runs the version that is active then", async () => {
		const rig = pending();
		rig.approved(content({ ...SETTINGS, change: "Two" }, BODY), rig.id);
		rig.service.start(rig.id, 2);
		rig.later(3 * MINUTE);
		expect((await rig.runs(rig.id))[0]).toMatchObject({ version: 2 });
	});

	it("waits behind 10 others without counting toward them, and stays in its table until it runs", async () => {
		const rig = pending(HOLD);
		for (let i = 0; i < 11; i++) rig.service.trigger(rig.id, "event");
		rig.later(3 * MINUTE);
		rig.later(HOUR);
		expect(rig.detail(rig.id)).toMatchObject({ waiting: 11, dropped: 0 });
		expect(rig.detail(rig.id).followUps).toMatchObject([{ key: "off" }]);
		expect(rig.service.trigger(rig.id, "event")).toBe("dropped");
		await rig.http.calls(1);
		// Only the order of the rest is looked at: without a sandbox each, 12 runs stay well inside the time limit.
		const sandbox = vi.spyOn(CodemodeSandbox.prototype, "execute").mockResolvedValue({ ok: true, value: { value: null } } as never);
		onTestFinished(() => sandbox.mockRestore());
		rig.http.release();
		const all = await rig.runs(rig.id);
		expect(all).toHaveLength(12);
		expect(all.map((r) => r.trigger.kind).indexOf("follow_up")).toBe(11);
		expect(rig.detail(rig.id).followUps).toEqual([]);
	});

	it("leaves room for 10 others when it waits first", async () => {
		const rig = pending(HOLD);
		rig.service.trigger(rig.id, "event");
		rig.later(3 * MINUTE);
		const answers = Array.from({ length: 11 }, () => rig.service.trigger(rig.id, "event"));
		expect(answers).toEqual([...Array<string>(10).fill("waiting"), "dropped"]);
		rig.service.stop(rig.id);
		rig.http.release(...(await rig.http.calls(1)));
		await rig.idle(rig.id);
	});

	it("is not lost when its run cannot be recorded: it stays, and is tried again in a minute", async () => {
		const rig = pending();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		rig.settings.db.exec("CREATE TEMP TRIGGER full BEFORE INSERT ON applet_runs BEGIN SELECT RAISE(ABORT, 'disk full'); END");
		rig.later(3 * MINUTE);
		await rig.idle(rig.id);
		expect(rig.detail(rig.id).followUps).toMatchObject([{ key: "off" }]);
		expect(warn).toHaveBeenCalledTimes(1);
		rig.settings.db.exec("DROP TRIGGER full");
		rig.later(MINUTE - 1);
		expect(await rig.runs(rig.id)).toHaveLength(0);
		rig.later(1);
		expect(await rig.runs(rig.id)).toHaveLength(1);
		warn.mockRestore();
	});

	it("fires once after a crash that came before its run was recorded", async () => {
		const rig = pending("return 1");
		rig.settings.db.exec("CREATE TEMP TRIGGER full BEFORE INSERT ON applet_runs BEGIN SELECT RAISE(ABORT, 'crash'); END");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		rig.later(3 * MINUTE);
		await rig.idle(rig.id);
		warn.mockRestore();
		const next = rig.restart();
		next.home.connect();
		next.service.listen();
		next.advance(rig.clock.at);
		expect(await helpers(next).runs(rig.id)).toHaveLength(1);
		next.advance(rig.clock.at + HOUR);
		expect(await helpers(next).runs(rig.id)).toHaveLength(1);
	});

	it("does nothing when later replaced or cancelled it while it waited", async () => {
		const rig = pending(HOLD);
		const warn = vi.spyOn(console, "warn");
		rig.service.trigger(rig.id, "event");
		rig.later(3 * MINUTE);
		expect(rig.detail(rig.id).waiting).toBe(1);
		rig.service.state(rig.id, 1).later.schedule("1h", { key: "off" });
		rig.http.release(...(await rig.http.calls(1)));
		expect(await rig.runs(rig.id)).toHaveLength(1);
		expect(rig.detail(rig.id).followUps).toMatchObject([{ key: "off" }]);

		rig.service.trigger(rig.id, "event");
		rig.later(HOUR);
		rig.service.state(rig.id, 1).later.cancel("off");
		rig.http.release(...(await rig.http.calls(1)));
		expect(await rig.runs(rig.id)).toHaveLength(2);
		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it("waits after a restart until Home Assistant connects", async () => {
		const rig = pending();
		rig.clock.at += HOUR;
		const next = rig.restart();
		next.service.listen();
		next.advance(rig.clock.at + 30 * SECOND);
		expect(await helpers(next).runs(rig.id)).toHaveLength(0);
		next.home.connect();
		next.advance(rig.clock.at);
		expect(await helpers(next).runs(rig.id)).toHaveLength(1);
	});

	it("waits no longer than 5 minutes for Home Assistant", async () => {
		const rig = pending();
		rig.clock.at += HOUR;
		const next = rig.restart();
		next.service.listen();
		next.advance(rig.clock.at + 5 * MINUTE - 1);
		expect(await helpers(next).runs(rig.id)).toHaveLength(0);
		next.advance(rig.clock.at + 1);
		expect(await helpers(next).runs(rig.id)).toHaveLength(1);
	});

	it("stays in its table while a version switch waits, and runs the new version after", async () => {
		const rig = pending(HOLD);
		rig.approved(content({ ...SETTINGS, change: "Two" }, "return 2"), rig.id);
		rig.service.trigger(rig.id, "event");
		await rig.http.calls(1);
		const switched = rig.service.stopThenStart(rig.id, 2);
		rig.later(3 * MINUTE);
		expect(rig.detail(rig.id)).toMatchObject({ waiting: 0, followUps: [{ key: "off" }] });
		rig.http.release();
		await switched;
		rig.later(0);
		expect((await rig.runs(rig.id)).at(-1)).toMatchObject({ version: 2, trigger: { kind: "follow_up" }, value: 2 });
	});

	it("still runs once, without AI, when the daily limit has turned the applet off", async () => {
		const rig = triggersRig();
		rig.faux.setResponses([answer("hi"), answer("hi")]);
		const body = `
if (ctx.trigger.kind === "follow_up") {
	try { await later("1m", { key: "off" }) } catch (error) { log(error.message) }
	return ai.text("again")
}
await later("1h", { key: "off" });
return ai.text("x".repeat(400))`;
		const id = rig.started(SETTINGS, body);
		rig.service.setDailyAiTokens(id, 50);
		rig.home.emit("go");
		await rig.idle(id);
		expect(rig.detail(id)).toMatchObject({ on: false, followUps: [{ key: "off" }] });
		// There are tokens again, but the applet is still off.
		rig.service.setDailyAiTokens(id, 100_000);
		rig.later(HOUR);
		expect((await rig.runs(id)).at(-1)).toMatchObject({ ok: false, error: "AI limit reached: 0 tokens", aiCalls: 0, log: ["the applet is stopped"] });
		rig.later(HOUR);
		expect(await rig.runs(id)).toHaveLength(2);
	});

	it("is not lost when the daily limit clears the queue it waits in", async () => {
		const rig = pending(`if (ctx.trigger.kind === "follow_up") return "off"; ${HOLD}; return ai.text("x".repeat(400))`);
		rig.faux.setResponses([answer("hi")]);
		rig.service.setDailyAiTokens(rig.id, 50);
		rig.service.trigger(rig.id, "event");
		await rig.http.calls(1);
		rig.later(3 * MINUTE);
		expect(rig.detail(rig.id).waiting).toBe(1);
		rig.http.release();
		await rig.idle(rig.id);
		expect(rig.detail(rig.id).on).toBe(false);
		rig.later(0);
		expect((await rig.runs(rig.id)).at(-1)).toMatchObject({ ok: true, value: "off" });
	});

	it("is cancelled by Stop, also while it waits", async () => {
		const rig = pending(HOLD);
		rig.service.trigger(rig.id, "event");
		rig.later(3 * MINUTE);
		rig.service.stop(rig.id);
		rig.http.release(...(await rig.http.calls(1)));
		rig.later(HOUR);
		expect(await rig.runs(rig.id)).toHaveLength(1);
		expect(rig.detail(rig.id).followUps).toEqual([]);
	});

	it("sets no timer longer than a minute", () => {
		const rig = pending();
		rig.service.state(rig.id, 1).later.schedule("30d", { key: "off" });
		expect([...rig.timers].map((t) => t.at - rig.clock.at)).toEqual([MINUTE]);
	});

	it("fires within a minute after waking what came due while the machine slept", async () => {
		const rig = triggersRig();
		// 11:00 UTC, which passes while it sleeps from 08:00 to 17:00.
		const id = rig.on({ kind: "schedule", at: "12:00" });
		rig.later(HOUR);
		rig.clock.at += 9 * HOUR;
		// The pending timers did not count the sleep.
		for (const timer of rig.timers) timer.at += 9 * HOUR;
		expect(await rig.runs(id)).toHaveLength(0);
		rig.later(MINUTE);
		expect(await rig.runs(id)).toHaveLength(1);
	});

	it.each(["999999999d", "99999999d"])("refuses a delay of %s, and another applet's schedule keeps ticking", async (delay) => {
		const rig = triggersRig();
		const id = rig.started({ ...OFF, name: "a" }, `await later("${delay}", { key: "off" })`);
		const other = rig.started({ name: "b", triggers: [{ kind: "schedule", every: "10s" }] });
		rig.service.testRun(id, 1);
		expect((await rig.runs(id))[0]).toMatchObject({ ok: false, error: `"${delay}" is not a duration such as 30s, 5m, 1h or 1d` });
		rig.later(10 * SECOND);
		expect(await rig.runs(other)).toHaveLength(1);
		expect(rig.detail(id).followUps).toEqual([]);
	});
});

describe("follow-ups of a test run", () => {
	const BODY = `
if (ctx.trigger.kind === "manual") await later("1m", { key: "off" });
if (ctx.trigger.kind === "follow_up") await later("1m", { key: "off" });
return [ctx.applet.version, ctx.test]`;

	function tested() {
		const rig = triggersRig();
		const { id } = rig.approved(content(OFF, BODY));
		return { ...rig, id };
	}

	it("runs once as a test of the tested version while the applet is off, and cannot leave another", async () => {
		const rig = tested();
		rig.service.testRun(rig.id, 1);
		await rig.idle(rig.id);
		expect(rig.detail(rig.id).followUps).toEqual([{ key: "off", name: "Off", dueAt: rig.clock.at + MINUTE, testVersion: 1 }]);
		rig.later(MINUTE);
		expect((await rig.runs(rig.id)).at(-1)).toMatchObject({ test: true, version: 1, trigger: { kind: "follow_up" }, ok: false, error: "the applet is stopped" });
		expect(rig.detail(rig.id).followUps).toEqual([]);
	});

	it("can leave another while the applet is on, which is a test's too", async () => {
		const rig = tested();
		rig.service.start(rig.id, 1);
		rig.service.testRun(rig.id, 1);
		await rig.idle(rig.id);
		rig.later(MINUTE);
		expect((await rig.runs(rig.id)).at(-1)).toMatchObject({ test: true, ok: true, value: [1, true] });
		rig.later(MINUTE);
		expect(await rig.runs(rig.id)).toHaveLength(3);
		rig.service.stop(rig.id);
		expect(rig.detail(rig.id).followUps).toEqual([]);
	});

	it("keeps its version from being pruned while the test runs, before there is a follow-up", async () => {
		const rig = triggersRig();
		const body = `if (ctx.trigger.kind === "manual") { ${HOLD}; await later("1m", { key: "off" }) } return ctx.applet.version`;
		const { id } = rig.approved(content(OFF, body));
		for (const change of ["Two", "Three"]) rig.approved(content({ ...OFF, change }, body), id);
		rig.service.testRun(id, 1);
		await rig.http.calls(1);
		rig.approved(content({ ...OFF, change: "Four" }, body), id);
		rig.http.release();
		await rig.idle(id);
		rig.later(MINUTE);
		expect((await rig.runs(id)).at(-1)).toMatchObject({ trigger: { kind: "follow_up" }, version: 1, test: true });
	});

	it("keeps its version from being pruned, and survives a Start of a version without the key", async () => {
		const rig = tested();
		rig.service.testRun(rig.id, 1);
		await rig.idle(rig.id);
		for (const change of ["Two", "Three", "Four", "Five"]) rig.approved(content({ change }, "return 5"), rig.id);
		rig.service.start(rig.id, 5);
		expect(rig.detail(rig.id).followUps).toMatchObject([{ key: "off", name: "Off" }]);
		rig.later(MINUTE);
		expect((await rig.runs(rig.id)).at(-1)).toMatchObject({ version: 1, test: true });
	});
});

describe("follow-ups of test runs and of real runs with one key", () => {
	/** Sets or cancels "off", as the event or the test says, and returns what `cancel` answered. */
	const BODY = `
const does = ctx.trigger.kind === "manual" ? await store.get("test") : ctx.trigger.data?.does;
if (does === "set") await later(ctx.trigger.kind === "manual" ? "2m" : "1m", { key: "off" });
if (does === "cancel") return later.cancel("off");
return ctx.trigger.kind`;

	/** A started applet with a second approved version, to test either. */
	function two() {
		const rig = triggersRig();
		const id = rig.started(OFF, BODY);
		rig.approved(content({ ...OFF, change: "Two" }, BODY), id);
		const real = async (does: string) => {
			rig.service.trigger(id, "event", { does });
			return (await rig.runs(id)).at(-1)!.value;
		};
		const test = async (does: string, version = 1) => {
			rig.service.state(id, version).store.set("test", does);
			rig.service.testRun(id, version);
			return (await rig.runs(id)).at(-1)!.value;
		};
		const fired = async () => (await rig.runs(id)).filter((r) => r.trigger.kind === "follow_up").map((r) => [r.test, r.version]);
		const due = () => rig.detail(id).followUps.map((f) => (f.dueAt - rig.clock.at) / MINUTE);
		/** `later` of a real run, or of a test of `version`, without a sandbox. */
		const set = (testRun: boolean, version = 1) => rig.service.state(id, version, { test: testRun, kind: "manual" }).later.schedule(testRun ? "2m" : "1m", { key: "off" });
		return { ...rig, id, real, test, set, fired, due };
	}

	it("are told apart in the admin's detail: the test's names the version it tested", async () => {
		const rig = two();
		await rig.real("set");
		await rig.test("set", 2);
		expect(rig.detail(rig.id).followUps.map((f) => f.testVersion)).toEqual([undefined, 2]);
		expect(rig.detail(rig.id).followUps[0]).not.toHaveProperty("testVersion");
	});

	it.each([
		["real", "test"],
		["test", "real"],
	] as const)("keeps both when the %s one is set first, replaces only its own kind, and fires both", async (first, second) => {
		const rig = two();
		rig.set(first === "test");
		rig.set(second === "test");
		expect(rig.due()).toEqual([1, 2]);
		rig.later(MINUTE / 2);
		rig.set(second === "test");
		rig.set(first === "test");
		expect(rig.due()).toEqual([1, 2]);
		rig.later(2 * MINUTE);
		expect(await rig.fired()).toEqual([
			[false, 1],
			[true, 1],
		]);
	});

	it("is cancelled by a test only if a test set it", async () => {
		const rig = two();
		rig.set(false);
		expect(await rig.test("cancel")).toBe(false);
		rig.set(true);
		expect(await rig.test("cancel")).toBe(true);
		expect(rig.due()).toEqual([1]);
	});

	it("is cancelled by a real run only if a real run set it", async () => {
		const rig = two();
		rig.set(true);
		expect(await rig.real("cancel")).toBe(false);
		rig.set(false);
		expect(await rig.real("cancel")).toBe(true);
		expect(rig.due()).toEqual([2]);
	});

	it("keeps the tests of two versions apart", async () => {
		const rig = two();
		rig.set(true, 1);
		rig.set(true, 2);
		expect(await rig.test("cancel", 1)).toBe(true);
		rig.set(true, 1);
		rig.later(2 * MINUTE);
		expect(await rig.fired()).toEqual([
			[true, 1],
			[true, 2],
		]);
	});

	it.each(["a test", "a real run"])("fires both when they are due at one time and %s was set first", async (first) => {
		const rig = two();
		const set = (testRun: boolean) => rig.service.state(rig.id, 1, { test: testRun, kind: "manual" }).later.schedule("1m", { key: "off" });
		set(first === "a test");
		set(first !== "a test");
		// The applet is busy, so both wait in the queue at once.
		rig.approved(content({ ...OFF, change: "Three" }, HOLD), rig.id);
		rig.service.testRun(rig.id, 3);
		await rig.http.calls(1);
		rig.later(MINUTE);
		expect(rig.detail(rig.id).waiting).toBe(2);
		rig.http.release();
		expect((await rig.fired()).sort()).toEqual([
			[false, 1],
			[true, 1],
		]);
		expect(rig.detail(rig.id).followUps).toEqual([]);
	});

	it.each([
		["real", 0],
		["test", 1],
	])("does not let a %s one whose run cannot be recorded hold back or lose the other, and tries it once a minute", async (_, failing) => {
		const rig = two();
		await rig.real("set");
		rig.service.state(rig.id, 1, { test: true, kind: "manual" }).later.schedule("1m", { key: "off" });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		rig.settings.db.exec("CREATE TEMP TRIGGER full BEFORE INSERT ON applet_runs WHEN NEW.test = " + failing + " BEGIN SELECT RAISE(ABORT, 'disk full'); END");
		rig.later(MINUTE);
		expect(await rig.fired()).toEqual([[failing === 0, 1]]);
		rig.later(SECOND);
		await rig.idle(rig.id);
		expect(warn).toHaveBeenCalledTimes(1);
		rig.settings.db.exec("DROP TRIGGER full");
		rig.later(MINUTE);
		expect(await rig.fired()).toEqual([
			[failing === 0, 1],
			[failing === 1, 1],
		]);
		warn.mockRestore();
	});

	it("are both cancelled by Stop", async () => {
		const rig = two();
		await rig.real("set");
		await rig.test("set");
		rig.service.stop(rig.id);
		expect(rig.detail(rig.id).followUps).toEqual([]);
	});
});
