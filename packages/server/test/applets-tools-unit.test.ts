/** What the agent's applet tools answer. Who gets the tools is applets-chat.test.ts. */
import type { AppletDetail } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { createAppletTools } from "../src/applets/tools.ts";
import { redactText } from "../src/guard/redact.ts";
import { ADMIN, content, SAM, serviceRig } from "./applets-service-rig.ts";

/** The tools over one service; `call` answers the text the model reads. */
function toolsRig() {
	const rig = serviceRig();
	const tools = createAppletTools({ applets: rig.service, ha: rig.home.ha });
	const run = async (name: string, args: Record<string, unknown> = {}) => {
		const tool = tools.find((t) => t.name === name)!;
		return (await tool.execute(args, {} as never, {} as never)) as { output: { text: string }[]; details?: unknown };
	};
	const call = async (name: string, args?: Record<string, unknown>) => (await run(name, args)).output.map((o) => o.text).join("");
	const idle = async (id: number) => {
		const busy = () => {
			const { running, waiting } = rig.service.read(id, ADMIN) as AppletDetail;
			return running || waiting > 0;
		};
		while (busy()) await new Promise((wake) => setTimeout(wake, 2));
	};
	const started = (settings: Record<string, unknown>, body: string, forPerson?: string) => {
		const { id } = rig.approved(content(settings, body, forPerson));
		rig.service.start(id, 1);
		return id;
	};
	/** Every answer there is about the applet. */
	const everything = async (id: number) => {
		const answers = [await call("applet_list"), await call("applet_read", { id }), await call("applet_runs", { id })];
		for (const { id: runId } of rig.service.runs(id, ADMIN).runs) answers.push(await call("applet_runs", { id, run: runId }));
		return answers.join("\n");
	};
	return { ...rig, tools, run, call, idle, started, everything };
}

const outsideFences = (text: string) => text.replace(/<untrusted [^>]*>\n[\s\S]*?\n<\/untrusted>/g, "");

describe("the names of follow-ups and triggers", () => {
	it("shows harmless names in applet_read and applet_list, past the redaction of anything called key", async () => {
		const rig = toolsRig();
		const id = rig.started(
			{ triggers: [{ kind: "button", key: "water_now", name: "Water now" }, { kind: "input", key: "minutes" }], inputs: [{ type: "number", key: "minutes", name: "Minutes", default: 5 }], followUps: [{ key: "pump_off", name: "Pump off" }] },
			'await later("1h", { key: "pump_off" })',
		);
		await rig.call("applet_read", { id });
		rig.service.trigger(id, "button", { button: "water_now" });
		await rig.idle(id);
		const read = redactText(await rig.call("applet_read", { id }));
		expect(read).toContain('"followUp":"pump_off"');
		const list = redactText(await rig.call("applet_list"));
		expect(list).toContain('"button":"water_now"');
		expect(list).toContain('"input":"minutes"');
		expect(redactText(await rig.call("applet_runs", { id }))).not.toContain("[REDACTED]");
		expect(list).not.toContain("[REDACTED]");
	});
});

describe("applet_draft", () => {
	it("creates, replaces the draft by id, and names the draft for the app", async () => {
		const rig = toolsRig();
		const first = await rig.run("applet_draft", content());
		expect(first.output[0]!.text).toBe('Saved the draft v1 of applet 1, "Bin day".\nNothing of it runs yet: an admin has to approve this version in Jeffi and then start it.');
		expect(first.details).toEqual({ info: { applet: { id: 1, version: 1, revision: 1 } } });

		expect((await rig.run("applet_draft", { id: 1, ...content({}, "return 2") })).details).toEqual({ info: { applet: { id: 1, version: 1, revision: 2 } } });
		expect(rig.service.read(1, ADMIN)).toMatchObject({ on: false, draftVersion: 1, versions: [{ run: "return 2" }] });
	});

	it("gives the check's own error back, and saves nothing", async () => {
		const rig = toolsRig();
		await expect(rig.call("applet_draft", content({ triggers: [{ kind: "schedule", every: "1s" }] }))).rejects.toThrow("triggers: a schedule runs at most every 10 s");
		await expect(rig.call("applet_draft", content({}, "import x from 'y'"))).rejects.toThrow(/^run: /);
		await expect(rig.call("applet_draft", { id: 7, ...content() })).rejects.toThrow("there is no such applet");
		expect(await rig.call("applet_list")).toBe("There are no applets.\nHome Assistant is not connected, so its notify services are not listed.");
	});

	it("says which secrets are not set and which declared entities Home Assistant does not have", async () => {
		const rig = toolsRig();
		rig.service.secrets.set("there", "value-of-there");
		const draft = content({ secrets: ["there", "missing"], reads: ["light.gone", "light.hall"], triggers: [{ kind: "state", entity: "sensor.gone" }] });
		expect(await rig.call("applet_draft", draft)).toContain("Home Assistant is not connected, so the declared entities were not checked.");

		rig.home.home.connected = true;
		rig.home.ha.subsetOf = () => ({ connected: true, states: [{ entity_id: "light.hall", state: "on", attributes: {} }] }) as never;
		const answered = await rig.call("applet_draft", { id: 1, ...draft });
		expect(answered).toContain("Secrets not set yet: missing. Ask the admin to fill them in under Settings → Applet secrets.");
		expect(answered).toContain("Home Assistant does not know: light.gone, sensor.gone.");
	});

	it("replaces a draft the admin is reading, whose approval is then refused", async () => {
		const rig = toolsRig();
		await rig.call("applet_draft", content());
		const read = (rig.service.read(1, ADMIN) as AppletDetail).versions[0]!;
		await rig.call("applet_draft", { id: 1, ...content({}, "return 2") });
		expect(() => rig.service.approve(1, read)).toThrow("The agent changed this draft while you were reading it.");
	});
});

const FIELDS = { personalFields: [{ type: "weekdays", key: "gym_days", name: "Gym days" }, { type: "text", key: "station", name: "Station" }] };

/** Each body takes a helper's promise as its value: the refusal quotes this. */
const UNAWAITED: [string, string][] = [
	['if (!store.has("alerted")) return 1', '"!" takes the promise of store.has("alerted")'],
	['if (store.has("alerted")) return 1', '"(" takes the promise of store.has("alerted")'],
	['while (store.get("n")) await store.delete("n")', '"(" takes the promise of store.get("n")'],
	['const last = store.get("last")', '"=" takes the promise of store.get("last")'],
	['const key = secrets.get("city_api_key")', 'secrets.get("city_api_key")'],
	['let n = 0; n += tools.http("GET", "https://example.com")', '"+=" takes the promise of tools.http(…)'],
	['return "it is " + tools.ha.read("light.hall")', '"+" takes the promise of tools.ha.read("light.hall")'],
	['return 2 * ai.text("how many")', '"*" takes the promise of ai.text("how many")'],
	['if (ctx.today === ai.choose("day", ["a"])) return 1', '"===" takes the promise of ai.choose(…)'],
	['const out = await ai.json("x", {}); if (out.n > later.cancel("a")) return 1', 'later.cancel("a")'],
	['if (ctx.test && store.has("a")) return 1', '"&&" takes the promise of store.has("a")'],
	['const v = ctx.inputs.a || tools.ha.call("light.turn_on")', '"||" takes the promise of tools.ha.call("light.turn_on")'],
	['const v = ctx.inputs.a ??\n  store.get("a")', '"??" takes the promise of store.get("a")'],
	['const v = ctx.test ? store.get("a") : 0', '"?" takes the promise of store.get("a")'],
	['const v = ctx.test ? 0 : store?.get("a")', '":" takes the promise of store.get("a")'],
	['return `last: ${store.get("last")}`', '"${" takes the promise of store.get("last")'],
	['log(`${1 + 1} ${ctx.test ? `in ${store.get("a")}` : ""}`)', 'store.get("a")'],
	['const d = tools.http("GET", `https://example.com/${ctx.today}`);', '"=" takes the promise of tools.http(…)'],
	["const v = store.get(`last`)", "takes the promise of store.get(…)"],
	['await tools.http("GET", "https://example.com", { headers: { "x-api-key": secrets.get("k") } })', '":" takes the promise of secrets.get("k")'],
	['await tools.ha.call("notify.phone", { message: ai.text("hi"), title: "t" })', '":" takes the promise of ai.text("hi")'],
	['await store.set("k", { a: 1, b: { has: store.has("a") } })', '":" takes the promise of store.has("a")'],
	['await expose.sensor("price", 1, { last: store.get("last") })', '":" takes the promise of store.get("last")'],
	['await later("3m", { key: "off", data: { light: tools.ha.read("light.hall") } })', '":" takes the promise of tools.ha.read("light.hall")'],
];

/** These work, or cannot be told from the text: they are saved. */
const AWAITED_OR_HANDED_ON = `
if (!(await store.has("a")) && (await store.get("b")) === 1) log("x");
const a = await (ctx.inputs.a || store.get("a"));
const b = await (ctx.test ? store.get("b") : store.get("c"));
const all = await Promise.all([store.get("a"), ctx.test && store.get("b"), ...["c"].map((k) => store.get(k))]);
const c = store.get("c").catch(() => null);
const d = tools.http("GET", "https://example.com").then((r) => r.body);
const e = { last: store.get("a"), next: ctx.test ? 1 : 2 };
const f = () => ctx.inputs.a ?? store.get("a");
ctx.test && tools.ha.call("light.turn_on");
store.set("a", 1)
tools.ha.call("light.turn_off")
const g = ctx.test
ctx.test || store.delete("a")
log(c, d, "= store.get(1)", '!store.has(2)', \`= store.get(3) \${a}\`); // = store.get(4)
/* !store.has(5) */
const h = /= store.get\\(/.test("x");
const i = ctx.inputs.store.get("a");
switch (a) { case 1: store.delete("a"); break; default: store.delete("b") }
if (ctx.test) return ctx.inputs.a ?? store.get("a");
{ const ai = { text: () => 1 }; const own = ai.text(); log(own); }
{ const page = tools.http("GET", \`https://example.com/\${ctx.today}\`).then((r) => r.body); log(await page); }
await tools.http("GET", "https://example.com", { headers: { "x-api-key": await secrets.get("k") } });
await tools.ha.call("notify.phone", { message: store.get("a").then(String), title: ai.text("t").catch(() => "t") });
await store.set("k", { list: [store.get("a")], all: await Promise.all([{ a: store.get("a") }]), lazy: () => store.get("a") });
await store.set("k", { a: ctx.test ? store.get("a") : 0 });
await expose.sensor("price", 1, await merge({ a: store.get("a") }));
log({ k: secrets.get("k") });
return b || tools.http("GET", "https://example.com");
`;

const UNDECLARED: [string, string][] = [
	["return person.fields.gymDays", '"gymDays"'],
	['return person?.fields?.["gym-days"]', '"gym-days"'],
	["const { station, gymDays = [] } = person.fields; return station", '"gymDays"'],
	["let { station: s, line: l } = person.fields ?? {}; return s", '"line"'],
	["return `${person.fields.line}`", '"line"'],
];

const DECLARED_OR_UNKNOWN = `
const { gym_days = [], station: s, ...others } = person.fields;
const key = "gymDays";
log(person.fields[key], person.fields.hasOwnProperty("a"), shared.person.fields.line, "person.fields.line");
const other = { fields: person.fields };
[other].map((person) => person.fields.fields);
return person.fields.gym_days ?? person.fields["station"];
`;

/** A draft as the agent sends it, mistakes and all: `content` refuses them itself. */
const sent = (settings: Record<string, unknown>, run: string, forPerson?: string) => ({ settings: { ...content().settings, ...settings }, run, ...(forPerson === undefined ? {} : { forPerson }) });

describe("applet_draft's checks", () => {
	it("refuses a helper used without await, quoting the place, and keeps what works", async () => {
		const rig = toolsRig();
		for (const [body, quoted] of UNAWAITED) {
			await expect(rig.call("applet_draft", sent({}, body)), body).rejects.toThrow(quoted);
			await expect(rig.call("applet_draft", sent(FIELDS, "return 1", body)), body).rejects.toThrow(/^forPerson, line \d/);
		}
		await expect(rig.call("applet_draft", sent({}, 'log(1);\nif (!store.has("alerted")) return 1'))).rejects.toThrow(
			'run, line 2: "!" takes the promise of store.has("alerted"), not its value. Write "await store.has("alerted")" there.',
		);
		expect(rig.service.read(1, ADMIN)).toBeUndefined();
		await rig.call("applet_draft", sent({}, AWAITED_OR_HANDED_ON));
	});

	it("refuses a personal field nobody declared, and hidden text copied into a draft", async () => {
		const rig = toolsRig();
		for (const [body, quoted] of UNDECLARED) await expect(rig.call("applet_draft", sent(FIELDS, "return 1", body)), body).rejects.toThrow(`person.fields has no ${quoted} (personalFields declares: gym_days, station).`);
		await expect(rig.call("applet_draft", sent({}, "return 1", "return person.fields.station"))).rejects.toThrow("(personalFields declares none).");

		await expect(rig.call("applet_draft", sent({}, 'log(1);\nawait later("3m", { key: [REDACTED] })'))).rejects.toThrow("run, line 2: it holds [REDACTED]");
		await expect(rig.call("applet_draft", sent(FIELDS, "return 1", "return '[REDACTED]'"))).rejects.toThrow("forPerson, line 1: it holds [REDACTED]");
		await expect(rig.call("applet_draft", sent({ followUps: [{ key: "[REDACTED]", name: "Off" }] }, "return 1"))).rejects.toThrow("settings: it holds [REDACTED]");
		await rig.call("applet_draft", sent(FIELDS, "return person", DECLARED_OR_UNKNOWN));

		// A check of new drafts only: an old version that holds such a mistake is restored as it was.
		const old = rig.service.draft({ ...content({ name: "Old" }), run: 'return !store.has("a")' });
		rig.service.approve(old.id, old);
		expect(() => rig.service.restore(old.id, 1)).not.toThrow();
	});
});

describe("what the answers hold", () => {
	/** One run over this person's field; `failing`'s part fails. Answers what the tools say about it. */
	async function personsRun(userId: number, field: string, failing: boolean) {
		const rig = toolsRig();
		rig.home.connect();
		rig.people.splice(0, 2, { userId, name: "Person" });
		const id = rig.started(
			{ personalFields: [{ type: "text", key: "station", name: "Station" }], followUps: [{ key: "again", name: "Again" }] },
			"return 'for everyone'",
			`log("log of", person.fields.station);
			await store.set("key of " + person.fields.station, 1);
			await later("1h", { key: "again", data: "data of " + person.fields.station });
			if (${failing}) throw new Error("error of " + person.fields.station);
			return "result of " + person.fields.station;`,
		);
		rig.service.savePersonal(id, { userId, admin: userId === ADMIN.userId, wholeHome: true }, { station: field });
		rig.service.trigger(id, "schedule");
		await rig.idle(id);

		const all = await rig.everything(id);
		expect(all).not.toContain(field);
		return all;
	}

	// One person per run: each part is a sandbox of its own.
	it.each<[string, number, string, number]>([
		["never another person's fields, results, store or follow-up data", SAM.userId, "SAM-FIELD", 0],
		["never the error of another person's failed part", 3, "KIM-FIELD", 1],
		["not even the admin's own", ADMIN.userId, "OWNER-FIELD", 0],
	])("%s", async (_what, userId, field, failed) => {
		const all = await personsRun(userId, field, failed === 1);
		// The counts are there.
		expect(all).toContain('"peopleWhoFilledIn":1');
		expect(all).toContain('"personalStore":{"people":1,');
		expect(all).toContain(`"personalParts":{"total":1,"failed":${failed}}`);
	});

	it("never a secret's value", async () => {
		const rig = toolsRig();
		rig.home.connect();
		rig.service.secrets.set("token", "s3cret-value-91");
		const id = rig.started(
			{ secrets: ["token"], sensors: [{ kind: "sensor", key: "out", name: "Out" }] },
			`const t = await secrets.get("token");
			log(t); await store.set(t, t); await expose.sensor("out", t);
			await step(t, () => t);
			if (ctx.trigger.kind === "event") throw new Error(t);
			return t;`,
		);
		rig.service.trigger(id, "schedule", { echoed: "s3cret-value-91" });
		rig.service.trigger(id, "event");
		await rig.idle(id);

		const all = await rig.everything(id);
		expect(all).not.toContain("s3cret-value-91");
		expect(all).toContain("applet-run-log");
	});

	it("fences what an applet or Home Assistant produced", async () => {
		const rig = toolsRig();
		rig.home.refusedEvents.add("locked");
		rig.home.connect();
		rig.service.listen();
		const id = rig.started(
			{
				triggers: [{ kind: "event", event: "locked" }],
				sensors: [{ kind: "sensor", key: "out", name: "Out" }],
				inputs: [{ type: "text", key: "note", name: "Note", default: "none" }],
			},
			`const mark = (of) => of.toUpperCase() + "-MARK";
			log(mark("log")); await store.set(mark("key"), 1); await expose.sensor("out", mark("sensor"));
			await step(mark("step"), () => 1);
			if (ctx.trigger.kind === "event") throw new Error(mark("error"));
			return mark("result");`,
		);
		rig.service.setInput(id, "note", "INPUT-MARK");
		rig.service.trigger(id, "schedule", { said: "DATA-MARK" });
		rig.service.trigger(id, "event");
		await rig.idle(id);
		// The refusal of the subscription arrives on its own.
		while ((rig.service.read(id, ADMIN) as AppletDetail).notConnected.length === 0) await new Promise((wake) => setTimeout(wake, 2));

		const all = await rig.everything(id);
		const plain = outsideFences(all);
		for (const mark of ["LOG", "KEY", "SENSOR", "STEP", "ERROR", "RESULT", "INPUT", "DATA"]) {
			expect(all).toContain(`${mark}-MARK`);
			expect(plain).not.toContain(`${mark}-MARK`);
		}
		expect(all).toContain("Unauthorized");
		expect(plain).not.toContain("Unauthorized");
	});

	it("cuts a long log at its oldest lines, without losing the error beside it", async () => {
		const rig = toolsRig();
		const id = rig.started({}, "for (let i = 0; i < 2000; i++) log('line', i, 'of the log'); throw new Error('the end')");
		rig.service.trigger(id, "schedule");
		await rig.idle(id);
		const [run] = rig.service.runs(id, ADMIN).runs;
		const answered = await rig.call("applet_runs", { id, run: run!.id });
		expect(answered).toContain("… (cut)");
		expect(answered).toContain("applet-run-log-newest-first");
		expect(answered).toContain("line 1999 of the log");
		expect(answered).not.toContain("line 0 of the log");
		expect(answered).toContain("the end");
		expect(answered.length).toBeLessThan(12_000);
	});

	it("shows the active version and the draft, or the version asked for, and no run of another applet", async () => {
		const rig = toolsRig();
		const id = rig.started({}, "return 'one'");
		rig.approved(content({}, "return 'two'"), id);
		rig.service.draft(content({}, "return 'three'"), id);
		const shown = await rig.call("applet_read", { id });
		expect(shown).toContain("return 'one'");
		expect(shown).toContain("return 'three'");
		expect(shown).not.toContain("return 'two'");
		expect(await rig.call("applet_read", { id, version: 2 })).toContain("return 'two'");
		await expect(rig.call("applet_read", { id, version: 9 })).rejects.toThrow("there is no v9");

		rig.service.trigger(id, "schedule");
		await rig.idle(id);
		const [run] = rig.service.runs(id, ADMIN).runs;
		const other = rig.started({ name: "Other" }, "return 1");
		await expect(rig.call("applet_runs", { id: other, run: run!.id })).rejects.toThrow("there is no such run");
		expect(await rig.call("applet_runs", { id: other })).toBe("No runs.");
	});
});
