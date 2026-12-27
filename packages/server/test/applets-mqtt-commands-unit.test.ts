/**
 * What the MQTT broker asks of the applets (src/applets/mqtt-commands.ts and the publisher that hands it over): presses,
 * inputs and calls.
 */
import { describe, expect, it, vi } from "vitest";
import { BASE, BUTTON, CALL, HOLD, HOURS, SENSOR, STATE, mqttRig, quiet, until } from "./applets-mqtt-rig.ts";
import { ADMIN, content, fullRuns, SAM } from "./applets-service-rig.ts";

describe("presses and inputs", () => {
	it("sets an input and presses a button, which starts the declared trigger", async () => {
		const rig = mqttRig();
		const id = rig.started({ triggers: [BUTTON, { kind: "input", key: "hours" }], inputs: [HOURS, { type: "text", key: "note", name: "Note", default: "" }] });
		await rig.start();
		await rig.receive(`${BASE}/bin_day/input/hours`, "4");
		await rig.idle(id);
		await rig.receive(`${BASE}/bin_day/input/note`, '{"a": "{{ None }}"}');
		await rig.receive(`${BASE}/bin_day/press/refresh`, "PRESS");
		await rig.idle(id);
		expect(fullRuns(rig.service, id).map((r) => r.trigger)).toEqual([{ kind: "button", data: { button: "refresh" } }, { kind: "input", data: { input: "hours", value: 4 } }]);
		expect(rig.json(STATE).v).toMatchObject({ number_hours: 4, text_note: '{"a": "{{ None }}"}' });
	});

	it("does not take what it should not, says so without the value, and publishes the true state again", async () => {
		const rig = mqttRig();
		const id = rig.started({ triggers: [BUTTON], inputs: [HOURS, { type: "text", key: "note", name: "Note", default: "" }, { type: "select", key: "mode", name: "Mode", default: "a", options: ["a"] }], sensors: [SENSOR] });
		await rig.start();
		const warn = quiet();
		for (const [topic, payload] of [
			["input/hours", "SECRET"],
			["input/hours", ""],
			["input/hours", "1e10"],
			["input/note", "SECRET".repeat(60)],
			["input/mode", "SECRET"],
			["input/next", "SECRET"],
			["input/nope", "SECRET"],
			["press/refresh", "SECRET"],
			["press/nope", "PRESS"],
		] as const) {
			rig.published.length = 0;
			await rig.receive(`${BASE}/bin_day/${topic}`, payload);
			expect([topic, rig.published.map((m) => m.topic)]).toEqual([topic, [STATE]]);
		}
		// Any name can be sent: nothing is published for one that is not there.
		rig.published.length = 0;
		await rig.receive(`${BASE}/nope/press/refresh`, "PRESS");
		expect(rig.published).toEqual([]);
		expect(warn).toHaveBeenCalledTimes(10);
		expect(warn.mock.calls.join()).not.toContain("SECRET");
		expect(fullRuns(rig.service, id)).toEqual([]);
		expect(rig.json(STATE).v).toMatchObject({ number_hours: 12, text_note: "", select_mode: "a" });
		warn.mockRestore();
	});

	it("drops a retained command, and every command while off", async () => {
		const rig = mqttRig();
		const id = rig.started({ triggers: [BUTTON, CALL], inputs: [HOURS] });
		await rig.start();
		await rig.receive(`${BASE}/bin_day/press/refresh`, "PRESS", true);
		await rig.receive(`${BASE}/bin_day/input/hours`, "3", true);
		await rig.receive(`${BASE}/bin_day/run`, JSON.stringify({ id: "a", input: { n: 1 } }), true);
		await rig.turn(false);
		await rig.receive(`${BASE}/bin_day/press/refresh`, "PRESS");
		await rig.call({ id: "b", input: { n: 1 } });
		expect(fullRuns(rig.service, id)).toEqual([]);
		expect([...rig.retained.keys()]).toEqual([]);
		expect(rig.service.haApplets()[0]!.entities.find((e) => e.key === "hours")!.value).toBe(12);
	});

	it("takes 30 commands a second, reads nothing for the rest, and logs only how many they were", async () => {
		const rig = mqttRig();
		rig.started({ triggers: [CALL], inputs: [HOURS] });
		await rig.start();
		const warn = quiet();
		const reads = vi.spyOn(rig.service, "haApplets");
		for (let hours = 1; hours <= 100; hours++) rig.deliver(`${BASE}/bin_day/input/hours`, String(hours));
		rig.deliver(`${BASE}/bin_day/run`, JSON.stringify({ id: "late", input: { n: 1 } }));
		expect(reads).toHaveBeenCalledTimes(30);
		reads.mockRestore();
		expect(warn).not.toHaveBeenCalled();
		expect(rig.fire(1000)).toBe(1);
		expect(warn.mock.calls).toEqual([["[mqtt] 71 commands were dropped: more than 30 in a second"]]);
		await rig.flush();
		expect(rig.json(STATE).v.number_hours).toBe(30);
		expect(rig.answer("late")).toBeUndefined();
		await rig.receive(`${BASE}/bin_day/input/hours`, "7");
		expect(rig.json(STATE).v.number_hours).toBe(7);
		warn.mockRestore();
	});

	it("refuses what would start a run while the applet is stopped, and saves no input that would", async () => {
		const rig = mqttRig();
		const id = rig.started({ triggers: [BUTTON, CALL, { kind: "input", key: "hours" }], inputs: [HOURS] });
		await rig.start();
		rig.service.stop(id);
		const warn = quiet();
		await rig.receive(`${BASE}/bin_day/press/refresh`, "PRESS");
		await rig.receive(`${BASE}/bin_day/input/hours`, "4");
		await rig.call({ id: "a", input: { n: 1 } });
		expect(rig.answer("a")).toEqual({ applet: "bin_day", ok: false, error: "the applet is stopped" });
		expect(warn.mock.calls.join()).toContain("the applet is stopped");
		expect(rig.json(STATE).v.number_hours).toBe(12);
		warn.mockRestore();
	});

	it("refuses while a version switch waits, and when the queue is full", async () => {
		const rig = mqttRig();
		const id = rig.started({ triggers: [BUTTON, CALL] }, HOLD);
		await rig.start();
		for (let i = 0; i < 11; i++) rig.service.trigger(id, "button");
		const warn = quiet();
		await rig.receive(`${BASE}/bin_day/press/refresh`, "PRESS");
		await rig.call({ id: "a", input: { n: 1 } });
		expect(rig.answer("a")?.error).toContain("dropped");
		rig.approved(content({ triggers: [BUTTON, CALL] }), id);
		rig.service.stopThenStart(id, 2)!.catch(() => undefined);
		await rig.call({ id: "b", input: { n: 1 } });
		expect(rig.answer("b")?.error).toContain("v2 starts");
		expect(warn.mock.calls.join()).toContain("dropped");
		warn.mockRestore();
		rig.service.stop(id);
		await rig.http.calls(1);
		rig.http.release();
		await rig.idle(id);
	});
});

describe("calls", () => {
	it("answers a call whose input the schema cannot be checked against", async () => {
		const rig = mqttRig();
		// The draft check takes both: neither throws for the value it tries.
		rig.started({ triggers: [{ kind: "call", input: { type: "object", allOf: [{ $ref: "#" }] } }] });
		rig.started({ name: "Deep", triggers: [{ kind: "call", input: { type: "object", properties: { c: { $ref: "#" } } } }] });
		await rig.start();
		await rig.call({ id: "a", input: {} });
		await rig.call(`{"id":"b","input":${'{"c":'.repeat(8000)}{}${"}".repeat(8000)}}`, "deep");
		for (const [id, slug] of [["a", "bin_day"], ["b", "deep"]] as const) expect(rig.answer(id, slug)).toEqual({ applet: slug, ok: false, error: expect.stringContaining("call stack") });
	});

	it("answers a call whose run was lost, and frees its place", async () => {
		const rig = mqttRig();
		const id = rig.started({ triggers: [CALL] }, HOLD);
		await rig.start();
		const warn = quiet();
		const lose = vi.spyOn(rig.service, "finishRun").mockImplementationOnce(() => {
			throw new Error("disk is full");
		});
		await rig.call({ id: "a", input: { n: 1 } });
		await rig.http.calls(1);
		rig.http.release();
		await until(() => lose.mock.calls.length === 1);
		await until(() => !(rig.service.read(id, ADMIN) as { running: boolean }).running);
		await rig.flush();
		expect(rig.answer("a")).toEqual({ applet: "bin_day", ok: false, error: "the run was lost: what it did is not known" });
		rig.fire(300_000);
		await rig.flush();
		expect(rig.answer("a")).toBeUndefined();
		warn.mockRestore();
	});

	it("forgets the calls when the switch is turned", async () => {
		const rig = mqttRig();
		const id = rig.started({ triggers: [CALL] }, HOLD);
		await rig.start();
		await rig.call({ id: "a", input: { n: 1 } });
		await rig.turn(false);
		await rig.turn(true);
		await rig.http.calls(1);
		rig.http.release();
		await rig.idle(id);
		expect(rig.published.filter((m) => m.topic.includes("/answer/"))).toEqual([]);
	});

	it("answers two calls at once each on its own topic, and clears an answer after 5 minutes", async () => {
		const rig = mqttRig();
		const id = rig.started({ triggers: [CALL] }, `${HOLD}; return ctx.trigger.data.n * 2`);
		await rig.start();
		await rig.call({ id: "first", input: { n: 1 } });
		await rig.call({ id: "second", input: { n: 2 } });
		const warn = quiet();
		// Its answer is still to come: it is not run twice.
		await rig.call({ id: "first", input: { n: 9 } });
		expect(rig.answer("first")).toBeUndefined();
		for (let run = 1; run <= 2; run++) {
			await rig.http.calls(1);
			rig.http.release();
			await until(() => fullRuns(rig.service, id).filter((r) => r.ok !== undefined).length === run);
		}
		await rig.flush();
		expect(rig.answer("first")).toEqual({ applet: "bin_day", run_id: 1, ok: true, result: 2 });
		expect(rig.answer("second")).toEqual({ applet: "bin_day", run_id: 2, ok: true, result: 4 });
		await rig.call({ id: "first", input: { n: 9 } });
		expect(warn).toHaveBeenCalledTimes(2);
		expect(fullRuns(rig.service, id)).toHaveLength(2);
		expect(rig.fire(300_000)).toBe(2);
		await rig.flush();
		expect(rig.answer("first")).toBeUndefined();
		expect(rig.answer("second")).toBeUndefined();
		warn.mockRestore();
	});

	it("answers each refused call with the reason, and a call without a good id not at all", async () => {
		const rig = mqttRig();
		rig.started({ triggers: [CALL] });
		rig.started({ name: "Quiet" });
		await rig.start();
		const warn = quiet();
		for (const [request, slug, error] of [
			[{ id: "a", input: {} }, "bin_day", /^input: \/n missing/],
			[{ id: "b", input: 3 }, "bin_day", /the request is/],
			[{ id: "c" }, "nope", /no such applet/],
			[{ id: "d" }, "quiet", /no call trigger/],
			[{ id: "e", input: { n: 1, more: "x".repeat(70_000) } }, "bin_day", /too large/],
		] as const) {
			await rig.call(request, slug);
			expect(rig.answer(request.id, slug)).toEqual({ applet: slug, ok: false, error: expect.stringMatching(error) });
		}
		rig.published.length = 0;
		for (const request of ["SECRET{", "", "null", "[1]", { input: {} }, { id: "no/slash" }, { id: "x".repeat(65) }, { id: 5 }, `{"id":"f","input":{"s":"${"SECRET".repeat(200_000)}"}}`]) await rig.call(request);
		expect(rig.published).toEqual([]);
		expect(warn.mock.calls.join()).not.toContain("SECRET");
		expect(fullRuns(rig.service, 1)).toEqual([]);
		warn.mockRestore();
	});

	it("keeps no more than 200 calls open", async () => {
		const rig = mqttRig();
		rig.started({ triggers: [CALL] });
		await rig.start();
		const warn = quiet();
		const [run] = [...rig.home.subscriptions].filter(([, filter]) => filter === `${BASE}/#`);
		// No more than are taken in each second.
		for (let i = 0; i < 300; i++) {
			rig.home.ha.events.deliver(run![0], { topic: `${BASE}/nope/run`, payload: `{"id":"n${i}"}`, retain: false });
			if (i % 30 === 29) rig.fire(1000);
		}
		await rig.flush();
		expect([...rig.retained.keys()].filter((t) => t.includes("/answer/"))).toHaveLength(200);
		warn.mockRestore();
	});

	it("answers a call whose run failed, was cancelled or could not begin", async () => {
		const rig = mqttRig();
		const id = rig.started({ triggers: [CALL] }, `${HOLD}; throw new Error("no")`);
		await rig.start();
		await rig.call({ id: "failing", input: { n: 0 } });
		await rig.call({ id: "queued", input: { n: 1 } });
		rig.service.stop(id);
		await rig.flush();
		expect(rig.answer("queued")).toEqual({ applet: "bin_day", ok: false, error: "the run did not begin" });
		await rig.http.calls(1);
		rig.http.release();
		await rig.idle(id);
		expect(rig.answer("failing")).toMatchObject({ run_id: 1, ok: false, error: expect.stringContaining("no") });
		rig.service.start(id, 1);
		vi.spyOn(rig.service, "beginRun").mockImplementation(() => {
			throw new Error("disk full");
		});
		const warn = quiet();
		await rig.call({ id: "unrecorded", input: { n: 1 } });
		expect(rig.answer("unrecorded")).toEqual({ applet: "bin_day", ok: false, error: "the run did not begin" });
		warn.mockRestore();
	});
});

describe("the declared answer format of an automation call", () => {
	const OUTPUT = { type: "object", properties: { n: { type: "number" } }, required: ["n"] };
	const answering = (output?: object) => ({ triggers: [{ kind: "call", ...(output === undefined ? {} : { output }) }, BUTTON] });
	const PREFIX = "The applet did its work, but its answer does not fit the declared format: ";

	it.each([
		["a wrong type", 'return { n: "seven" }', "/n expected number, got string"],
		["a missing field", "return {}", "/n missing"],
		["no return", 'await store.set("done", 1)', "value expected object, got null"],
	])("fails the call for %s", async (_what, body, wrong) => {
		const rig = mqttRig();
		const id = rig.started(answering(OUTPUT), body);
		await rig.start();
		await rig.call({ id: "a" });
		await rig.idle(id);
		expect(rig.answer("a")).toEqual({ applet: "bin_day", run_id: 1, ok: false, error: `${PREFIX}${wrong}. Calling it again does the work again.`, result: null });
	});

	it("says the same in the answer and the run, which keeps its steps and log and ran the people's parts", async () => {
		const rig = mqttRig();
		const id = rig.started({ ...answering(OUTPUT), personalFields: [{ type: "text", key: "station", name: "Station" }] }, 'await step("Work", () => log("worked")); return { n: "seven" }', 'return "for " + person.name');
		await rig.start();
		await rig.call({ id: "a" });
		await rig.idle(id);
		const { error } = rig.answer("a")!;
		expect(error).toContain(PREFIX);
		expect(fullRuns(rig.service, id)[0]).toMatchObject({ ok: false, error, value: null, steps: [{ name: "Work", status: "ok" }], log: ["worked"], parts: [{ ok: true }, { ok: true }] });
		expect(rig.service.read(id, SAM)).toMatchObject({ result: { value: "for Sam" } });
	});

	it("leaves a fitting answer, other triggers and test runs alone", async () => {
		const rig = mqttRig();
		const id = rig.started(answering(OUTPUT), "return ctx.trigger.data?.n ? { n: ctx.trigger.data.n } : {}");
		await rig.start();
		await rig.call({ id: "a", input: { n: 1 } });
		await rig.idle(id);
		expect(rig.answer("a")).toMatchObject({ ok: true, result: { n: 1 } });
		rig.service.trigger(id, "button");
		await rig.idle(id);
		rig.service.testRun(id, 1);
		await rig.idle(id);
		expect(fullRuns(rig.service, id).map((r) => r.ok)).toEqual([true, true, true]);
	});

	it("leaves a call without a format alone, also after a version that had one", async () => {
		const rig = mqttRig();
		const id = rig.started(answering(OUTPUT), "return {}");
		await rig.start();
		await rig.call({ id: "a" });
		await rig.idle(id);
		expect(rig.answer("a")).toMatchObject({ ok: false });
		rig.approved(content(answering(), "return 1"), id);
		rig.service.start(id, 2);
		await rig.call({ id: "b" });
		await rig.idle(id);
		expect(rig.answer("b")).toMatchObject({ ok: true, result: 1 });
	});

	it("keeps a secret of the answer out of the error, as a value and as a field name", async () => {
		const rig = mqttRig();
		rig.service.secrets.set("k", "s3cr3t/value~9");
		const id = rig.started({ ...answering({ type: "object", additionalProperties: { type: "number" } }), secrets: ["k"] }, 'const k = await secrets.get("k"); return { [k]: k }');
		await rig.start();
		await rig.call({ id: "a" });
		await rig.idle(id);
		expect(rig.answer("a")!.error).toContain(`${PREFIX}/`);
		expect(JSON.stringify([rig.published, fullRuns(rig.service, id)])).not.toContain("s3cr3t");
	});

	it("ends the run when the answer cannot be checked, and names only the first misfits", async () => {
		const rig = mqttRig();
		const cyclic = rig.started(answering({ type: "object", properties: { a: { $ref: "#/properties/a" } } }), "return { a: 1 }");
		const long = rig.started({ ...answering({ type: "array", items: { type: "number" } }), name: "Long" }, 'return Array(25).fill("x")');
		await rig.start();
		await rig.call({ id: "a" });
		await rig.idle(cyclic);
		expect(rig.answer("a")!.error).toContain(`${PREFIX}the format cannot be checked`);
		await rig.call({ id: "b" }, "long");
		await rig.idle(long);
		expect(rig.answer("b", "long")!.error).toContain("/9 expected number, got string; and 15 more. Calling it again");
	});

	it.each(["input", "output"])("gives up on an %s check that takes too long", async (side) => {
		const rig = mqttRig();
		const schema = { type: "object", properties: { t: { type: "string", pattern: "^(a+)+$" } } };
		const bad = `${"a".repeat(27)}!`;
		const id = rig.started({ triggers: [{ kind: "call", [side]: schema }] }, side === "input" ? "return 1" : "return { t: ctx.trigger.data.t }");
		await rig.start();
		await rig.call({ id: "a", input: { t: "aaa" } });
		await rig.idle(id);
		expect(rig.answer("a")).toMatchObject({ ok: true });
		await rig.call({ id: "b", input: { t: bad } });
		await rig.idle(id);
		expect(rig.answer("b")).toMatchObject({ ok: false, error: expect.stringContaining("could not be checked in time; its `pattern` is the likely reason") });
		// A refused input starts no run; an answer is checked after its run.
		expect(fullRuns(rig.service, id)).toHaveLength(side === "input" ? 1 : 2);
	});

	it.each(["input", "output"])("refuses a draft whose %s schema cannot be used", (side) => {
		const rig = mqttRig();
		for (const schema of [{ type: "object", properties: { n: 5 } }, { type: "string", pattern: "(" }, { $ref: "#/nope" }, { $ref: "#" }]) {
			const draft = () => rig.service.draft(content({ triggers: [{ kind: "call", [side]: schema }] }));
			expect(draft).toThrow(`triggers: the call's "${side}" is not a usable JSON Schema: `);
		}
	});
});
