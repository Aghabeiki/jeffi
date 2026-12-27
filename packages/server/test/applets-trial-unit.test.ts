/** A try reaches nothing real, does what a real run does, keeps its own time and stays in its limits. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseContent } from "../src/applets/model.ts";
import { AppletStateStore } from "../src/applets/state-store.ts";
import { copyStore } from "../src/applets/state.ts";
import { type TrialAnswer, type TrialRun, tryVersion } from "../src/applets/trial.ts";
import { writeTrial } from "../src/applets/trial-answer.ts";
import { redactText } from "../src/guard/redact.ts";
import { SecretMask } from "../src/vault/mask.ts";
import { BUILTIN_SKILLS_DIR } from "../src/memory/skills.ts";
import { appletRig, heldLimit } from "./applets-rig.ts";
import { ADMIN, content, fullRuns } from "./applets-service-rig.ts";
import { by, outsideFences, trialRig } from "./applets-trial-rig.ts";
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

	it("needs nothing of the applets but the version and which secrets are set", async () => {
		const rig = trialRig();
		const id = rig.draft(EVERYTHING.settings, EVERYTHING.run, EVERYTHING.forPerson);
		const version = rig.service.versionFor(id);
		// Any other use of the database, the people or a secret would now throw.
		rig.service.close();
		rig.settings.close();
		const closed = vi.spyOn(DatabaseSync.prototype, "close");
		const trial = await tryVersion({ ...rig.deps, applets: { versionFor: () => version, storeCopy: () => rig.service.storeCopy(id), secrets: { isSet: () => false } } }, { id, runs: [{ answers: EVERY_ANSWER }] });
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

/** A rig whose daemon redaction holds a vault value, and a way to put entries in an applet's store. */
function storeRig() {
	const vault = new SecretMask();
	vault.add(["vault-VALUE-5"]);
	const rig = trialRig({ redact: (text) => redactText(vault.apply(text)) });
	const kept = new AppletStateStore(rig.settings.db, () => rig.clock.at);
	const put = (id: number, entries: Record<string, unknown>, userId?: number, expiresAt?: number) => {
		for (const [key, value] of Object.entries(entries)) kept.setValue(id, key, JSON.stringify(value), expiresAt, userId);
	};
	return { ...rig, kept, put };
}

const PRIVATE = ["login-TOKEN-1", "jar-COOKIE-2", "bare-AUTH-3", "deep-TOKEN-4", "vault-VALUE-5", "applet-SECRET-6", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "older-SECRET-8", "sam-OWN-7"];
const spread = (text: string) => text.split("").join(" ");

describe("a copy of the real store", () => {
	function filled() {
		const rig = storeRig();
		rig.service.secrets.set("api_key", "applet-SECRET-6");
		rig.service.secrets.set("old_key", "older-SECRET-8");
		// Only the version kept from before declares this one.
		const { id } = rig.approved(content({ secrets: ["old_key"] }));
		rig.service.draft(
			content(
				{ secrets: ["api_key"] },
				`const seen = {};
				for (const key of ["token", "session", "auth", "login", "note", "echo", "model", "before", "for applet_SECRET-6", "by vault_VALUE-5", "map", "count", "mine"]) seen[key] = await store.get(key.replace("_", "-"));
				const text = JSON.stringify(seen);
				await store.set("count", 100);
				return [text, text.split("").join(" "), await store.has("mine")]`,
			),
			id,
		);
		rig.put(id, {
			token: "login-TOKEN-1",
			session: { cookie: "jar-COOKIE-2" },
			auth: "bare-AUTH-3",
			login: { token: "deep-TOKEN-4", user: "alex" },
			note: "the door code is vault-VALUE-5",
			echo: "sent applet-SECRET-6 today",
			model: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
			before: ["older-SECRET-8"],
			"for applet-SECRET-6": 1,
			"by vault-VALUE-5": 2,
			map: { "vault-VALUE-5": 3 },
			count: 5,
		});
		rig.put(id, { mine: "sam-OWN-7", token: "sam-OWN-7" }, 2);
		return { ...rig, id };
	}

	it("hides secrets from the tried code, not only from the answer, and leaves the real one as it was", async () => {
		const rig = filled();
		const before = dump(rig.settings.db);
		const trial = await rig.go(rig.id, [{}], { real_store: true });
		const [text, spelled, mine] = trial.runs[0]!.returned as [string, string, boolean];
		const everything = `${JSON.stringify(trial)}\n${text}\n${writeTrial(trial)}`;
		for (const value of PRIVATE) {
			expect(everything).not.toContain(value);
			expect(everything).not.toContain(spread(value));
		}
		expect(spelled).toContain("a l e x");
		expect(JSON.parse(text)).toMatchObject({ count: 5, token: "[REDACTED]", login: { user: "alex" }, mine: null, map: null, "for applet_SECRET-6": null });
		expect(mine).toBe(false);
		expect(trial.realStore).toEqual({ entries: 9, hidden: 8, leftOut: 3 });
		expect(outsideFences(writeTrial(trial))).toContain(
			"The store began as a copy of the real store, with 9 entries. 8 of them had something hidden, so the applet may act differently there. 3 more were left out, since their keys hold a secret. Nothing was changed in the real one.",
		);
		expect(dump(rig.settings.db)).toEqual(before);
	});

	it("is not made unless asked for, and says nothing then", async () => {
		const rig = filled();
		const trial = await rig.go(rig.id);
		expect(JSON.parse((trial.runs[0]!.returned as string[])[0]!)).toMatchObject({ count: null });
		expect(writeTrial(trial)).not.toContain("copy of the real store");
	});

	it("keeps each entry's expiry by the try's clock, with what `store` gives on top", async () => {
		const rig = storeRig();
		const id = rig.draft({}, 'return [await store.get("short"), await store.get("over"), await store.get("given")]');
		const inAnHour = rig.clock.at + 3_600_000;
		rig.put(id, { short: "s", over: "real" }, undefined, inAnHour);
		rig.put(id, { gone: "g" }, undefined, rig.clock.at - 1);
		const at = (ms: number) => ({ at: new Date(ms).toISOString() });
		const trial = await rig.go(id, [at(rig.clock.at), at(inAnHour + 1000)], { real_store: true, store: { over: "mine", given: 1 } });
		expect(trial.runs.map((r) => r.returned)).toEqual([["s", "mine", 1], [null, "mine", 1]]);
		expect(trial.realStore).toEqual({ entries: 2, hidden: 0, leftOut: 0 });
	});

	it("starts over a store at its limit, also when what is hidden takes more room than it did", async () => {
		const rig = storeRig();
		const id = rig.draft({}, 'return [(await store.get("big3")).length, await store.get("password_0")]');
		for (let i = 0; i < 4; i++) rig.put(id, { [`big${i}`]: "ab ".repeat(87_000) });
		for (let i = 0; i < 200; i++) rig.put(id, { [`password_${i}`]: "abcd" });
		const trial = await rig.go(id, [{}], { real_store: true, store: { extra: "y".repeat(10_000) } });
		expect(trial.runs[0]).toMatchObject({ ok: true, returned: [261_000, "[REDACTED]"] });
		expect(trial.realStore).toMatchObject({ entries: 204, hidden: 200 });
	});
});

describe("what a copy of the store hides more than a run's record", () => {
	const S = "Qx7Lm2Rt9Vb4Kp1Z";
	const UNDER_A_NAME: [string, unknown][] = [
		["token", { value: S, expires: 5 }],
		["auth", { access: S, refresh: S }],
		["cookies", { JSESSIONID: S }],
		["cookie", { value: S }],
		["session", { id: S, data: [{ n: 918273645 }] }],
		["password", { current: S }],
		["tokens", [{ value: S }]],
		["holder", { my_credentials: { user: S } }],
	];

	it.each(UNDER_A_NAME)("hides every text and number under %s, whatever the inner names", (key, value) => {
		const rig = storeRig();
		const id = rig.draft({}, "return 1");
		rig.put(id, { [key]: value });
		const { entries, hidden } = rig.service.storeCopy(id);
		expect(entries[0]!.json).not.toMatch(/Qx7Lm2|918273645|:5/);
		expect(hidden).toBe(1);
	});

	it("masks an applet secret of 8 characters or more that no kept version declares", () => {
		const rig = storeRig();
		rig.service.secrets.set("pruned", "left-SECRET-9");
		rig.service.secrets.set("short", "tiny-1");
		const id = rig.draft({}, "return 1");
		rig.put(id, { note: "was left-SECRET-9", other: "tiny-1 stays" });
		const { entries, hidden } = rig.service.storeCopy(id);
		expect(entries.map((e) => e.json)).toEqual(['"was ***"', '"tiny-1 stays"']);
		expect(hidden).toBe(1);
	});

	it("is not made of more than 5,000 entries", () => {
		const entries = Array.from({ length: 5001 }, (_, i) => ({ key: `k${i}`, json: "1" }));
		const none = { declared: [], all: [] };
		expect(() => copyStore(entries, none, (text) => text)).toThrow("The store has more than 5,000 entries, so it is not copied. Leave real_store out.");
		expect(copyStore(entries.slice(1), none, (text) => text).entries).toHaveLength(5000);
	});
});

describe("which version a try runs", () => {
	function versions() {
		const rig = trialRig();
		const { id } = rig.approved(content({}, "return 'one'"));
		rig.service.start(id, 1);
		rig.approved(content({}, "return 'two'"), id);
		rig.service.draft(content({}, "return 'three'"), id);
		const tried = async (version?: number) => {
			const text = await rig.read(id, [{}], version === undefined ? {} : { version });
			return [text.split("\n")[1]!.replace(/, hash \w+/, ""), /"returned":"(\w+)"/.exec(text)![1]];
		};
		return { ...rig, id, tried };
	}

	it("is the draft, else the active one, else the newest approved, or the one named, and says which", async () => {
		const rig = versions();
		const before = dump(rig.settings.db);
		expect(await rig.tried()).toEqual(["Draft v3, revision 3.", "three"]);
		expect(await rig.tried(1)).toEqual(["Active version v1, revision 1.", "one"]);
		expect(await rig.tried(2)).toEqual(["Version v2, revision 2.", "two"]);
		expect(dump(rig.settings.db)).toEqual(before);
		rig.service.reject(rig.id, "owner");
		expect(await rig.tried()).toEqual(["Active version v1, revision 1. No version was named and there is no draft, so the active version ran.", "one"]);

		const never = rig.approved(content({ name: "Never started" }, "return 'x'")).id;
		expect(await rig.read(never)).toContain("No version was named and there is no draft, so the newest approved one ran.");
		await expect(rig.go(never, [by("schedule")])).rejects.toThrow("Run 1: this version has no schedule trigger.");
	});

	it("refuses one that is not there with those that are, also after it was pruned", async () => {
		const rig = versions();
		await expect(rig.go(rig.id, [{}], { version: 9 })).rejects.toThrow("there is no v9. It has: v3 (draft), v2 (approved), v1 (active).");
		for (let i = 0; i < 4; i++) rig.approved(content({}, `return 'n${i}'`), rig.id);
		await expect(rig.go(rig.id, [{}], { version: 2 })).rejects.toThrow("there is no v2. It has: v6 (approved), v5 (approved), v4 (approved), v1 (active).");
		rig.service.delete(rig.id, "owner");
		await expect(rig.go(rig.id, [{}], { version: 1 })).rejects.toThrow("there is no such applet");
	});
});
