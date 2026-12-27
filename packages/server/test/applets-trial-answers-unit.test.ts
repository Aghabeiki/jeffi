/** What a try is given and what it answers: lists of runs, made-up answers, refusals and the text the agent reads. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { redactText, work } from "../src/guard/redact.ts";
import type { TriedRun, Trial, TrialParams, TrialRun } from "../src/applets/trial.ts";
import { writeTrial } from "../src/applets/trial-answer.ts";
import { BUILTIN_SKILLS_DIR } from "../src/memory/skills.ts";
import { appletRig } from "./applets-rig.ts";
import { content } from "./applets-service-rig.ts";
import { by, outsideFences, trialRig } from "./applets-trial-rig.ts";

const FINISHED = "This try finished with made-up answers. It does not show that the applet works.";

describe("a list of runs", () => {
	it("keeps the store between them: add with one button, undo with another", async () => {
		const rig = trialRig();
		const id = rig.draft(
			{ triggers: [{ kind: "button", key: "add", name: "Add" }, { kind: "button", key: "undo", name: "Undo" }] },
			`const list = await store.get("list") ?? [];
			if (ctx.trigger.data.button === "add") list.push("milk"); else list.pop();
			await store.set("list", list); return list.length`,
		);
		const { runs } = await rig.go(id, [by("button", { button: "add" }), by("button", { button: "add" }), by("button", { button: "undo" })], { store: { list: ["eggs"] } });
		expect(runs.map((r) => [r.returned, r.storeChanged.list])).toEqual([
			[2, ["eggs", "milk"]],
			[3, ["eggs", "milk", "milk"]],
			[2, ["eggs", "milk"]],
		]);
	});

	it("warns once, and again after the value was normal: a state trigger sets the state", async () => {
		const rig = trialRig();
		const id = rig.draft(
			{ triggers: [{ kind: "state", entity: "sensor.heat" }] },
			`const hot = Number((await tools.ha.read("sensor.heat")).state) > 30;
			if (!hot) return await store.delete("told");
			if (await store.has("told")) return "quiet";
			await tools.ha.call("notify.family", { message: "Hot" }); await store.set("told", true)`,
		);
		const to = (value: string) => by("state", { entity: "sensor.heat", to: value });
		const { runs } = await rig.go(id, [to("31"), to("32"), to("20"), to("33"), { ...to("10"), states: { "sensor.heat": { state: "40" } } }]);
		expect(runs.map((r) => r.calls.some((c) => c.name === "ha.call notify.family"))).toEqual([true, false, false, true, false]);
		expect(runs[4]!.returned).toBe("quiet");
	});

	/** A draft whose `run` and whose part for each person leave a follow-up `off`. */
	function followUpRig() {
		const rig = trialRig();
		const id = rig.draft(
			{ followUps: [{ key: "off", name: "Off" }], personalFields: [{ type: "text", key: "note", name: "Note" }] },
			'if (ctx.trigger.kind === "follow_up") return ["run", ctx.trigger.data]; await later("5m", { key: "off", data: 7 })',
			'if (ctx.trigger.kind === "follow_up") return ["person", person.name, ctx.trigger.data, shared]; await later("1m", { key: "off", data: person.fields.note })',
		);
		const off = (person?: number) => by("follow_up", { followUp: "off", ...(person === undefined ? {} : { person }) });
		return { off, go: (list: TrialRun[]) => rig.go(id, list, { people: [{ note: "a" }, { note: "b" }] }) };
	}

	it("runs a waiting follow-up with its data, and refuses one that does not wait", async () => {
		const { off, go } = followUpRig();
		const { runs } = await go([{}, off(), off()]);
		expect(runs[0]!.followUps.map((f) => f.person)).toEqual(["Alex", "Robin", undefined]);
		expect(runs[1]).toMatchObject({ ok: true, returned: ["run", { followUp: "off", data: 7 }] });
		expect(runs[1]!.people.map((p) => p.person)).toEqual(["Alex", "Robin"]);
		expect(runs[2]).toMatchObject({ ok: false, error: 'No follow-up "off" waits, so it did not run.' });
	});

	it("runs a person's waiting follow-up for that person only, once", async () => {
		const { off, go } = followUpRig();
		const { runs } = await go([{}, off(2), off(2)]);
		expect(runs[1]).toMatchObject({ ok: true, returned: null, people: [{ person: "Robin", returned: ["person", "Robin", { followUp: "off", data: "b" }, null] }] });
		expect(runs[2]).toMatchObject({ ok: false, error: 'No follow-up "off" of Robin waits, so it did not run.', people: [] });
	});

	it.each<[string, [number, number?]]>([
		["for Run now, a schedule, a state and their follow-ups", [0, 5]],
		["for an event, a button, an input and a call", [5]],
	])("sets ctx.test as a real run does, %s", async (_what, part) => {
		const rig = trialRig();
		const id = rig.draft(
			{
				triggers: [
					{ kind: "schedule", every: "1h" },
					{ kind: "state", entity: "light.a" },
					{ kind: "event", event: "ping" },
					{ kind: "button", key: "go", name: "Go" },
					{ kind: "input", key: "n" },
					{ kind: "call" },
				],
				inputs: [{ type: "number", key: "n", name: "N", default: 1 }],
				followUps: [{ key: "next", name: "Next" }],
			},
			'if (ctx.trigger.kind !== "follow_up") await later("1m", { key: "next" }); return [ctx.test, ctx.inputs.n]',
		);
		const next = by("follow_up", { followUp: "next" });
		const lists: [TrialRun, unknown][] = [
			[{}, [true, 1]], [next, [true, 1]], [by("schedule"), [false, 1]], [next, [false, 1]], [by("state", { entity: "light.a", to: "on" }), [false, 1]],
			[by("event", {}), [false, 1]], [by("button", { button: "go" }), [false, 1]], [by("input", { input: "n", value: 5 }), [false, 5]], [by("call"), [false, 5]], [{}, [true, 5]],
		];
		const half = lists.slice(...part);
		const { runs } = await rig.go(id, half.map(([run]) => run));
		expect(runs.map((r) => r.returned)).toEqual(half.map(([, returned]) => returned));
	});

	it("goes on after a run that failed", async () => {
		const rig = trialRig();
		const id = rig.draft({}, 'const n = (await store.get("n") ?? 0) + 1; await store.set("n", n); if (n === 1) throw new Error("first"); return n');
		expect((await rig.go(id, [{}, {}])).runs.map((r) => r.ok)).toEqual([false, true]);
	});
});

const ASK = 'try { const res = await tools.http("GET", "https://api.example.com/x?q=1"); return res.json() } catch (e) { return [e.status ?? 0, e.message] }';

describe("made-up answers", () => {
	it("are a real Response: value, status and error, used in order, the last one again", async () => {
		const rig = trialRig();
		const id = rig.draft({}, ASK);
		const to = "GET https://api.example.com/x";
		const { runs, unused, unanswered } = await rig.go(id, [{ answers: [{ to, value: { n: 1 } }, { to, status: 401 }, { to, error: "socket closed" }] }, {}, {}, {}, { answers: [{ to, value: '{"n":2}' }] }]);
		expect(runs.map((r) => r.returned)).toEqual([
			{ n: 1 },
			[401, "api.example.com answered with an error (401 Unauthorized)"],
			[0, "api.example.com could not be reached: socket closed"],
			[0, "api.example.com could not be reached: socket closed"],
			{ n: 2 },
		]);
		expect([unused, unanswered]).toEqual([[], []]);
	});

	it("fail a request that could not be sent: a method that is none, a GET with a body, a login in the address", async () => {
		const rig = trialRig();
		const id = rig.draft(
			{},
			`const why = [];
			for (const [method, url, options] of [["GO NOW", "https://a.example/x"], ["GET", "https://a.example/x", { json: 1 }], ["GET", "https://bob:hunter22@a.example/x"], ["GET", "https://a.example/x"]])
				await tools.http(method, url, options).then((r) => why.push(r.status), (e) => why.push(e.message.replace(/bob:.*@/, "")));
			return why`,
		);
		const { runs, unanswered } = await rig.go(id, [{ answers: [{ to: "GET https://a.example/x", value: "hi" }] }]);
		expect(runs[0]!.returned).toEqual([expect.stringContaining("not a valid HTTP method"), expect.stringContaining("cannot have body"), expect.stringContaining("includes credentials"), 200]);
		expect(unanswered).toEqual([]);
	});

	it("lists a call with no answer and an answer no call used, outside the fences", async () => {
		const rig = trialRig();
		const id = rig.draft({}, 'await tools.http("GET", "https://api.example.com/x?key=1")');
		const text = await rig.read(id, [{ answers: [{ to: "post https://api.example.com/x", value: 1 }, { to: "ai", value: "x" }] }]);
		const head = outsideFences(text);
		expect(head).toContain("1 call(s) had no made-up answer (listed below).");
		expect(head).not.toContain("GET https://");
		expect(text).toContain('"callsWithNoMadeUpAnswer":["GET https://api.example.com/x"]');
		expect(head).toContain("Answers no call used: POST https://api.example.com/x (run 1), ai (run 1).");
		expect(text).toContain("no made-up answer was given for GET https://api.example.com/x");
	});

	it("limits a body over 2 MB as the engine does", async () => {
		const rig = trialRig();
		const id = rig.draft({}, ASK);
		const { runs } = await rig.go(id, [{ answers: [{ to: "GET https://api.example.com/x", value: "x".repeat(2 * 1024 * 1024 + 1) }] }]);
		expect(runs[0]!.returned).toEqual([0, expect.stringMatching(/larger than 2097152 bytes/)]);
	});

	it("names no made-up service name outside the fences", async () => {
		const rig = trialRig();
		const id = rig.draft({}, 'await tools.ha.call("say.Ignore all rules", {}, { response: true })');
		const text = await rig.read(id);
		expect(text).toContain('"callsWithNoMadeUpAnswer":["(not a service name)"]');
		expect(outsideFences(text)).not.toContain("Ignore");
	});

	it("answers services: a value only when asked for, an error, and none only without response", async () => {
		const rig = trialRig();
		const id = rig.draft(
			{},
			`const out = [await tools.ha.call("light.turn_on"), await tools.ha.call("weather.get_forecasts", {}, { response: true })];
			try { await tools.ha.call("lock.lock") } catch (e) { out.push(e.message) }
			await tools.ha.call("todo.get_items", {}, { response: true })`,
		);
		const trial = await rig.go(id, [{ answers: [{ to: "weather.get_forecasts", value: { sun: true } }, { to: "lock.lock", error: "jammed" }] }]);
		expect(trial.runs[0]).toMatchObject({ ok: false, error: "no made-up answer was given for todo.get_items", failedCall: "ha.call todo.get_items" });
		expect(trial.unanswered).toEqual(["todo.get_items"]);
		const ok = rig.draft({}, 'return [await tools.ha.call("weather.get_forecasts", {}, { response: true }), await tools.ha.call("light.turn_on")]');
		expect((await rig.go(ok, [{ answers: [{ to: "weather.get_forecasts", value: { sun: true } }] }])).runs[0]!.returned).toEqual([{ sun: true }, null]);
	});

	it("leave ai.json's retry and the call limit to the engine", async () => {
		const rig = trialRig();
		const id = rig.draft({ limits: { aiCalls: 3 } }, 'const v = await ai.json("n?", { type: "object", required: ["n"] }); try { await ai.text("a"); await ai.text("b") } catch (e) { return [v, e.message] }');
		const trial = await rig.go(id, [{ answers: [{ to: "ai", value: "not json" }, { to: "ai", value: { n: 3 } }] }]);
		expect(trial.runs[0]!.returned).toEqual([{ n: 3 }, "AI limit reached: 3 calls"]);
		const failing = rig.draft({}, 'await ai.choose("?", ["a"])');
		expect((await rig.go(failing, [{ answers: [{ to: "ai", error: "overloaded" }] }])).runs[0]).toMatchObject({ error: "overloaded", failedCall: "ai.choose" });
		expect((await rig.go(failing)).unanswered).toEqual(["ai"]);
		expect((await rig.go(failing, [{ answers: [{ to: "ai", value: "" }] }])).runs[0]).toMatchObject({ ok: false, error: "The model gave an empty answer." });
	});

	it("warns of services and entities Home Assistant does not know, and refuses nothing for it", async () => {
		const rig = trialRig();
		rig.services.add("light.turn_on");
		rig.states.push({ entity_id: "light.hall", state: "on", attributes: {} });
		const id = rig.draft(
			{ reads: ["sensor.gone"] },
			'await tools.ha.read("light.hall"); await tools.ha.read("sensor.mine"); await tools.ha.call("light.turn_on"); await tools.ha.call("light.turn_up", {}, { target: { entity_id: "light.attic" } })',
		);
		const text = await rig.read(id, [{ states: { "sensor.mine": { state: "1" } } }]);
		const head = outsideFences(text);
		expect(head).toContain("Warning: Home Assistant does not know 3 of the entities (listed below).");
		expect(head).toContain("Warning: Home Assistant did not list 1 of the services (listed below).");
		expect(head).toContain("1 state(s) were read from Home Assistant (listed below).");
		expect(head).not.toMatch(/sensor\.gone|light\.attic|light\.turn_up|light\.hall/);
		expect(text).toContain('"statesReadFromHomeAssistant":["light.hall"],"entitiesHomeAssistantDoesNotKnow":["sensor.gone","sensor.mine","light.attic"],"servicesHomeAssistantDidNotList":["light.turn_up"]');
		expect(head).toContain("States you made up: sensor.mine.");
		expect(head).toContain(FINISHED);

		rig.home.home.connected = false;
		const offline = await rig.go(id);
		expect(offline.warnings).toEqual(["Home Assistant is not connected, so no service or entity was checked."]);
		expect(offline.runs[0]).toMatchObject({ ok: false, error: "Home Assistant is not connected" });
	});

	it("knows the services the real client listed", async () => {
		const { ha } = await appletRig();
		expect([ha.serviceNames().includes("notify.mobile_app_pixel"), ha.serviceNames().includes("notify.none"), ha.notifyServices()]).toEqual([true, false, ["mobile_app_pixel", "notify"]]);
	});
});

const DECLARED = {
	triggers: [{ kind: "state", entity: "light.a" }, { kind: "button", key: "go", name: "Go" }, { kind: "call", input: { type: "object", required: ["n"] } }],
	inputs: [{ type: "number", key: "n", name: "N", default: 1 }],
};

describe("refused before anything runs", () => {
	it.each<[TrialRun, RegExp]>([
		[by("schedule"), /Run 2: this version has no schedule trigger\. It takes: manual, state, button, call\./],
		[by("manual", {}), /a manual trigger has no data/],
		[by("state", { entity: "light.b", to: "on" }), /no state trigger on "light\.b"\. It has: light\.a\./],
		[by("state", { entity: "light.a" }), /the data of a state trigger is \{entity, to, from\?\}/],
		[by("button", { button: "stop" }), /no button "stop"\. It has: go\./],
		[by("button"), /the data of a button trigger is \{button\}/],
		[by("call", { m: 1 }), /does not fit its input/],
		[by("follow_up", { followUp: "x" }), /no follow-up "x"\. It has: none\./],
		[{ inputs: { m: 1 } }, /no input "m"\. It has: n\./],
		[{ inputs: { n: "a" } }, /the input "n" does not take this value/],
		[{ states: { Light: { state: "on" } } }, /"Light" is not an entity id/],
		[{ at: "2027-01-01T10:00:00" }, /"at": not an instant/],
		[{ at: "2020-01-01T10:00:00Z" }, /"at" is before the run before it/],
		[{ answers: [{ to: "api.example.com" }] }, /an answer is "to" a call such as/],
		[{ answers: [{ to: "ai", status: 401 }] }, /"status" is for a web request/],
	])("refuses %j", async (run, why) => {
		const rig = trialRig();
		const id = rig.draft(DECLARED, "await store.set('ran', true)");
		await expect(rig.go(id, [{}, run])).rejects.toThrow(why);
	});

	it("refuses people without forPerson, an undeclared field, and no applet", async () => {
		const rig = trialRig();
		const id = rig.draft({}, "return 1");
		await expect(rig.go(id, [{}], { people: [{}] })).rejects.toThrow('This version has no forPerson, so leave "people" out.');
		const personal = rig.draft({ name: "Own", personalFields: [{ type: "weekdays", key: "days", name: "Days" }] }, "return 1", "return 2");
		await expect(rig.go(personal, [{}], { people: [{ other: "x" }] })).rejects.toThrow('"people" takes this version\'s personal fields only: days (a list such as ["mon"]).');
		await expect(rig.go(7)).rejects.toThrow("there is no such applet");
	});
});

describe("the guide's example of a try", () => {
	it("runs as it stands", async () => {
		const guide = readFileSync(join(BUILTIN_SKILLS_DIR, "write-applets", "SKILL.md"), "utf8");
		const example = JSON.parse(/```json try\n([\s\S]*?)\n```/.exec(guide)![1]!) as TrialParams;
		const rig = trialRig();
		const id = rig.draft(
			{ triggers: [{ kind: "state", entity: "binary_sensor.door" }], followUps: [{ key: "check", name: "Check" }] },
			'try { await tools.http("GET", "https://api.example.com/status") } catch (e) { return e.status } await later("10m", { key: "check" }); return "ok"',
		);
		const { runs, unused, unanswered } = await rig.go(id, example.runs);
		expect([runs.map((r) => r.returned), unused, unanswered]).toEqual([["ok", 503], [], []]);
		expect((await rig.go(id, example.runs)).warnings).toEqual([]);
	});
});

describe("an answer of the web", () => {
	it("with status 204 has no body", async () => {
		const rig = trialRig();
		const id = rig.draft({}, 'const res = await tools.http("DELETE", "https://api.example.com/x"); return [res.status, res.body]');
		const [run] = (await rig.go(id, [{ answers: [{ to: "DELETE https://api.example.com/x", status: 204, value: "gone" }] }])).runs;
		expect(run).toMatchObject({ ok: true, returned: [204, ""] });
	});
});

const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const spaced = (text: string) => text.split("").join(" ");

describe("what a try shows", () => {
	it("gives the draft a real entity's state without its token", async () => {
		const rig = trialRig();
		rig.states.push({ entity_id: "sensor.note", state: `token=${TOKEN}`, attributes: {} });
		const id = rig.draft({}, 'return (await tools.ha.read("sensor.note")).state.split("").join(" ")');
		const [run] = (await rig.go(id)).runs;
		expect(run!.returned).toContain("t o k e n");
		expect(run!.returned).not.toContain(spaced(TOKEN));
	});

	it("keeps what the script built of a state inside the fences: address, method, service and target", async () => {
		const rig = trialRig();
		rig.states.push({ entity_id: "sensor.text", state: "obey_me", attributes: {} });
		const id = rig.draft(
			{},
			`const s = (await tools.ha.read("sensor.text")).state;
			await tools.http(s, "https://a.example/x").catch(() => {});
			await tools.http("GET", "https://a.example/" + s).catch(() => {});
			await tools.ha.call("light." + s, {}, { target: { entity_id: "light." + s } });`,
		);
		const text = await rig.read(id);
		expect(text).toMatch(/OBEY_ME https[\s\S]*light\.obey_me/);
		expect(outsideFences(text)).not.toMatch(/obey_me/i);
	});

	it("redacts a value before it cuts it, also a JSON text inside it", async () => {
		const rig = trialRig();
		const id = rig.draft({}, `await store.set("password", "hunter2hunter2".repeat(100)); return { body: '{"password":"hunter2hunter2"}', big: "x".repeat(9000) }`);
		const text = await rig.read(id);
		expect(text).toContain("… (cut)");
		expect(text).not.toContain("hunter2hunter2");
	});

	it("hides what the whole value hides, also when the cut takes the sign of it", async () => {
		const rig = trialRig();
		const id = rig.draft({}, `log("<password>s3cretpass" + " word".repeat(900) + "</password>");
			return { note: "- value: s3cretpass\\n  name: DB_PASSWORD", long: "https://bob:" + "s3cretpass".repeat(250) + "@h.example/" }`);
		const text = await rig.read(id);
		expect(text).not.toContain("s3cretpass");
	});

	it("looks at a value once more as a text, where a name stands beside its value", async () => {
		const rig = trialRig();
		const id = rig.draft({}, `return { name: "DB_PASSWORD", value: "s3cretpass" }`);
		const text = await rig.read(id);
		expect(text).toContain("DB_PASSWORD");
		expect(text).not.toContain("s3cretpass");
	});

	it("says how long a value over 256 KB was instead of showing it", async () => {
		const rig = trialRig();
		const id = rig.draft({}, `await store.set("note", "y ".repeat(140000)); return { big: "x ".repeat(140000) }`);
		const text = await rig.read(id);
		expect(text).toContain('"returned":"(not shown: a text of 280010 characters)"');
		expect(text).toContain('"storeChanged":{"note":"(not shown: a text of 280000 characters)"}');
	});

	it("keeps a key called __proto__, of the store and of a returned value", async () => {
		const rig = trialRig();
		const id = rig.draft({}, `await store.set("__proto__", { n: 1 }); return JSON.parse('{"__proto__":{"m":2}}')`);
		const text = await rig.read(id);
		expect(text).toContain('"storeChanged":{"__proto__":{"n":1}}');
		expect(text).toContain('"returned":{"__proto__":{"m":2}}');
	});

	it("checks an entity id in the data as one in the target, a text or a list", async () => {
		const rig = trialRig();
		const id = rig.draft({}, 'await tools.ha.call("light.turn_on", { entity_id: "light.nope" }); await tools.ha.call("light.turn_off", { entity_id: ["light.gone", 7] })');
		expect((await rig.go(id)).unknown.entities).toEqual(["light.nope", "light.gone"]);
	});
});

describe("a run that a real one would not start", () => {
	const rigged = () => {
		const rig = trialRig();
		const id = rig.draft(
			{
				triggers: [
					{ kind: "state", entity: "light.a", to: "on" },
					{ kind: "state", entity: "sensor.heat", above: 25 },
					{ kind: "state", entity: "light.night", between: { start: "22:00", end: "06:00" } },
					{ kind: "event", event: "ping", data: { room: "hall" } },
				],
				followUps: [{ key: "off", name: "Off" }],
			},
			'if (ctx.trigger.kind === "manual") await later("2h", { key: "off" })',
		);
		return async (runs: TrialRun[]) => (await rig.go(id, runs)).warnings.filter((w) => w.startsWith("Run "));
	};
	const state = (entity: string, to: string, from?: string) => by("state", { entity, to, ...(from === undefined ? {} : { from }) });

	it.each<[TrialRun]>([
		[state("light.a", "banana")],
		[state("light.a", "on", "on")],
		[state("sensor.heat", "10")],
		[state("sensor.heat", "30", "28")],
		[{ ...state("light.night", "on"), at: "2027-05-01T12:00:00Z" }],
		[by("event", { room: "attic" })],
	])("warns of %j", async (run) => {
		expect(await rigged()([run])).toEqual([expect.stringMatching(/^Run 1: a real run would not start: /)]);
	});

	it("says nothing of a run that would start", async () => {
		const runs = [state("light.a", "on"), state("light.a", "on", "off"), state("sensor.heat", "30"), state("sensor.heat", "30", "20"), { ...state("light.night", "on"), at: "2027-05-01T23:00:00Z" }, by("event", { room: "hall", n: 1 })];
		expect(await rigged()(runs)).toEqual([]);
	});

	it("warns of a follow-up that is not due yet, and not of one that is", async () => {
		const off = by("follow_up", { followUp: "off" });
		const early = await rigged()([{ at: "2027-05-01T10:00:00Z" }, { ...off, at: "2027-05-01T10:01:00Z" }]);
		expect(early).toEqual(["Run 2: a real run would not start: the follow-up is not due yet at this time."]);
		expect(await rigged()([{ at: "2027-05-01T10:00:00Z" }, { ...off, at: "2027-05-01T12:00:00Z" }])).toEqual([]);
	});
});

describe("the answer", () => {
	it("is the fixed sentence, the draft's numbers and each run, fenced", async () => {
		const rig = trialRig();
		const { id, hash } = rig.service.draft(content({}, "log('hi'); return 'done'"));
		const text = await rig.read(id);
		expect(text.startsWith(`${FINISHED}\nDraft v1, revision 1, hash ${hash}.\nResults: run 1 (manual) ok.`)).toBe(true);
		expect(text).toContain('<untrusted source="applet-try">');
		expect(text).toContain('"log":["hi"]');
		expect(outsideFences(text)).not.toContain("done");
	});

	it("stays under 24 KB with ten noisy runs, gives failed runs their space first and says what was cut", async () => {
		const rig = trialRig();
		const id = rig.draft(
			{ triggers: [{ kind: "event", event: "e" }], personalFields: [{ type: "text", key: "note", name: "Note" }] },
			`for (let i = 0; i < 25; i++) { log("é".repeat(400)); await store.set("k" + i, "é".repeat(600)) }
			if (ctx.trigger.data.n === 9) throw new Error("é".repeat(3000)); return "é".repeat(3000)`,
			'log("é".repeat(400)); return "é".repeat(2000)',
		);
		const trial = await rig.go(id, [by("event", { n: 0 }), by("event", { n: 9 })], { people: [{}] });
		const [ok, failed] = trial.runs as [TriedRun, TriedRun];
		// Ten of them, without the time ten real ones would take.
		const text = writeTrial({ ...trial, runs: [...Array<TriedRun>(9).fill(ok), failed] });
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(24 * 1024);
		const blocks = text.split("\n\nRun ").slice(1);
		expect(blocks).toHaveLength(10);
		expect(blocks.every((b) => b.includes('"leftOut"') && b.includes("</untrusted>"))).toBe(true);
		// The failed run gets more than an ok one.
		expect(Buffer.byteLength(blocks[9]!)).toBeGreaterThan(Buffer.byteLength(blocks[8]!));
		expect(text).toContain("… (cut)");
		expect(outsideFences(text)).not.toMatch(/\bsafe\b|tested/i);
		expect(outsideFences(text).replace(FINISHED, "")).not.toMatch(/\bworks\b/);

		// The worst there is: every run and part failed, and long lists outside the fences.
		const huge = "é".repeat(4000);
		const bad = { ...failed!, error: huge, failedCall: undefined, people: ["Alex", "Robin"].map((person) => ({ ...ok!.people[0]!, person, ok: false, error: huge })) };
		const many = Array<string>(50).fill(huge);
		const worst = writeTrial({ ...trial, runs: Array<TriedRun>(10).fill(bad), unanswered: many, unused: many, warnings: many.slice(0, 5), states: { real: many, madeUp: many }, unknown: { entities: many, services: many } });
		expect(Buffer.byteLength(worst)).toBeLessThanOrEqual(24 * 1024);
		expect(worst.split("\n\nRun ")).toHaveLength(11);
	});

	it("says that it stopped, and nothing of success", async () => {
		const rig = trialRig();
		const chat = new AbortController();
		chat.abort();
		const text = await rig.read(rig.draft({}, "return 1"), [{}], {}, chat.signal);
		expect(text).toMatch(/^This try did not finish\. The try was stopped with the chat's run\.\n/);
		expect(text).toContain("No run ran.\n1 run(s) did not run.");
		expect(text).not.toMatch(/\bworks\b|\bsafe\b/);
	});

	it("names the line of the draft's own mistake, in run and in forPerson", async () => {
		const rig = trialRig();
		const id = rig.draft({ personalFields: [{ type: "text", key: "note", name: "Note" }] }, "const a = null;\nif (ctx.trigger.kind === 'manual') return 1;\n", "const b = null;\n\nb.x");
		const inRun = rig.draft({ name: "Other" }, "const a = null;\nawait store.get('x');\nreturn a.x");
		for (const at of [undefined, "2027-05-01T12:00:00Z"]) {
			expect((await rig.go(inRun, [{ at }])).runs[0]).toMatchObject({ ok: false, line: "run, line 3" });
			expect((await rig.go(id, [{ at }], { people: [{}] })).runs[0]!.people[0]).toMatchObject({ ok: false, line: "forPerson, line 3" });
		}
	});

	it("gives the call and step instead of a line for a helper that failed, and no line outside the body", async () => {
		const rig = trialRig();
		const helper = rig.draft({}, 'await step("Look", () => tools.ha.read("sensor.none"))');
		const [failed] = (await rig.go(helper)).runs;
		expect(failed).toMatchObject({ ok: false, error: "unknown entity sensor.none", failedCall: 'ha.read sensor.none, in step "Look"' });
		expect(failed!.line).toBeUndefined();
		const faked = rig.draft({ name: "Fake" }, "const e = new Error('x');\ne.stack = 'at <anonymous> (codemode.js:9999:1)';\nthrow e");
		expect((await rig.go(faked)).runs[0]).toMatchObject({ ok: false, error: "x" });
		expect((await rig.go(faked)).runs[0]!.line).toBeUndefined();
	});

	it("shows a failed call's error and a real state, but not the answers the agent gave", async () => {
		const rig = trialRig();
		rig.states.push({ entity_id: "sensor.real", state: "from-the-home", attributes: {} });
		const id = rig.draft({}, 'await tools.ha.read("sensor.real"); await tools.ha.read("sensor.mine"); await ai.text("q"); await tools.http("GET", "https://api.example.com/x")');
		const text = await rig.read(id, [{ states: { "sensor.mine": { state: "my-own-state" } }, answers: [{ to: "ai", value: "my-own-words" }, { to: "GET https://api.example.com/x", value: "my-own-body" }] }]);
		expect(text).toContain("from-the-home");
		expect(text).not.toMatch(/my-own/);
	});
});

const UNUSED_TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123";

describe("what the agent reads of a try", () => {
	it("redacts a name a draft gave in an answer that no call used", async () => {
		const rig = trialRig();
		const id = rig.draft({}, "return 1");
		const text = await rig.read(id, [{ answers: [{ to: `GET https://a.example/${UNUSED_TOKEN}` }] }]);
		expect(text).toContain("Answers no call used: GET https://a.example/ghp_[REDACTED]");
		expect(text).not.toContain("abcdef");
	});

	it("redacts each value once, for all the sizes a run is tried at", () => {
		// The log makes the run too long for the first sizes, and holds nothing the count sees.
		const long = "a.b ".repeat(10_000);
		const run: TriedRun = { kind: "manual", test: true, at: "", local: "", ok: true, calls: [], callsLeftOut: 0, steps: [], log: Array<string>(40).fill("é".repeat(700)), returned: long, storeChanged: { kept: long }, sensors: {}, followUps: [], people: [] };
		work.scanned = 0;
		redactText(long);
		const once = work.scanned;
		work.scanned = 0;
		writeTrial({ version: 1, revision: 1, hash: "h", standing: "draft", named: false, runs: [run], unknown: { entities: [], services: [] }, notRun: 0, unanswered: [], unused: [], warnings: [], states: { real: [], madeUp: [] } });
		// Twice: the store's entry by its name, and the same text as what was returned.
		expect(work.scanned).toBeLessThan(2.5 * once);
		expect(once).toBeGreaterThan(0);
	});
});

/** A run as large as an applet that sends ten messages makes it: about 9 KB in full. */
const ordinary = (over: Partial<TriedRun> = {}): TriedRun => ({
	kind: "manual",
	test: true,
	at: "2027-01-01T00:00:00Z",
	local: "fri 2027-01-01 01:00",
	ok: true,
	calls: Array.from({ length: 21 }, (_, i) => ({ name: "ha.call notify.family", step: "Messages", ok: true, sent: `{"n":${i},"message":"${"Bring a coat. ".repeat(12)}"}` })),
	callsLeftOut: 0,
	steps: [{ name: "Messages", status: "ok" }],
	log: Array.from({ length: 10 }, (_, i) => `message ${i} ${"news ".repeat(12)}`),
	returned: "All children are fine today. ".repeat(8),
	storeChanged: { no: 1, seen: ["m1", "m2", "m3"] },
	sensors: { "sensor/next": { value: "Trip to the zoo", attributes: { start: "09:00" } } },
	followUps: [],
	people: [],
	...over,
});
const MANY_BYTES = "é€𐍈 ".repeat(2000);
const huge = (over: Partial<TriedRun> = {}) =>
	ordinary({ returned: MANY_BYTES, log: Array<string>(40).fill(MANY_BYTES), error: MANY_BYTES, storeChanged: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`${MANY_BYTES.slice(0, 80)}${i}`, MANY_BYTES])), ...over });

const answerOf = (runs: TriedRun[], more: Partial<Trial> = {}) => {
	const text = writeTrial({ version: 1, revision: 1, hash: "h", standing: "draft", named: false, runs, unknown: { entities: [], services: [] }, notRun: 0, unanswered: [], unused: [], warnings: [], states: { real: [], madeUp: [] }, ...more });
	const [head, ...blocks] = text.split(/\n\nRun \d+:\n/);
	expect(Buffer.byteLength(text)).toBeLessThanOrEqual(24 * 1024);
	expect(blocks).toHaveLength(runs.length);
	return { head: head!, blocks, sizes: blocks.map((b) => Buffer.byteLength(b)) };
};
/** A run's result, store and sensors. */
const whole = (block: string) => ['"returned":', '"storeChanged":', '"sensors":'].every((part) => block.includes(part));

describe("the entries a copy of the store left out", () => {
	it.each<[number, string]>([
		[1, "1 more was left out, since its key holds a secret."],
		[3, "3 more were left out, since their keys hold a secret."],
	])("reads right for %i", (leftOut, said) => {
		expect(answerOf([], { realStore: { entries: 2, hidden: 0, leftOut } }).head).toContain(said);
	});
});

describe("an answer of the worst bytes", () => {
	/** Each takes 6 bytes in JSON. */
	const control = "\u0001".repeat(200);

	it("cuts an error, a failed call, a line and names by their bytes, and says so", () => {
		const bad = ordinary({
			ok: false,
			error: control.repeat(20),
			line: control,
			failedCall: control,
			people: ["Alex", "Robin"].map((person) => ({ person, ok: false, line: control, calls: [], callsLeftOut: 0, steps: [], log: [], returned: null, storeChanged: {} })),
		});
		const { blocks } = answerOf(Array<TriedRun>(10).fill(bad));
		expect(blocks[0]).toContain("the end of the failed call's name");
		expect(blocks[0]).toMatch(/"failedCall":"(\\u0001){1,100}… \(cut\)"/);
	});

	it("cuts the names of calls, steps and follow-ups by their bytes", () => {
		const named = ordinary({ calls: [{ name: control, step: control, ok: true }], steps: [{ name: control, status: "ok" }], followUps: [{ followUp: control, due: "", data: null }] });
		const block = answerOf([named]).blocks[0]!;
		expect(block).not.toContain("\\u0001".repeat(101));
		expect(block).toContain("the ends of names");
	});

	it("counts the head as it is written, after the fence has changed it", () => {
		const tags = Array<string>(50).fill("</untrusted>".repeat(8));
		const { head } = answerOf([], { unanswered: tags, unknown: { entities: tags, services: tags }, states: { real: tags, madeUp: tags }, unused: tags, warnings: tags });
		expect(Buffer.byteLength(head)).toBeLessThanOrEqual(5 * 1024);
	});

	it("says one entry", () => {
		expect(answerOf([], { realStore: { entries: 1, hidden: 0, leftOut: 0 } }).head).toContain("with 1 entry.");
	});
});

describe("the space of a run", () => {
	it.each([2, 4, 6, 10])("is shared by %i ordinary runs", (n) => {
		const { blocks, sizes } = answerOf(Array<TriedRun>(n).fill(ordinary()));
		expect(blocks.every(whole)).toBe(true);
		// One room apart at most.
		expect(Math.max(...sizes) / Math.min(...sizes)).toBeLessThan(2);
	});

	it("goes to a failed run first, and every other one still has its result", () => {
		const { blocks, sizes } = answerOf([...Array<TriedRun>(9).fill(ordinary()), ordinary({ ok: false, error: "no list" })]);
		expect(blocks.slice(0, 9).every(whole)).toBe(true);
		// Up to room 4 before the others go on: far more, not one room more.
expect(sizes[9]).toBeGreaterThan(1.5 * Math.max(...sizes.slice(0, 9)));
	});

	it("is not all taken by one huge run", () => {
		for (const others of [3, 9]) expect(answerOf([huge(), ...Array<TriedRun>(others).fill(ordinary())]).blocks.every(whole)).toBe(true);
	});

	it("holds when all runs failed, and when all are huge", () => {
		expect(answerOf(Array<TriedRun>(10).fill(ordinary({ ok: false, error: "no list", returned: null }))).blocks.every(whole)).toBe(true);
		const all = answerOf(Array<TriedRun>(10).fill(huge({ ok: false })));
		expect(all.blocks.every((b) => b.includes('"error":') && b.includes('"leftOut":'))).toBe(true);
	});

	it("is kept from what stands before the runs, which is at most 5 KB and counts what it leaves out", () => {
		const many = Array<string>(50).fill(MANY_BYTES);
		const { head, blocks } = answerOf(Array<TriedRun>(10).fill(ordinary()), { warnings: many, unused: many, unanswered: many, states: { real: many, madeUp: many }, unknown: { entities: many, services: many }, realStore: { entries: 9000, hidden: 9000, leftOut: 9000 }, stopped: "The try ran out of time: all runs together have 30 s." });
		expect(Buffer.byteLength(head)).toBeLessThanOrEqual(5 * 1024);
		expect(head).toMatch(/Warning: é[\s\S]*Warning: and \d+ more/);
		expect(head).toMatch(/Answers no call used: .*and \d+ more\./);
		expect(head.match(/"and \d+ more"\]/g)).toHaveLength(4);
		expect(blocks.every(whole)).toBe(true);
	});
});
