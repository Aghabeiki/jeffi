/** Running applets: the queue, switching, `forPerson`, the applet's model and the daily AI limit. */
import type { AppletDetail, AppletRunView } from "@jeffi/shared/protocol";
import { describe, expect, it, vi } from "vitest";
import { AppletQueue } from "../src/applets/runs.ts";
import { answer } from "./helpers.ts";
import { ADMIN, content, KIM, SAM, serviceRig, fullRuns } from "./applets-service-rig.ts";

/** A run of this body stays open until the test releases its HTTP call, named after the applet. */
const HOLD = 'await tools.http("GET", "http://test.example/" + ctx.applet.name); return ctx.applet.version';
const AI = 'return ai.text("x".repeat(400))';
const STATION = { personalFields: [{ type: "text", key: "station", name: "Station" }] };

function runsRig() {
	const rig = serviceRig();
	const { service, approved } = rig;
	const detail = (id: number) => service.read(id, ADMIN) as AppletDetail;
	/** An applet with v1 approved and started. */
	const started = (settings: Record<string, unknown> = {}, run = HOLD, forPerson?: string) => {
		const { id } = approved(content(settings, run, forPerson));
		service.start(id, 1);
		return id;
	};
	const idle = async (id: number) => {
		while (detail(id).running || detail(id).waiting > 0) await new Promise((wake) => setTimeout(wake, 2));
	};
	const lastRun = async (id: number): Promise<AppletRunView> => {
		await idle(id);
		return fullRuns(service, id)[0]!;
	};
	return { ...rig, detail, started, idle, lastRun };
}

describe("queue", () => {
	it("runs one at a time per applet, lets 10 wait and counts what is dropped", async () => {
		const { service, started, detail, http, clock, idle } = runsRig();
		const id = started({ name: "a" });
		expect(service.trigger(id, "schedule")).toBe("started");
		await http.calls(1);
		const answers = Array.from({ length: 11 }, () => service.trigger(id, "event", { at: clock.at }));
		expect(answers).toEqual([...Array<string>(10).fill("waiting"), "dropped"]);
		expect(detail(id)).toMatchObject({ running: true, waiting: 10, dropped: 1 });
		expect(service.list(ADMIN)).toMatchObject([{ running: true, waiting: 10, dropped: 1 }]);
		expect(fullRuns(service, id)).toHaveLength(1);

		http.release();
		await vi.waitUntil(() => fullRuns(service, id).length === 2, { interval: 2 });
		expect(detail(id)).toMatchObject({ running: true, waiting: 9, dropped: 1 });
		await http.calls(1);
		service.stop(id);
		http.release();
		await idle(id);
	});

	it("runs at most 4 applets at once, and starts the others in order of arrival", async () => {
		const begun: number[] = [];
		const ends = new Map<number, () => void>();
		const queue = new AppletQueue(
			({ appletId }) => {
				begun.push(appletId);
				return new Promise<void>((resolve) => ends.set(appletId, resolve));
			},
			(text) => text,
			() => {},
		);
		const add = (appletId: number) => queue.add({ appletId, trigger: { kind: "schedule" } });
		/** End the applet's run, and let the queue start what comes next. */
		const end = async (id: number) => {
			ends.get(id)!();
			await new Promise((wake) => setImmediate(wake));
		};
		expect([1, 2, 3, 4].map(add)).toEqual(Array<string>(4).fill("started"));
		expect([5, 1, 6].map(add)).toEqual(Array<string>(3).fill("waiting"));
		expect(begun).toEqual([1, 2, 3, 4]);

		await end(2);
		expect(begun.slice(4)).toEqual([5]);
		// The second run of 1 arrived before 6, but 1 still runs.
		await end(3);
		expect(begun.slice(4)).toEqual([5, 6]);
		await end(1);
		expect(begun.slice(4)).toEqual([5, 6, 1]);
	});

	it("tells a run that had begun when it is lost, not one that never began, and nothing at a shutdown", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const lose: ((error: Error) => void)[] = [];
		const queue = new AppletQueue(
			({ appletId }, began) => {
				if (appletId !== 2) began(1);
				return new Promise<void>((_resolve, reject) => lose.push(reject));
			},
			(text) => text,
			() => {},
		);
		const lost: number[] = [];
		for (const appletId of [1, 2, 3]) queue.add({ appletId, trigger: { kind: "schedule" }, lost: () => lost.push(appletId) });
		const fail = async (at: number) => {
			lose[at]!(new Error("disk is full"));
			await new Promise((wake) => setImmediate(wake));
		};
		await fail(0);
		await fail(1);
		queue.close();
		await fail(2);
		expect(lost).toEqual([1]);
		warn.mockRestore();
	});

	it("refuses a real trigger while the applet is off", async () => {
		const { service, approved, detail } = runsRig();
		const { id } = approved(content({}, "return ctx.applet.version"));
		expect(() => service.trigger(id, "schedule")).toThrow("the applet is stopped");
		service.start(id, 1);
		service.stop(id);
		expect(() => service.trigger(id, "button")).toThrow("the applet is stopped");
		expect(detail(id)).toMatchObject({ running: false, waiting: 0 });
	});

	it("gives the code the saved inputs and the trigger's data", async () => {
		const { service, started, lastRun } = runsRig();
		const id = started({ inputs: [{ type: "number", key: "hours", name: "Hours", default: 12 }] }, "return [ctx.inputs.hours, ctx.trigger.data]");
		service.setInput(id, "hours", 3);
		service.trigger(id, "event", { door: "front" });
		expect(await lastRun(id)).toMatchObject({ value: [3, { door: "front" }], trigger: { kind: "event", data: { door: "front" } } });
	});

	/** An applet held open by a call, so that what is triggered next waits. Every run returns the form as it saw it. */
	function formRig() {
		const rig = runsRig();
		const body = 'if (ctx.trigger.kind === "call") await tools.http("GET", "http://test.example/a"); return ctx.inputs.what';
		const id = rig.started({ inputs: [{ type: "text", key: "what", name: "What", default: "" }] }, body);
		const type = (what: string) => rig.service.setInput(id, "what", what);
		const seen = async () => {
			await rig.idle(id);
			return fullRuns(rig.service, id).reverse().slice(1).map((r) => [r.trigger.kind, r.value]);
		};
		rig.service.trigger(id, "call");
		return { ...rig, id, type, seen };
	}

	it("gives each waiting button press the form as it was at the press", async () => {
		const { service, id, http, type, seen } = formRig();
		await http.calls(1);
		type("Coffee");
		service.trigger(id, "button");
		type("Shoes");
		service.trigger(id, "button");
		type("Book");
		http.release();
		expect(await seen()).toEqual([["button", "Coffee"], ["button", "Shoes"]]);
	});

	it("keeps the form for a waiting input trigger, and reads it as the run begins for a tick and a test run", async () => {
		const { service, id, http, type, seen } = formRig();
		await http.calls(1);
		type("Coffee");
		service.trigger(id, "input");
		service.trigger(id, "schedule");
		service.testRun(id, 1);
		type("Shoes");
		http.release();
		expect(await seen()).toEqual([["input", "Coffee"], ["schedule", "Shoes"], ["manual", "Shoes"]]);
	});

	it("records a run whose body could not be run at all as failed", async () => {
		const { service, started, lastRun } = runsRig();
		const id = started({}, "return 1");
		service.trigger(id, "event", { count: 1n });
		expect(await lastRun(id)).toMatchObject({ ok: false, error: expect.stringContaining("BigInt") });
	});

	it("runs a test on a stopped applet, and on a version that is not active", async () => {
		const { service, approved, lastRun } = runsRig();
		const body = "return [ctx.applet.version, ctx.test, ctx.trigger.kind]";
		const { id } = approved(content({}, body));
		expect(service.testRun(id, 1)).toBe("started");
		expect(await lastRun(id)).toMatchObject({ version: 1, test: true, ok: true, value: [1, true, "manual"] });
		service.start(id, 1);
		approved(content({ change: "Two" }, body), id);
		service.testRun(id, 2);
		expect(await lastRun(id)).toMatchObject({ version: 2, test: true, value: [2, true, "manual"] });
		service.trigger(id, "schedule");
		expect(await lastRun(id)).toMatchObject({ version: 1, test: false, value: [1, false, "schedule"] });
		service.draft(content({}, "return 3"), id);
		expect(() => service.testRun(id, 3)).toThrow("v3 is not an approved version");
	});

	it.each<[string, Record<string, unknown>, string, Record<string, unknown>]>([
		["throws", {}, 'throw new Error("no")', { ok: false, error: "no" }],
		["times out", { limits: { timeoutMs: 40 } }, HOLD, { ok: false, error: "Timed out. The last call may still have happened." }],
		["fails the draft check", {}, "}", { ok: false, finishedAt: expect.any(Number) }],
	])("frees the slot after a run that %s", async (_what, settings, body, ended) => {
		const rig = runsRig();
		const id = rig.started({ name: "a", ...settings }, body === "}" ? "return 1" : body);
		// A body the draft check refuses is not saved by it: it is put there.
		if (body === "}") rig.settings.db.prepare("UPDATE applet_versions SET run_body = '}' WHERE applet_id = ?").run(id);
		rig.service.trigger(id, "schedule");
		expect(await rig.lastRun(id)).toMatchObject(ended);
		expect(rig.service.testRun(id, 1)).toBe("started");
		await rig.idle(id);
	});

	it.each([
		["INSERT", "cannot begin"],
		["UPDATE", "cannot record"],
	])("frees the slot after a run whose %s fails: it %s", async (event, message) => {
		const { service, settings, started, idle } = runsRig();
		const id = started({ name: "a" }, "return 1");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		settings.db.exec(`CREATE TEMP TRIGGER full BEFORE ${event} ON applet_runs BEGIN SELECT RAISE(ABORT, '${message}'); END`);
		service.trigger(id, "schedule");
		await idle(id);
		expect(warn.mock.calls.join("\n")).toContain(message);
		settings.db.exec("DROP TRIGGER full");
		warn.mockRestore();
		expect(service.testRun(id, 1)).toBe("started");
		await idle(id);
	});

	it("refuses to delete an applet while it runs, and drops what waits when it goes", async () => {
		const { service, started, approved, http, idle } = runsRig();
		const id = started({ name: "a" });
		service.trigger(id, "schedule");
		await http.calls(1);
		expect(() => service.delete(id, "Owner")).toThrow("the applet is running");
		service.stop(id);
		http.release();
		await idle(id);
		const busy = ["b", "c", "d", "e"].map((name) => started({ name }));
		for (const other of busy) service.trigger(other, "schedule");
		const waiting = approved(content({ name: "f" }, "return 1")).id;
		expect(service.testRun(waiting, 1)).toBe("waiting");
		const warn = vi.spyOn(console, "warn");
		service.delete(waiting, "Owner");
		for (const path of await http.calls(4)) http.release(path);
		for (const other of busy) await idle(other);
		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
		expect(service.list(ADMIN).map((a) => (a as AppletDetail).slug)).toEqual(["a", "b", "c", "d", "e"]);
	});
});

describe("switching", () => {
	/** v1 runs and is held, v2 and v3 are approved. */
	async function busy() {
		const rig = runsRig();
		const followUps = [{ key: "off", name: "Off" }];
		const id = rig.started({ name: "a", followUps });
		for (const change of ["Two", "Three"]) rig.approved(content({ name: "a", change, followUps }, HOLD), id);
		rig.service.state(id, 1).later.schedule("1h", { key: "off" });
		rig.service.trigger(id, "schedule");
		await rig.http.calls(1);
		return { ...rig, id };
	}

	it("refuses Start vN while a run goes", async () => {
		const { service, id, detail, http, idle } = await busy();
		expect(() => service.start(id, 3)).toThrow("v1 is running now. Wait for it to finish, then start v3.");
		expect(detail(id)).toMatchObject({ activeVersion: 1, on: true });
		http.release();
		await idle(id);
		service.start(id, 3);
		expect(detail(id)).toMatchObject({ activeVersion: 3, on: true });
	});

	it("names the version that runs, also a test run of another one", async () => {
		const { service, approved, http, idle } = runsRig();
		const { id } = approved(content({ name: "a" }, HOLD));
		approved(content({ name: "a", change: "Two" }, HOLD), id);
		service.testRun(id, 2);
		await http.calls(1);
		expect(() => service.start(id, 1)).toThrow("v2 is running now. Wait for it to finish, then start v1.");
		http.release();
		await idle(id);
	});

	it("refuses Start vN while runs wait", async () => {
		const { service, started, approved, http, idle } = runsRig();
		const others = ["a", "b", "c", "d"].map((name) => started({ name }));
		for (const id of others) service.trigger(id, "schedule");
		const id = started({ name: "e" });
		service.trigger(id, "schedule");
		expect(() => service.start(id, 1)).toThrow("1 run is waiting. Wait for it to finish, then start v1.");
		service.trigger(id, "schedule");
		approved(content({ name: "e", change: "Two" }, HOLD), id);
		expect(() => service.start(id, 2)).toThrow("2 runs are waiting. Wait for them to finish, then start v2.");
		service.stop(id);
		for (const path of await http.calls(4)) http.release(path);
		for (const other of others) await idle(other);
	});

	it("stops, then starts: nothing new runs, the current run ends, then the new version is on", async () => {
		const { service, id, detail, http } = await busy();
		for (let i = 0; i < 12; i++) service.trigger(id, "schedule");
		const switched = service.stopThenStart(id, 3);
		expect(detail(id)).toMatchObject({ on: true, activeVersion: 1, running: true, waiting: 0 });
		expect(() => service.trigger(id, "schedule")).toThrow("v3 starts when the current run ends.");
		expect(() => service.testRun(id, 1)).toThrow("v3 starts when the current run ends.");
		expect(() => service.start(id, 2)).toThrow("v3 starts when the current run ends.");
		expect(() => service.stopThenStart(id, 2)).toThrow("v3 starts when the current run ends.");
		http.release();
		await switched;
		expect(detail(id)).toMatchObject({ on: true, activeVersion: 3, running: false });
		expect(detail(id).followUps).toMatchObject([{ key: "off" }]);
	});

	it("lets the current run schedule a follow-up, which the new version takes over", async () => {
		const { service, approved, started, detail, http, idle } = runsRig();
		const settings = { name: "a", followUps: [{ key: "off", name: "Off" }] };
		const id = started(settings, 'await tools.http("GET", "http://test.example/a"); await later("5m", { key: "off" })');
		approved(content({ ...settings, change: "Two" }, "return 2"), id);
		service.trigger(id, "schedule");
		await http.calls(1);
		const switched = service.stopThenStart(id, 2);
		http.release();
		await switched;
		await idle(id);
		expect(fullRuns(service, id)[0]).toMatchObject({ ok: true });
		expect(detail(id)).toMatchObject({ on: true, activeVersion: 2, followUps: [{ key: "off" }] });
	});

	it("is forgotten by a restart: the old version is still on", async () => {
		const { id, service, open, http } = await busy();
		const switched = service.stopThenStart(id, 3);
		expect(open().service.read(id, ADMIN)).toMatchObject({ on: true, activeVersion: 1, followUps: [{ key: "off" }] });
		http.release();
		await switched;
	});

	it("keeps the version of a waiting test run from being pruned", async () => {
		const { service, approved, started, http, idle } = runsRig();
		const id = started({ name: "a" });
		for (const change of ["Two", "Three", "Four"]) approved(content({ name: "a", change }, "return ctx.applet.version"), id);
		service.trigger(id, "schedule");
		await http.calls(1);
		expect(service.testRun(id, 2)).toBe("waiting");
		approved(content({ name: "a", change: "Five" }, "return 5"), id);
		http.release();
		await idle(id);
		expect(fullRuns(service, id)[0]).toMatchObject({ version: 2, test: true, ok: true, value: 2 });
	});

	it("is cancelled by Stop", async () => {
		const { service, id, detail, http, idle } = await busy();
		const switched = service.stopThenStart(id, 3);
		const cancelled = expect(switched).rejects.toThrow("v3 was not started: the applet was stopped.");
		service.stop(id);
		expect(detail(id).followUps).toEqual([]);
		http.release();
		await cancelled;
		await idle(id);
		expect(detail(id)).toMatchObject({ on: false, activeVersion: 1 });
		expect(service.testRun(id, 1)).toBe("started");
		await http.calls(1);
		http.release();
		await idle(id);
	});

	it("keeps the version it waits for from being pruned", async () => {
		const { service, approved, id, detail, http } = await busy();
		const switched = service.stopThenStart(id, 2);
		for (const n of [4, 5, 6]) approved(content({ name: "a", change: `v${n}` }, HOLD), id);
		http.release();
		await switched;
		expect(detail(id)).toMatchObject({ activeVersion: 2, on: true });
	});

	it("starts at once when nothing runs", async () => {
		const { service, started, approved, detail } = runsRig();
		const id = started({}, "return 1");
		approved(content({ change: "Two" }, "return 2"), id);
		await service.stopThenStart(id, 2);
		expect(detail(id)).toMatchObject({ activeVersion: 2, on: true });
	});
});

describe("forPerson", () => {
	const PART = `
if (person.name === "Kim") throw new Error("Kim has no train");
return shared + " for " + person.name + " from " + person.fields.station;`;

	it("runs once per account with their fields; one failure does not fail the run", async () => {
		const { service, started, lastRun } = runsRig();
		const id = started(STATION, 'return "Trains"', PART);
		service.savePersonal(id, SAM, { station: "Harbour Street" });
		service.savePersonal(id, KIM, { station: "Mill Road" });
		service.trigger(id, "schedule");
		const run = await lastRun(id);
		expect(run).toMatchObject({ ok: true, value: "Trains", parts: [{ own: false, ok: true }, { own: false, ok: false }] });
		expect(service.read(id, SAM)).toMatchObject({ result: { value: "Trains for Sam from Harbour Street" } });
		expect(service.read(id, KIM)).not.toHaveProperty("result");
		expect(JSON.stringify(run)).not.toMatch(/Harbour Street|Mill Road|no train/);
	});

	it("does not run when run fails", async () => {
		const { service, started, lastRun } = runsRig();
		const id = started(STATION, 'throw new Error("no")', "return 1");
		service.trigger(id, "schedule");
		expect(await lastRun(id)).toMatchObject({ ok: false, parts: [] });
	});

	it("gives each person 2 AI calls of their own", async () => {
		const { service, started, lastRun, faux } = runsRig();
		faux.setResponses(Array.from({ length: 6 }, () => answer("hi")));
		const id = started(STATION, "return 1", 'await ai.text("a"); await ai.text("b"); await ai.text("c")');
		service.trigger(id, "schedule");
		const run = await lastRun(id);
		expect(run).toMatchObject({ totalAiCalls: 4, parts: [{ ok: false }, { ok: false }] });
	});

	it("gives each person 5,000 AI tokens of their own", async () => {
		const { service, started, lastRun, faux, people } = runsRig();
		people.splice(0, people.length, { userId: ADMIN.userId, name: "Owner" });
		faux.setResponses([answer("hi")]);
		const id = started(STATION, "return 1", 'await ai.text("x".repeat(30_000)); await ai.text("again")');
		service.trigger(id, "schedule");
		expect(await lastRun(id)).toMatchObject({ parts: [{ own: true, ok: false, error: "AI limit reached: 5000 tokens" }] });
	});
});

describe("secrets", () => {
	it("are hidden also 66 levels deep: in a result, a personal part, a sensor and trigger data", async () => {
		const { service, started, detail, lastRun } = runsRig();
		service.secrets.set("k", "s3cr3t-value-9");
		const settings = { ...STATION, secrets: ["k"], sensors: [{ kind: "sensor", key: "n", name: "N" }] };
		const deep = 'let v = await secrets.get("k"); for (let i = 0; i < 66; i++) v = [v]; await expose.sensor("n", v); return v';
		const id = started(settings, deep, "return shared");
		let data: unknown = "s3cr3t-value-9";
		for (let i = 0; i < 66; i++) data = [data];
		service.trigger(id, "event", data);
		const run = await lastRun(id);
		expect(run).toMatchObject({ ok: true, parts: [{ ok: true }, { ok: true }] });
		for (const seen of [run.value, run.trigger, detail(id).entities, service.read(id, SAM)]) expect(JSON.stringify(seen)).not.toContain("s3cr3t");
	});

	it("of another applet do not mask a store key", () => {
		const { service, started, detail } = runsRig();
		started({ name: "Other", secrets: ["day"] }, "return 1");
		service.secrets.set("day", "Tuesday");
		const id = started({ name: "Mine" }, "return 1");
		service.state(id, 1).store.set("brief:Tuesday", 1);
		expect(detail(id).store).toMatchObject([{ key: "brief:Tuesday" }]);
	});
});

describe("model", () => {
	it("is the default until the applet has its own, by the rules of a chat's", async () => {
		const { service, settings, started, detail, lastRun, faux } = runsRig();
		faux.setResponses([answer("hi")]);
		const id = started({}, AI);
		expect(detail(id)).not.toHaveProperty("ownModel");
		service.trigger(id, "schedule");
		expect(await lastRun(id)).toMatchObject({ ok: true, value: "hi" });

		await service.setModel(id, { model: { provider: "faux", modelId: "faux-1" } });
		expect(detail(id).ownModel).toEqual({ provider: "faux", modelId: "faux-1", name: expect.any(String) });
		await expect(service.setModel(id, { model: { provider: "faux", modelId: "none" } })).rejects.toThrow('faux has no model "none"');
		await expect(service.setModel(id, { thinking: "high" })).rejects.toThrow("does not support thinking level high");
		await service.setModel(id, { model: null });
		expect(detail(id)).not.toHaveProperty("ownModel");

		settings.db.prepare("UPDATE applets SET own_model = ? WHERE id = ?").run(JSON.stringify({ provider: "faux", modelId: "gone", name: "Gone 1" }), id);
		service.trigger(id, "schedule");
		expect(await lastRun(id)).toMatchObject({ ok: false, error: "Gone 1 is not available. Pick another model." });
	});
});

describe("a failed AI step", () => {
	it("stores the run as failed with its text, and counts the tokens", async () => {
		const { service, started, lastRun, faux } = runsRig();
		faux.setResponses([{ ...answer("half"), stopReason: "length" }]);
		const id = started({ name: "Cut", limits: { aiTokens: 1000 } }, AI);
		service.trigger(id, "schedule");
		const run = await lastRun(id);
		expect(run).toMatchObject({ ok: false, error: expect.stringMatching(/^The answer was cut off: the applet had \d+ tokens left/) });
		expect(run.totalAiTokens).toBeGreaterThan(0);
	});
});

describe("daily AI limit", () => {
	it("stops the applet and says so once; Start is refused until the limit is raised", async () => {
		const { service, started, detail, lastRun, faux, limitReached, restart } = runsRig();
		faux.setResponses([answer("hi"), answer("hi")]);
		const id = started({ name: "Brief", followUps: [{ key: "off", name: "Off" }] }, AI);
		expect(detail(id).dailyAiTokens).toBe(200_000);
		service.setDailyAiTokens(id, 50);
		service.trigger(id, "schedule");
		expect(await lastRun(id)).toMatchObject({ ok: true });
		expect(detail(id)).toMatchObject({ on: false });
		expect(limitReached).toEqual([{ id, name: "Brief", stopped: true }]);
		expect(() => service.start(id, 1)).toThrow("reached its daily AI limit");
		expect(() => service.stopThenStart(id, 1)).toThrow("reached its daily AI limit");

		service.testRun(id, 1);
		expect(await lastRun(id)).toMatchObject({ ok: false, error: "AI limit reached: 0 tokens" });
		expect(limitReached).toHaveLength(1);

		service.setDailyAiTokens(id, 100_000);
		service.start(id, 1);
		expect(detail(id).on).toBe(true);
		service.setDailyAiTokens(id, 10);
		expect(detail(id).on).toBe(false);
		expect(limitReached).toHaveLength(2);
		expect(() => restart().service.start(id, 1)).toThrow("reached its daily AI limit");
	});

	it("starts over at midnight in Home Assistant's time zone, and counts runs that are gone", async () => {
		const { service, settings, started, lastRun, faux, clock } = runsRig();
		faux.setResponses([answer("hi")]);
		const id = started({}, AI);
		service.setDailyAiTokens(id, 50);
		service.trigger(id, "schedule");
		await lastRun(id);
		settings.db.exec("DELETE FROM applet_runs");
		// 23:59 and then 00:00 in Amsterdam.
		clock.at = Date.parse("2026-12-21T22:59:00Z");
		expect(() => service.start(id, 1)).toThrow("reached its daily AI limit");
		clock.at = Date.parse("2026-12-21T23:00:00Z");
		service.start(id, 1);
	});

	it("gives a run and its parts no more than is left today", async () => {
		const { service, settings, started, lastRun, faux, detail } = runsRig();
		faux.setResponses([answer("hi")]);
		const id = started(STATION, 'await ai.text("x".repeat(400)); await ai.text("again")', 'await ai.text("mine")');
		service.setDailyAiTokens(id, 1000);
		settings.db.prepare("UPDATE applets SET ai_day = '2026-12-21', ai_day_tokens = 950 WHERE id = ?").run(id);
		service.trigger(id, "schedule");
		expect(await lastRun(id)).toMatchObject({ ok: false, error: "AI limit reached: 50 tokens" });

		const other = started({ ...STATION, name: "Other" }, 'return ai.text("x".repeat(400))', 'await ai.text("mine")');
		faux.setResponses([answer("hi")]);
		service.setDailyAiTokens(other, 60);
		service.trigger(other, "schedule");
		expect(await lastRun(other)).toMatchObject({ ok: true, totalAiCalls: 1 });
		expect(service.read(other, SAM)).not.toHaveProperty("result");
		expect(detail(other).on).toBe(false);
	});

	it("cancels a waiting switch when the last run reaches it", async () => {
		const { service, approved, started, detail, http, faux, limitReached } = runsRig();
		faux.setResponses([answer("hi")]);
		const settings = { name: "a", followUps: [{ key: "off", name: "Off" }] };
		const id = started(settings, `await tools.http("GET", "http://test.example/a"); ${AI}`);
		approved(content({ ...settings, change: "Two" }, "return 2"), id);
		service.state(id, 1).later.schedule("1h", { key: "off" });
		service.setDailyAiTokens(id, 50);
		service.trigger(id, "schedule");
		await http.calls(1);
		const cancelled = expect(service.stopThenStart(id, 2)).rejects.toThrow("v2 was not started: the applet was stopped.");
		http.release();
		await cancelled;
		expect(detail(id)).toMatchObject({ on: false, activeVersion: 1, followUps: [{ key: "off" }] });
		expect(limitReached).toHaveLength(1);
	});

	it("keeps the follow-ups of an applet it stops, until Stop is pressed", async () => {
		const { service, started, detail, lastRun, faux } = runsRig();
		faux.setResponses([answer("hi")]);
		const id = started({ followUps: [{ key: "off", name: "Off" }] }, `await later("1h", { key: "off" }); ${AI}`);
		service.setDailyAiTokens(id, 50);
		service.trigger(id, "schedule");
		await lastRun(id);
		expect(detail(id)).toMatchObject({ on: false, followUps: [{ key: "off" }] });
		expect(() => service.state(id, 1).later.schedule("1h", { key: "off" })).toThrow("the applet is stopped");
		service.stop(id);
		expect(detail(id).followUps).toEqual([]);
	});

	it("counts what the parts use", async () => {
		const { service, started, detail, lastRun, faux, limitReached } = runsRig();
		faux.setResponses([answer("hi"), answer("hi")]);
		const id = started(STATION, "return 1", AI);
		service.setDailyAiTokens(id, 50);
		service.trigger(id, "schedule");
		await lastRun(id);
		expect(detail(id).on).toBe(false);
		expect(limitReached).toHaveLength(1);
	});

	it("does not say an applet was stopped that only a test run brought to the limit", async () => {
		const { service, approved, lastRun, faux, limitReached } = runsRig();
		faux.setResponses([answer("hi")]);
		const { id } = approved(content({ name: "Brief" }, AI));
		service.setDailyAiTokens(id, 50);
		service.testRun(id, 1);
		await lastRun(id);
		expect(limitReached).toEqual([{ id, name: "Brief", stopped: false }]);
	});

	it("takes a whole number of at least 1", () => {
		const { service, started } = runsRig();
		const id = started({}, "return 1");
		for (const limit of [0, 1.5, Number.NaN]) expect(() => service.setDailyAiTokens(id, limit)).toThrow("at least 1");
	});
});
