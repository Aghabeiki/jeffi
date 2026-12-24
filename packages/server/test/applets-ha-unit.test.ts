/** The routes of the Home Assistant integration (src/applets/ha-http.ts): the state long poll, inputs, buttons, calls and results. */
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createHttpHandler, type HttpDeps } from "../src/api/http.ts";
import { AppletHaRoutes } from "../src/applets/ha-http.ts";
import type { AgentRuntime } from "../src/harness/runtime.ts";
import { content, fullRuns, SAM, serviceRig } from "./applets-service-rig.ts";

const TOKEN = "t".repeat(32);
const HOLD = 'await tools.http("GET", "http://test.example/a")';
const SENSOR = { kind: "sensor", key: "next", name: "Next bin" };
const BUTTON = { kind: "button", key: "refresh", name: "Refresh" };
const CALL = { kind: "call", input: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } };
const HOURS = { type: "number", key: "hours", name: "Hours", default: 12, unit: "h" };

const runtime = { settings: { value: () => ({ mode: "addon" }), secrets: { get: () => TOKEN } } } as unknown as AgentRuntime;

interface Sent {
	status: number;
	body: Record<string, any>;
}

let address = 0;

function haRig() {
	const rig = serviceRig();
	const timers = new Set<{ ms: number; run: () => void }>();
	const routes = new AppletHaRoutes(runtime, rig.service, (run, ms) => {
		const set = { ms, run };
		timers.add(set);
		return () => void timers.delete(set);
	});
	/** `answer` resolves when the response is sent; `sent` is what it was, if it was. */
	const ask = (path: string, body?: unknown, options: { token?: string | null; method?: string; raw?: string } = {}) => {
		const text = options.raw ?? (body === undefined ? undefined : JSON.stringify(body));
		const token = options.token === undefined ? TOKEN : options.token;
		const req = Object.assign(Readable.from(text === undefined ? [] : [Buffer.from(text)]), {
			method: options.method ?? (text === undefined ? "GET" : "POST"),
			headers: token === null ? {} : { authorization: `Bearer ${token}` },
			// Its own address each time, so that wrong tokens in one test never throttle another.
			socket: { remoteAddress: `10.1.0.${++address}` },
		}) as unknown as IncomingMessage;
		let status = 0;
		let deliver!: (sent: Sent) => void;
		const answer = new Promise<Sent>((resolve) => (deliver = resolve));
		const seen: { sent?: Sent } = {};
		const res = Object.assign(new EventEmitter(), {
			setHeader: () => undefined,
			writeHead: (code: number) => void (status = code),
			end: (out: string) => deliver((seen.sent = { status, body: JSON.parse(out) as Record<string, any> })),
		}) as unknown as ServerResponse;
		const handled = routes.handle(req, res, new URL(path, "http://localhost"));
		return { answer, handled, seen, res, req };
	};
	const get = (path: string, body?: unknown) => ask(path, body).answer;
	const state = async (since?: string) => (await get(`/api/ha/applets${since === undefined ? "" : `?since=${since}`}`)).body;
	const started = (settings: Record<string, unknown> = {}, run = "return 1", forPerson?: string) => {
		const { id } = rig.approved(content(settings, run, forPerson));
		rig.service.start(id, 1);
		return id;
	};
	const idle = async (id: number) => {
		while (fullRuns(rig.service, id).some((r) => r.ok === undefined)) await new Promise((wake) => setTimeout(wake, 2));
	};
	/** Let the oldest timer of the routes fire. */
	const fire = () => {
		const [first] = timers;
		timers.delete(first!);
		first!.run();
		return first!.ms;
	};
	return { ...rig, routes, timers, ask, get, state, started, idle, fire };
}

const entity = (body: Record<string, any>, id: string) => body.applets.flatMap((a: any) => a.entities).find((e: any) => e.id === id);
/** Until what was asked for is waiting: a POST reads its body first. */
const until = async (what: () => boolean) => {
	while (!what()) await new Promise((wake) => setTimeout(wake, 1));
};

describe("the applet routes of the integration", () => {
	it("answers 401 without the token or with a wrong one, on every route, and leaves other paths alone", async () => {
		const rig = haRig();
		rig.started({ triggers: [BUTTON] });
		const routes = [["/api/ha/applets"], ["/api/ha/applet-runs/1"], ["/api/ha/applets/bin_day/input", { key: "a", value: 1 }], ["/api/ha/applets/bin_day/press", { key: "refresh" }], ["/api/ha/applets/bin_day/run", {}]] as const;
		for (const [path, body] of routes) {
			for (const token of [null, "wrong"]) expect((await rig.ask(path, body, { token }).answer).status).toBe(401);
		}
		expect(fullRuns(rig.service, 1)).toEqual([]);
		await expect(rig.ask("/api/ha/applets", undefined, { method: "DELETE" }).answer).resolves.toMatchObject({ status: 405 });
		await expect(rig.ask("/api/ha/ping").handled).resolves.toBe(false);
	});

	it("is served on the direct listener without a session", async () => {
		const rig = haRig();
		const handle = createHttpHandler({ runtime, appletsHa: rig.routes } as unknown as HttpDeps);
		const req = { method: "GET", url: "/api/ha/applets", headers: { authorization: `Bearer ${TOKEN}` }, socket: { remoteAddress: "10.2.0.1" } } as unknown as IncomingMessage;
		let body = "";
		await handle(req, { setHeader: () => undefined, writeHead: () => undefined, end: (out: string) => (body = out) } as unknown as ServerResponse);
		expect(JSON.parse(body)).toMatchObject({ applets: [], runs: [] });
	});

	it("shows every applet with an active version, with its entities, and keeps a stopped one", async () => {
		const rig = haRig();
		rig.approved(content({ name: "Not started" }));
		const id = rig.started(
			{ triggers: [BUTTON], sensors: [SENSOR, { kind: "binary_sensor", key: "due", name: "Due" }], inputs: [HOURS, { type: "select", key: "mode", name: "Mode", default: "a", options: ["a", "b"] }] },
			'expose.sensor("next", "x".repeat(300), { colour: "blue" }); expose.binary("due", true)',
		);
		rig.service.trigger(id, "button");
		await rig.idle(id);
		const body = await rig.state();
		expect(body.applets.map((a: any) => [a.slug, a.name, a.on])).toEqual([["bin_day", "Bin day", true]]);
		expect(entity(body, "sensor.applet_bin_day_next")).toEqual({ id: "sensor.applet_bin_day_next", key: "next", kind: "sensor", name: "Next bin", value: "x".repeat(255), attributes: { colour: "blue", full: "x".repeat(300) } });
		expect(entity(body, "binary_sensor.applet_bin_day_due")).toMatchObject({ value: true });
		expect(entity(body, "number.applet_bin_day_hours")).toMatchObject({ value: 12, unit: "h" });
		expect(entity(body, "select.applet_bin_day_mode")).toMatchObject({ value: "a", options: ["a", "b"] });
		expect(entity(body, "button.applet_bin_day_refresh")).toMatchObject({ value: null, name: "Refresh" });
		expect(entity(body, "binary_sensor.applet_bin_day_problem")).toMatchObject({ value: false });
		rig.service.stop(id);
		const stopped = await rig.state();
		expect(stopped.applets[0]).toMatchObject({ on: false });
		expect(entity(stopped, "binary_sensor.applet_bin_day_due")).toMatchObject({ value: true });
	});

	it("holds a poll with the current revision until something changes, or answers unchanged after 25 s", async () => {
		const rig = haRig();
		const id = rig.started({ inputs: [HOURS] });
		const { revision } = await rig.state();

		const quiet = rig.ask(`/api/ha/applets?since=${revision}`);
		expect(quiet.seen.sent).toBeUndefined();
		expect(rig.fire()).toBe(25_000);
		await expect(quiet.answer).resolves.toMatchObject({ body: { revision, unchanged: true } });

		const poll = rig.ask(`/api/ha/applets?since=${revision}`);
		rig.service.setInput(id, "hours", 12); // the value it has: nothing Home Assistant shows changed
		expect(poll.seen.sent).toBeUndefined();
		rig.service.setInput(id, "hours", 3);
		const { body } = await poll.answer;
		expect(entity(body, "number.applet_bin_day_hours")).toMatchObject({ value: 3 });
		expect(body.revision).not.toBe(revision);
		expect(rig.timers.size).toBe(0);
	});

	it("answers at once to a revision of another process and to `now`, without old runs", async () => {
		const rig = haRig();
		const id = rig.started({ triggers: [BUTTON] });
		rig.service.trigger(id, "button");
		await rig.idle(id);
		const stale = await rig.state("00000000-0000-0000-0000-000000000000:1");
		expect(stale).toMatchObject({ runs: [] });
		expect(stale.applets).toHaveLength(1);
		await expect(rig.get(`/api/ha/applets?since=${stale.revision}&now=1`)).resolves.toMatchObject({ body: { unchanged: true } });
	});

	it("forgets a poll whose client is gone, and answers those that wait when it shuts down", async () => {
		const rig = haRig();
		const id = rig.started({ inputs: [HOURS] });
		const { revision } = await rig.state();
		const gone = rig.ask(`/api/ha/applets?since=${revision}`);
		gone.res.emit("close");
		expect(rig.timers.size).toBe(0);
		rig.service.setInput(id, "hours", 3);
		expect(gone.seen.sent).toBeUndefined();

		const current = (await rig.state()).revision;
		const waiting = rig.ask(`/api/ha/applets?since=${current}`);
		rig.routes.close();
		expect(waiting.seen.sent).toMatchObject({ status: 200, body: { unchanged: true } });
		expect(rig.ask(`/api/ha/applets?since=${current}`).seen.sent).toMatchObject({ status: 200 });
		expect(rig.timers.size).toBe(0);
	});

	it("reports each run that ended once, and turns the problem sensor on while the last one failed", async () => {
		const rig = haRig();
		const id = rig.started({ triggers: [BUTTON] }, 'if (ctx.trigger.kind === "manual") throw new Error("test only"); if (await store.has("ran")) throw new Error("broke"); await store.set("ran", 1); return "fine"');
		const { revision } = await rig.state();
		rig.service.trigger(id, "button");
		await rig.idle(id);
		const first = await rig.state(revision);
		expect(first.runs).toEqual([{ applet: "bin_day", run_id: 1, ok: true, result: "fine" }]);
		await expect(rig.get("/api/ha/applet-runs/1")).resolves.toMatchObject({ status: 200, body: { run_id: 1, ok: true, result: "fine" } });
		rig.service.testRun(id, 1);
		await rig.idle(id);
		await expect(rig.get(`/api/ha/applets?since=${first.revision}&now=1`)).resolves.toMatchObject({ body: { unchanged: true } });
		expect(entity(await rig.state(), "binary_sensor.applet_bin_day_problem")).toMatchObject({ value: false });
		await expect(rig.get("/api/ha/applet-runs/2")).resolves.toMatchObject({ status: 404 });

		rig.service.trigger(id, "button");
		await rig.idle(id);
		const failed = await rig.state(first.revision);
		expect(failed.runs).toMatchObject([{ run_id: 3, ok: false, error: expect.stringContaining("broke") }]);
		expect(entity(failed, "binary_sensor.applet_bin_day_problem")).toMatchObject({ value: true, attributes: { reason: expect.stringContaining("broke") } });
	});

	it("turns the problem sensor on for a trigger that is not connected", async () => {
		const rig = haRig();
		rig.home.refusedEvents.add("doorbell");
		rig.service.listen();
		rig.home.connect();
		rig.started({ triggers: [{ kind: "event", event: "doorbell" }] });
		await until(() => rig.service.haApplets()[0]!.entities.some((e) => e.value === true));
		expect(entity(await rig.state(), "binary_sensor.applet_bin_day_problem")).toMatchObject({ value: true, attributes: { reason: expect.stringContaining("refused") } });
	});

	it("does not start an applet on the event of its own finished run", async () => {
		const rig = haRig();
		rig.service.listen();
		rig.home.connect();
		const id = rig.started({ triggers: [{ kind: "event", event: "jeffi_applet_finished" }] });
		rig.home.emit("jeffi_applet_finished", { applet: "bin_day" });
		expect(fullRuns(rig.service, id)).toEqual([]);
		rig.home.emit("jeffi_applet_finished", { applet: "other" });
		expect(fullRuns(rig.service, id)).toHaveLength(1);
		await rig.idle(id);
	});

	it("has nothing of a person and no secret value in any answer", async () => {
		const rig = haRig();
		// One person shows it: each part and follow-up is a sandbox of its own.
		rig.people.splice(1);
		rig.service.secrets.set("api_key", "hunter2-secret-value");
		const id = rig.started(
			{ triggers: [BUTTON], secrets: ["api_key"], sensors: [SENSOR], personalFields: [{ type: "text", key: "station", name: "Station" }], followUps: [{ key: "mine", name: "Mine" }] },
			'const key = await secrets.get("api_key"); expose.sensor("next", key, { key }); return { key }',
			'if (ctx.trigger.kind === "follow_up") return "PERSONAL-LATER"; await later("10s", { key: "mine", data: "PERSONAL-DATA" }); return `PERSONAL ${person.fields.station}`',
		);
		rig.service.savePersonal(id, SAM, { station: "PERSONAL-FIELD" });
		rig.service.listen();
		rig.home.connect();
		const { revision } = await rig.state();
		rig.service.trigger(id, "button");
		await rig.idle(id);
		rig.advance(rig.clock.at + 11_000);
		await until(() => fullRuns(rig.service, id).length === 2);
		await rig.idle(id);
		const changes = await rig.state(revision);
		expect(changes.runs.map((r: any) => r.run_id)).toEqual([1]);
		const answers = [changes, await rig.state()];
		for (const runId of [1, 2]) answers.push((await rig.get(`/api/ha/applet-runs/${runId}`)).body);
		const all = JSON.stringify(answers);
		expect(all).not.toContain("PERSONAL");
		expect(all).not.toContain("hunter2");
		expect(all).toContain("result");
	});

	it("sets an input and presses a button, which starts the declared trigger", async () => {
		const rig = haRig();
		const id = rig.started({ triggers: [BUTTON, { kind: "input", key: "hours" }], inputs: [HOURS, { type: "text", key: "note", name: "Note", default: "" }] });
		await expect(rig.get("/api/ha/applets/bin_day/input", { key: "hours", value: 4 })).resolves.toMatchObject({ status: 200 });
		await rig.idle(id);
		await expect(rig.get("/api/ha/applets/bin_day/input", { key: "note", value: "hi" })).resolves.toMatchObject({ status: 200 });
		await expect(rig.get("/api/ha/applets/bin_day/press", { key: "refresh" })).resolves.toMatchObject({ status: 200 });
		await rig.idle(id);
		expect(fullRuns(rig.service, id).map((r) => r.trigger)).toEqual([{ kind: "button", data: { button: "refresh" } }, { kind: "input", data: { input: "hours", value: 4 } }]);
		expect(entity(await rig.state(), "text.applet_bin_day_note")).toMatchObject({ value: "hi" });
	});

	it("says what it does not take", async () => {
		const rig = haRig();
		rig.started({ triggers: [BUTTON, CALL], inputs: [HOURS] });
		for (const [path, body, status, error] of [
			["/api/ha/applets/nope/press", { key: "refresh" }, 404, /no applet/],
			["/api/ha/applets/bin_day/press", { key: "nope" }, 404, /no button/],
			["/api/ha/applets/bin_day/press", {}, 400, /key/],
			["/api/ha/applets/bin_day/input", { key: "hours", value: "many" }, 409, /does not take/],
			["/api/ha/applets/bin_day/input", { key: "nope", value: 1 }, 409, /no input/],
			["/api/ha/applets/bin_day/run", { input: {} }, 400, /input/],
			["/api/ha/applets/bin_day/run", { input: { n: 1 }, wait: true, timeout: 61 }, 400, /timeout/],
		] as const) {
			const sent = await rig.get(path, body);
			expect([path, sent.status]).toEqual([path, status]);
			expect(sent.body.error).toMatch(error);
		}
		await expect(rig.ask("/api/ha/applets/bin_day/press", undefined, { raw: "{" }).answer).resolves.toMatchObject({ status: 400 });
		expect(fullRuns(rig.service, 1)).toEqual([]);
	});

	it("refuses what would start a run while the applet is stopped, and saves no input that would", async () => {
		const rig = haRig();
		const id = rig.started({ triggers: [BUTTON, CALL, { kind: "input", key: "hours" }], inputs: [HOURS] });
		rig.service.stop(id);
		for (const [action, body] of [["press", { key: "refresh" }], ["run", { input: { n: 1 } }], ["input", { key: "hours", value: 4 }]] as const) {
			await expect(rig.get(`/api/ha/applets/bin_day/${action}`, body)).resolves.toMatchObject({ status: 409, body: { error: "the applet is stopped" } });
		}
		expect(entity(await rig.state(), "number.applet_bin_day_hours")).toMatchObject({ value: 12 });
	});

	it("refuses while a version switch waits, and when the queue is full", async () => {
		const rig = haRig();
		const id = rig.started({ triggers: [BUTTON, CALL] }, HOLD);
		for (let i = 0; i < 11; i++) rig.service.trigger(id, "button");
		for (const [action, body] of [["press", { key: "refresh" }], ["run", { input: { n: 1 }, wait: true }]] as const) {
			await expect(rig.get(`/api/ha/applets/bin_day/${action}`, body)).resolves.toMatchObject({ status: 409, body: { error: expect.stringContaining("dropped") } });
		}
		rig.approved(content({ triggers: [BUTTON, CALL] }), id);
		rig.service.stopThenStart(id, 2)!.catch(() => undefined);
		await expect(rig.get("/api/ha/applets/bin_day/press", { key: "refresh" })).resolves.toMatchObject({ status: 409, body: { error: expect.stringContaining("v2 starts") } });
		expect(rig.timers.size).toBe(0);
		rig.service.stop(id);
		await rig.http.calls(1);
		rig.http.release();
		await rig.idle(id);
	});

	it("answers a call with the result when it waits, and with the run's id when it does not", async () => {
		const rig = haRig();
		const id = rig.started({ triggers: [CALL] }, `${HOLD}; return ctx.trigger.data.n * 2`);
		await expect(rig.get("/api/ha/applets/bin_day/run", { input: { n: 1 } })).resolves.toMatchObject({ status: 200, body: { run_id: 1, status: "started" } });
		// The second one has to wait behind it: it has no run yet.
		await expect(rig.get("/api/ha/applets/bin_day/run", { input: { n: 2 } })).resolves.toMatchObject({ status: 200, body: { run_id: null, status: "waiting" } });
		const waited = rig.ask("/api/ha/applets/bin_day/run", { input: { n: 21 }, wait: true });
		await until(() => rig.timers.size === 1);
		for (let run = 0; run < 3; run++) {
			await rig.http.calls(1);
			expect(waited.seen.sent).toBeUndefined();
			rig.http.release();
			await until(() => fullRuns(rig.service, id).filter((r) => r.ok !== undefined).length === run + 1);
		}
		await expect(waited.answer).resolves.toMatchObject({ status: 200, body: { run_id: 3, ok: true, result: 42 } });
		expect(rig.timers.size).toBe(0);
	});

	it("says at once that a call's run could not begin", async () => {
		const rig = haRig();
		rig.started({ triggers: [CALL] });
		vi.spyOn(rig.service, "beginRun").mockImplementation(() => {
			throw new Error("disk full");
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		for (const wait of [true, false]) {
			await expect(rig.get("/api/ha/applets/bin_day/run", { input: { n: 1 }, wait })).resolves.toMatchObject({ status: 500, body: { error: "the run could not begin" } });
		}
		expect(rig.timers.size).toBe(0);
		warn.mockRestore();
	});

	it("answers a waiting call with an error when the run fails, is too slow, is cancelled, or the server stops", async () => {
		const rig = haRig();
		const id = rig.started({ triggers: [CALL] }, `${HOLD}; if (ctx.trigger.data.n === 0) throw new Error("no"); return 1`);
		const call = async (n: number) => {
			const asked = rig.ask("/api/ha/applets/bin_day/run", { input: { n }, wait: true, timeout: 7 });
			const before = rig.timers.size;
			await until(() => rig.timers.size > before || asked.seen.sent !== undefined);
			return asked;
		};
		const failing = await call(0);
		await rig.http.calls(1);
		rig.http.release();
		await expect(failing.answer).resolves.toMatchObject({ status: 409, body: { run_id: 1, error: expect.stringContaining("no") } });

		const slow = await call(1);
		expect(rig.fire()).toBe(7000);
		await expect(slow.answer).resolves.toMatchObject({ status: 504, body: { run_id: 2 } });

		const queued = await call(2);
		const stopping = await call(3);
		rig.service.stop(id);
		for (const asked of [queued, stopping]) await expect(asked.answer).resolves.toMatchObject({ status: 409, body: { error: expect.stringContaining("cancelled") } });
		expect(rig.timers.size).toBe(0);
		// The run that was slow goes on, and its end answers nobody.
		await rig.http.calls(1);
		rig.http.release();
		await rig.idle(id);

		rig.service.start(id, 1);
		const last = await call(4);
		rig.routes.close();
		await expect(last.answer).resolves.toMatchObject({ status: 503 });
		expect(rig.timers.size).toBe(0);
		await rig.http.calls(1);
		rig.http.release();
		await rig.idle(id);
	});
});

describe("the declared answer format of an automation call", () => {
	const OUTPUT = { type: "object", properties: { n: { type: "number" } }, required: ["n"] };
	const answering = (output?: object) => ({ triggers: [{ kind: "call", ...(output === undefined ? {} : { output }) }, BUTTON] });
	const PREFIX = "The applet did its work, but its answer does not fit the declared format: ";
	const call = (rig: ReturnType<typeof haRig>, input: unknown = {}) => rig.get("/api/ha/applets/bin_day/run", { input, wait: true });

	it.each([
		["a wrong type", 'return { n: "seven" }', "/n expected number, got string"],
		["a missing field", "return {}", "/n missing"],
		["no return", 'await store.set("done", 1)', "value expected object, got null"],
	])("fails the call for %s", async (_what, body, wrong) => {
		const rig = haRig();
		rig.started(answering(OUTPUT), body);
		await expect(call(rig)).resolves.toEqual({ status: 409, body: { error: `${PREFIX}${wrong}. Calling it again does the work again.`, run_id: 1 } });
	});

	it("says the same in the result, the event and the run, which keeps its steps and log and ran the people's parts", async () => {
		const rig = haRig();
		const id = rig.started({ ...answering(OUTPUT), personalFields: [{ type: "text", key: "station", name: "Station" }] }, 'await step("Work", () => log("worked")); return { n: "seven" }', 'return "for " + person.name');
		const { revision } = await rig.state();
		const { body } = await call(rig);
		const error = expect.stringContaining(PREFIX);
		expect(body.error).toEqual(error);
		await expect(rig.get("/api/ha/applet-runs/1")).resolves.toMatchObject({ body: { ok: false, error: body.error, result: null } });
		expect((await rig.state(revision)).runs).toMatchObject([{ run_id: 1, ok: false, error: body.error, result: null }]);
		expect(fullRuns(rig.service, id)[0]).toMatchObject({ ok: false, error: body.error, value: null, steps: [{ name: "Work", status: "ok" }], log: ["worked"], parts: [{ ok: true }, { ok: true }] });
		expect(rig.service.read(id, SAM)).toMatchObject({ result: { value: "for Sam" } });
	});

	it("leaves a fitting answer, other triggers and test runs alone", async () => {
		const rig = haRig();
		const id = rig.started(answering(OUTPUT), "return ctx.trigger.data?.n ? { n: ctx.trigger.data.n } : {}");
		await expect(call(rig, { n: 1 })).resolves.toMatchObject({ status: 200, body: { ok: true, result: { n: 1 } } });
		rig.service.trigger(id, "button");
		await rig.idle(id);
		rig.service.testRun(id, 1);
		await rig.idle(id);
		expect(fullRuns(rig.service, id).map((r) => r.ok)).toEqual([true, true, true]);
	});

	it("leaves a call without a format alone, also after a version that had one", async () => {
		const rig = haRig();
		const id = rig.started(answering(OUTPUT), "return {}");
		await expect(call(rig)).resolves.toMatchObject({ status: 409 });

		rig.approved(content(answering(), "return 1"), id);
		rig.service.start(id, 2);
		await expect(call(rig)).resolves.toMatchObject({ status: 200, body: { ok: true, result: 1 } });
	});

	it("keeps a secret of the answer out of the error, as a value and as a field name", async () => {
		const rig = haRig();
		rig.service.secrets.set("k", "s3cr3t/value~9");
		const id = rig.started({ ...answering({ type: "object", additionalProperties: { type: "number" } }), secrets: ["k"] }, 'const k = await secrets.get("k"); return { [k]: k }');
		const { body } = await call(rig);
		expect(body.error).toContain(`${PREFIX}/`);
		expect(JSON.stringify([body, fullRuns(rig.service, id)])).not.toContain("s3cr3t");
	});

	it("ends the run when the answer cannot be checked, and names only the first misfits", async () => {
		const rig = haRig();
		rig.started(answering({ type: "object", properties: { a: { $ref: "#/properties/a" } } }), "return { a: 1 }");
		await expect(call(rig)).resolves.toMatchObject({ status: 409, body: { error: expect.stringContaining(`${PREFIX}the format cannot be checked`) } });
		rig.started({ ...answering({ type: "array", items: { type: "number" } }), name: "Long" }, 'return Array(25).fill("x")');
		const { body } = await rig.get("/api/ha/applets/long/run", { wait: true });
		expect(body.error).toContain("/9 expected number, got string; and 15 more. Calling it again");
	});

	it.each(["input", "output"])("refuses a draft whose %s schema cannot be used", (side) => {
		const rig = haRig();
		for (const schema of [{ type: "object", properties: { n: 5 } }, { type: "string", pattern: "(" }, { $ref: "#/nope" }, { $ref: "#" }]) {
			const draft = () => rig.service.draft(content({ triggers: [{ kind: "call", [side]: schema }] }));
			expect(draft).toThrow(`triggers: the call's "${side}" is not a usable JSON Schema: `);
		}
	});
});
