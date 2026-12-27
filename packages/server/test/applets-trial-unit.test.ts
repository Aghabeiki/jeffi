/** A try reaches nothing real, does what a real run does, keeps its own time and stays in its limits. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseContent } from "../src/applets/model.ts";
import { type TrialAnswer, type TrialRun, tryDraft } from "../src/applets/trial.ts";
import { BUILTIN_SKILLS_DIR } from "../src/memory/skills.ts";
import { appletRig, heldLimit } from "./applets-rig.ts";
import { ADMIN, content, fullRuns } from "./applets-service-rig.ts";
import { by, trialRig } from "./applets-trial-rig.ts";
import { answer } from "./helpers.ts";

afterEach(() => void vi.restoreAllMocks());

const touched = () => {
	throw new Error("a try touched a real part");
};

/** Uses every helper that can reach something. */
const EVERYTHING = {
	settings: {
		secrets: ["api_key", "token"],
		sensors: [{ kind: "sensor", key: "last", name: "Last" }],
		followUps: [{ key: "again", name: "Again" }],
		personalFields: [{ type: "text", key: "note", name: "Note" }],
	},
	run: `const key = await secrets.get("api_key");
		await tools.ha.call("light.turn_on", {}, { target: { entity_id: "light.hall" } });
		const res = await tools.http("GET", "https://api.example.com/x", { headers: { authorization: key } });
		const text = await ai.text("hello");
		await store.set("seen", res.body);
		await expose.sensor("last", text);
		await later("1h", { key: "again", data: 1 });
		return [key, key.split("").join(" "), (await secrets.get("token")).split("").join(" ")].join("|");`,
	forPerson: `await tools.ha.call("notify.family", { message: person.name }); await store.set("told", true); return person.name`,
};
const EVERY_ANSWER: TrialAnswer[] = [
	{ to: "GET https://api.example.com/x", value: "fine" },
	{ to: "ai", value: "words" },
];

const dump = (db: DatabaseSync) =>
	(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]);

describe("isolation", () => {
	it("calls nothing real, leaves the database as it was and tells no listener", async () => {
		const rig = trialRig({ fetch: touched as unknown as typeof fetch });
		rig.service.secrets.set("api_key", "value-of-the-real-secret");
		const id = rig.draft(EVERYTHING.settings, EVERYTHING.run, EVERYTHING.forPerson);
		const told: string[] = [];
		rig.service.onChange(() => told.push("change"));
		rig.service.onRunFinished(() => told.push("run"));
		rig.service.onDailyLimit(() => told.push("limit"));
		vi.spyOn(globalThis, "fetch").mockImplementation(touched);
		rig.home.ha.callService = touched;
		vi.spyOn(rig.models.models, "completeSimple").mockImplementation(touched);
		vi.spyOn(rig.settings.secrets, "get").mockImplementation(touched);
		vi.spyOn(rig.settings.secrets, "values").mockImplementation(touched);
		const before = dump(rig.settings.db);

		const trial = await rig.go(id, [{ answers: EVERY_ANSWER }], { people: [{ note: "hi" }] });

		expect(trial.runs[0]).toMatchObject({ ok: true, people: [{ person: "Alex", ok: true, returned: "Alex" }] });
		expect(trial.runs[0]!.returned).toContain("m a d e - u p - a p i _ k e y");
		expect(JSON.stringify(trial)).not.toContain("value-of-the-real-secret");
		expect(JSON.stringify(trial)).not.toMatch(/v a l u e|Sam|Kim/);
		expect(trial.warnings).toContain("Secrets not set yet: token.");
		expect(dump(rig.settings.db)).toEqual(before);
		expect(told).toEqual([]);
		expect(rig.home.subscriptions.size).toBe(0);
		expect(rig.service.runs(id, ADMIN).runs).toEqual([]);
	});

	it("needs nothing of the applets but the draft and which secrets are set", async () => {
		const rig = trialRig();
		const id = rig.draft(EVERYTHING.settings, EVERYTHING.run, EVERYTHING.forPerson);
		const draft = rig.service.draftOf(id);
		// Any other use of the database, the people or a secret would now throw.
		rig.service.close();
		rig.settings.close();
		const closed = vi.spyOn(DatabaseSync.prototype, "close");
		const trial = await tryDraft({ ...rig.deps, applets: { draftOf: () => draft, secrets: { isSet: () => false } } }, { id, runs: [{ answers: EVERY_ANSWER }] });
		expect(trial.runs[0]).toMatchObject({ ok: true });
		expect(closed).toHaveBeenCalledTimes(1);
	});

	it("hides a real entity's token before the draft sees it", async () => {
		const rig = trialRig();
		const token = "f3a9c1d27b8e4a06915cde3f7a2b9c40";
		rig.states.push({ entity_id: "camera.door", state: "idle", attributes: { access_token: token, entity_picture: `/api/camera_proxy/camera.door?token=${token}` } });
		const id = rig.draft({}, 'const { attributes } = await tools.ha.read("camera.door"); return JSON.stringify(attributes).split("").join(" ")');
		const trial = await rig.go(id);
		expect(trial.runs[0]!.returned).toContain("a c c e s s _ t o k e n");
		expect(trial.runs[0]!.returned).not.toContain(token.split("").join(" "));
		expect(JSON.stringify(trial)).not.toContain(token);
	});
});

const example = (name: string) => {
	const text = readFileSync(join(BUILTIN_SKILLS_DIR, "write-applets", "examples", `${name}.md`), "utf8");
	const block = (tag: string) => new RegExp(`\n\`\`\`${tag}\n([\\s\\S]*?)\n\`\`\``).exec(text)?.[1];
	const forPerson = block("js forPerson");
	const { settings, run } = parseContent({ settings: JSON.parse(block("json settings")!), run: block("js run"), ...(forPerson === undefined ? {} : { forPerson }) });
	return { settings: settings as unknown as Record<string, unknown>, run, forPerson };
};

interface Case {
	draft: { settings: Record<string, unknown>; run: string; forPerson?: string };
	trigger?: TrialRun["trigger"];
	web?: Record<string, unknown>;
	services?: Record<string, unknown>;
	ai?: string[];
	states?: Record<string, string>;
	inputs?: Record<string, string | number>;
	fields?: Record<string, unknown>;
}

const sure = "https://sure.example.com/api/v1";
const line = (id: string, name: string) => ({ id, category: { id: `cat-${id}`, name }, available_to_spend_cents: 100 });
const daycare = "https://daycare.example.com/api";
const CASES: Record<string, Case> = {
	"family-budget": {
		draft: example("family-budget"),
		trigger: { kind: "button", data: { button: "add" } },
		inputs: { amount: 4.35, what: "Coffee" },
		web: {
			[`GET ${sure}/budgets`]: { budgets: [{ id: "dec", current: true, owner: null }] },
			[`GET ${sure}/budget_categories`]: { budget_categories: [line("food", "Groceries")] },
			[`POST ${sure}/transactions`]: { id: "tx-1" },
			[`GET ${sure}/budgets/dec`]: { currency: "EUR", budgeted_spending_cents: 500, actual_spending_cents: 100, available_to_spend_cents: 400 },
			[`GET ${sure}/budget_categories/food`]: line("food", "Groceries"),
		},
	},
	daycare: {
		draft: example("daycare"),
		trigger: { kind: "schedule" },
		states: { "calendar.family": "off" },
		web: {
			[`POST ${daycare}/login`]: { token: "t", expires_in: 3600 },
			[`GET ${daycare}/messages`]: { messages: [{ id: "m1", title: "Pickup", text: "Boots." }] },
			[`GET ${daycare}/schedule`]: { events: [{ id: "e1", title: "Zoo", start: "2026-12-23T09:00:00+01:00", end: "2026-12-23T12:00:00+01:00" }] },
		},
	},
	"morning-brief": {
		draft: example("morning-brief"),
		services: { "calendar.get_events": { events: [] }, "weather.get_forecasts": { forecast: [] }, "todo.get_items": { items: [] } },
		ai: ["A quiet day.", "Take your gym bag."],
		fields: { station: "Central" },
	},
	"a follow-up": {
		draft: {
			settings: { followUps: [{ key: "again", name: "Again" }], sensors: [{ kind: "binary_sensor", key: "open", name: "Open" }] },
			run: 'await store.set("n", 1, { expires: "1d" }); await expose.binary("open", true); await step("Wait", () => later("10m", { key: "again", data: { n: 1 } })); step.skip("Warn", "not yet")',
		},
	},
};

/** A value without the time it was made at. */
const steady = (value: unknown) => JSON.parse(JSON.stringify(value ?? null).replace(/jeffi-\d+/g, "jeffi-N")) as unknown;

/** A real run of the case, approved and started. */
async function real({ draft, trigger, web = {}, services = {}, ai = [], states = {}, inputs = {}, fields }: Case) {
	const fetcher = (async (url: URL, init?: RequestInit) => new Response(JSON.stringify(web[`${init!.method} ${url.origin}${url.pathname}`]))) as typeof fetch;
	const rig = trialRig({ fetch: fetcher });
	for (const name of (draft.settings.secrets ?? []) as string[]) rig.service.secrets.set(name, `real-${name}`);
	for (const [entity_id, state] of Object.entries(states)) rig.states.push({ entity_id, state, attributes: {} });
	rig.home.ha.callService = async (domain, service) => ({ response: services[`${domain}.${service}`] });
	rig.faux.setResponses(ai.map((text) => answer(text)));
	const { id, version } = rig.approved(content(draft.settings, draft.run, draft.forPerson));
	rig.service.start(id, version);
	for (const [key, value] of Object.entries(inputs)) rig.service.setInput(id, key, value);
	if (fields !== undefined) rig.service.savePersonal(id, { userId: 2, admin: false, wholeHome: true }, fields);
	if (trigger === undefined) rig.service.testRun(id, version);
	else rig.service.trigger(id, trigger.kind as "schedule" | "button", trigger.data);
	await vi.waitFor(() => expect(fullRuns(rig.service, id)[0]?.finishedAt).toBeDefined(), { interval: 5 });
	const run = fullRuns(rig.service, id)[0]!;
	const rows = <T>(sql: string) => rig.settings.db.prepare(sql).all() as T[];
	return {
		ok: run.ok,
		steps: run.steps.map((s) => [s.name, s.status]),
		calls: run.calls.map((c) => [c.name, c.ok]),
		store: steady(Object.fromEntries(rows<{ key: string; value: string }>("SELECT key, value FROM applet_kv WHERE user_id = 0").map((r) => [r.key, JSON.parse(r.value)]))),
		sensors: Object.fromEntries(rows<{ domain: string; key: string; value: string }>("SELECT domain, key, value FROM applet_entities").map((r) => [`${r.domain}/${r.key}`, JSON.parse(r.value)])),
		followUps: rows<{ key: string; data: string }>("SELECT key, data FROM applet_followups").map((r) => [r.key, JSON.parse(r.data)]),
		returned: run.value,
	};
}

/** The same case in a try, with the same answers. */
async function tried({ draft, trigger, web = {}, services = {}, ai = [], states = {}, inputs, fields }: Case, at: string | undefined) {
	const rig = trialRig();
	const answers = [...Object.entries({ ...web, ...services }).map(([to, value]) => ({ to, value })), ...ai.map((value) => ({ to: "ai", value }))];
	const id = rig.draft(draft.settings, draft.run, draft.forPerson);
	const given = Object.fromEntries(Object.entries(states).map(([entity, state]) => [entity, { state }]));
	const trial = await rig.go(id, [{ trigger, at, states: given, inputs, answers }], fields === undefined ? {} : { people: [fields] });
	const run = trial.runs[0]!;
	return {
		ok: run.ok,
		steps: run.steps.map((s) => [s.name, s.status]),
		calls: run.calls.map((c) => [c.name, c.ok]),
		store: steady(run.storeChanged),
		sensors: Object.fromEntries(Object.entries(run.sensors).map(([key, sensor]) => [key, sensor.value])),
		followUps: run.followUps.map((f) => [f.followUp, f.data]),
		returned: run.returned,
	};
}

describe("a try does what a real run does", () => {
	for (const [name, asked] of Object.entries(CASES)) {
		it.each([["on the machine's clock", undefined], ["at a time", "2026-12-21T07:00:00Z"]])(`${name}, %s`, async (_how, at) => {
			const run = await real(asked);
			expect(run.ok).toBe(true);
			expect(await tried(asked, at)).toEqual(run);
		});
	}
});

const WHEN = 'const at = new Date().toISOString().slice(0, 16); return [at, ctx.now.slice(0, 16), ctx.local.time, (await tools.time.local(Date.now())).time, await store.get("kept")]';

describe("the clock", () => {
	it("agrees in new Date(), ctx, expiry and later with `at`, also across the change to summer time", async () => {
		const rig = trialRig();
		const id = rig.draft(
			{ triggers: [{ kind: "schedule", every: "1h" }], followUps: [{ key: "off", name: "Off" }] },
			`if (ctx.trigger.kind === "manual") { await store.set("kept", "yes", { expires: "1h" }); await later("2h", { key: "off" }) }
			${WHEN}`,
		);
		const trial = await rig.go(id, [{ at: "2027-03-28T01:30:00+01:00" }, { ...by("schedule"), at: "2027-03-28T01:59:00+01:00" }, { ...by("schedule"), at: "2027-03-28T03:31:00+02:00" }, by("schedule")]);
		expect(trial.runs.map((r) => r.returned)).toEqual([
			["2027-03-28T00:30", "2027-03-28T00:30", "01:30", "01:30", "yes"],
			["2027-03-28T00:59", "2027-03-28T00:59", "01:59", "01:59", "yes"],
			["2027-03-28T01:31", "2027-03-28T01:31", "03:31", "03:31", null],
			// No `at`: on from the run before.
			["2027-03-28T01:31", "2027-03-28T01:31", "03:31", "03:31", null],
		]);
		expect(trial.runs[0]!.followUps).toEqual([{ followUp: "off", due: expect.stringMatching(/^2027-03-28T02:30:00/), data: null }]);
		expect(trial.runs[2]!.local).toBe("sun 2027-03-28 03:31");
	});

	it("moves with the real time within a run", async () => {
		const rig = trialRig();
		const id = rig.draft({}, "const from = Date.now(); for (let i = 0; i < 50; i++) await store.get('a'); return [from, Date.now()]");
		const [from, to] = (await rig.go(id, [{ at: "2027-05-01T12:00:00Z" }])).runs[0]!.returned as [number, number];
		// The try's time runs on from `at`, so not to the millisecond.
		expect(from).toBeGreaterThanOrEqual(Date.parse("2027-05-01T12:00:00Z"));
		expect(from).toBeLessThan(Date.parse("2027-05-01T12:00:00Z") + 900);
		expect(to).toBeGreaterThan(from);
	});

	it("starts the script as a real run does, but with `at`", async () => {
		const start = vi.spyOn(CodemodeSandbox.prototype, "start");
		const execute = vi.spyOn(CodemodeSandbox.prototype, "execute");
		const rig = trialRig();
		const id = rig.draft({}, "return 1");
		await rig.go(id);
		const { execute: realRun } = await appletRig({ connect: false });
		await realRun("return 1");
		expect([execute.mock.calls.length, start.mock.calls.length]).toEqual([2, 0]);
		await rig.go(id, [{ at: "2027-05-01T12:00:00Z" }]);
		expect([execute.mock.calls.length, start.mock.calls.length]).toEqual([2, 1]);
	});

	it("aborts a call that still goes when a run at a time is over", async () => {
		let aborted = false;
		const hangs = ((_url: URL, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) =>
				init?.signal?.addEventListener("abort", () => {
					aborted = true;
					reject(new Error("aborted"));
				}),
			)) as typeof fetch;
		const rig = await appletRig({ fetch: hangs, connect: false });
		rig.deps.scriptClock = true;
		const result = await rig.execute('await tools.http("GET", "https://a.example/")', { limits: { timeoutMs: 200, memoryBytes: 64 * 1024 * 1024, aiCalls: 1, aiTokens: 1 } });
		expect(result).toMatchObject({ ok: false });
		expect(aborted).toBe(true);
	});

	it("gives an answer that is not JSON to the script as an error", async () => {
		const rig = trialRig();
		rig.states.push({ entity_id: "sensor.big", state: "1", attributes: {}, last_changed: 1n as unknown as string });
		const id = rig.draft({}, 'try { await tools.ha.read("sensor.big") } catch (error) { return error.message }');
		const trial = await rig.go(id, [{}, { at: "2027-05-01T12:00:00Z" }]);
		expect(trial.runs.map((r) => [r.ok, r.returned])).toEqual([
			[true, expect.stringMatching(/BigInt/)],
			[true, expect.stringMatching(/BigInt/)],
		]);
	});
});

const AT = "2027-05-01T12:00:00Z";

describe("limits", () => {
	it.each([["on the machine's clock", undefined], ["at a time", AT]])("ends an endless loop at the draft's time limit, %s", async (_how, at) => {
		const rig = trialRig();
		const id = rig.draft({ limits: { timeoutMs: 200 } }, "while (true) {}");
		expect((await rig.go(id, [{ at }])).runs[0]).toMatchObject({ ok: false, error: "The run ran out of time." });
	});

	it.each([["on the machine's clock", undefined], ["at a time", AT]])("gives at most 128 MB, %s", async (_how, at) => {
		const rig = trialRig();
		const id = rig.draft({ limits: { memoryMb: 1024 } }, "return new ArrayBuffer(200 * 1024 * 1024).byteLength");
		expect((await rig.go(id, [{ at }])).runs[0]).toMatchObject({ ok: false, error: expect.stringMatching(/memory/i) });
	});

	/** A run that reads an entity, which the test hears of, and then never ends. */
	const endless = (rig: ReturnType<typeof trialRig>, heard: () => void) => {
		rig.states.push({ entity_id: "sensor.a", state: "1", attributes: {} });
		const read = rig.home.ha.subsetOf;
		rig.home.ha.subsetOf = (ids) => (heard(), read(ids));
		return rig.draft({}, 'await tools.ha.read("sensor.a"); while (true) {}');
	};

	it("takes the next try after one whose database did not open", async () => {
		const rig = trialRig();
		const id = rig.draft({}, "return 1");
		vi.spyOn(DatabaseSync.prototype, "exec").mockImplementationOnce(() => {
			throw new Error("disk full");
		});
		await expect(rig.go(id)).rejects.toThrow("disk full");
		expect((await rig.go(id)).runs[0]).toMatchObject({ ok: true });
	});

	it.each([["on the machine's clock", undefined], ["at a time", AT]])("ends all runs together after 30 s, %s", async (_how, at) => {
		const rig = trialRig();
		const limit = heldLimit(30_000);
		const trial = rig.go(endless(rig, () => limit.begun()), [{ at }, {}, {}]);
		await limit.timeOut();
		expect(await trial).toMatchObject({ stopped: "The try ran out of time: all runs together have 30 s.", notRun: 2, runs: [{ ok: false, error: "The try ran out of time: all runs together have 30 s." }] });
	});

	it("ends when the chat's run is aborted, in a run or before the first", async () => {
		const rig = trialRig();
		const chat = new AbortController();
		const id = endless(rig, () => chat.abort());
		const stopped = "The try was stopped with the chat's run.";
		expect(await rig.go(id, [{}, {}], {}, chat.signal)).toMatchObject({ stopped, notRun: 1, runs: [{ ok: false, error: stopped }] });
		expect(await rig.go(id, [{}, {}], {}, chat.signal)).toMatchObject({ stopped, notRun: 2, runs: [] });
	});

	it("takes the next try after one that failed to start", async () => {
		const rig = trialRig();
		const id = rig.draft({}, "return 1");
		await expect(rig.go(id, [{}], { store: { big: "x".repeat(1024 * 1024) } })).rejects.toThrow("the store is full");
		expect((await rig.go(id)).runs[0]).toMatchObject({ ok: true });
	});
});
