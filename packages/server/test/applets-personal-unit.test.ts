/** What a person's part stores and schedules is that person's alone: not the admin's, not `run`'s, not another part's. */
import type { AppletDetail, ClientFrame, MemberApplet, UserRole } from "@jeffi/shared/protocol";
import { describe, expect, it, vi } from "vitest";
import { handleAppletFrame, isAppletFrame } from "../src/applets/api.ts";
import type { AppletResult } from "../src/applets/runner.ts";
import { AppletStateStore } from "../src/applets/state-store.ts";
import type { Actor } from "../src/auth/store.ts";
import { SettingsDb } from "../src/store/db.ts";
import { answer, removeDir, tempDir } from "./helpers.ts";
import { ADMIN, content, fullRuns, KIM, SAM, serviceRig } from "./applets-service-rig.ts";

const FIELD = "SAM-PRIVATE-FIELD";
const SETTINGS = {
	personalFields: [{ type: "text", key: "f", name: "F" }],
	sensors: [{ kind: "sensor", key: "s", name: "S" }, { kind: "binary_sensor", key: "b", name: "B" }],
	followUps: [{ key: "fu", name: "Remind" }],
};
const SAMS = 'if (person.name !== "Sam") return; ';
/** Only on an ordinary run: a follow-up does not schedule itself again. */
const ONCE = 'if (ctx.trigger.kind !== "follow_up") ';
const HOLD = 'await tools.http("GET", "http://test.example/a")';
const MINUTE = 60_000;

const actor = (userId: number, role: UserRole, allowedAreas: string[] = []) => ({ userId, role, allowedAreas }) as unknown as Actor;
const OTHERS = [actor(1, "admin"), actor(3, "member"), actor(3, "member", ["kitchen"]), actor(3, "restricted")];

function personalRig() {
	const rig = serviceRig();
	rig.home.connect();
	rig.service.listen();
	const started = (run = "return 1", forPerson = "return 2", settings: Record<string, unknown> = SETTINGS) => {
		const { id } = rig.approved(content(settings, run, forPerson));
		rig.service.start(id, 1);
		return id;
	};
	const detail = (id: number, service = rig.service) => service.read(id, ADMIN) as AppletDetail;
	const idle = async (id: number, service = rig.service) => {
		while (detail(id, service).running || detail(id, service).waiting > 0) await new Promise((wake) => setTimeout(wake, 2));
	};
	const run = async (id: number) => {
		rig.service.trigger(id, "schedule");
		await idle(id);
	};
	/** Move the clock on and wait for what came due. */
	const later = async (id: number, minutes = 1) => {
		rig.advance(rig.clock.at + minutes * MINUTE);
		await idle(id);
	};
	/** The person's parts, the oldest first, as they are stored. */
	const parts = (userId: number, settings = rig.settings) =>
		(settings.db.prepare("SELECT ok, error, value, ai_calls FROM applet_run_parts WHERE user_id = ? ORDER BY run_id").all(userId) as { ok: number; error: string | null; value: string; ai_calls: number }[]).map((p) => ({
			ok: p.ok === 1,
			error: p.error,
			value: JSON.parse(p.value) as unknown,
			aiCalls: p.ai_calls,
		}));
	const runs = (id: number) => fullRuns(rig.service, id).reverse();
	/** A run as the service records it, without a sandbox; a personal follow-up names only the follow-up. */
	const record = (id: number, kind: string, data: unknown, parts: [number, AppletResult][]) => {
		const runId = rig.service.beginRun({ appletId: id, version: 1, trigger: { kind, data }, test: false });
		rig.service.finishRun(runId, ended(null), parts.map(([userId, result]) => ({ userId, ms: 1, result })));
		return runId;
	};
	/** A follow-up as a person's part, or its test run, sets it; without a sandbox. */
	const remind = (id: number, userId: number, test = false) => rig.service.state(id, 1, { test, kind: "manual", userId }).later.schedule("1m", { key: "fu", data: userId === SAM.userId ? "Sam" : "Kim" });
	/** Every frame about the applet that someone who is not Sam can be answered. */
	const shownToOthers = async (id: number) => {
		const shown: unknown[] = [];
		for (const as of OTHERS) {
			const ask = async (frame: Record<string, unknown>) => {
				const message = frame as unknown as ClientFrame;
				if (!isAppletFrame(message)) throw new Error("not an applet frame");
				shown.push(await handleAppletFrame({ applets: rig.service, actor: as, audit: () => {}, toAdmins: () => {} }, message));
			};
			await ask({ type: "applet_list" });
			await ask({ type: "applet_read", id });
			if (as.role !== "admin") continue;
			await ask({ type: "applet_runs", id, limit: 100 });
			for (const { id: runId } of rig.service.runs(id, ADMIN, { limit: 100 }).runs) await ask({ type: "applet_run", runId });
			await ask({ type: "applet_secret_list" });
		}
		return JSON.stringify(shown);
	};
	return { ...rig, started, detail, idle, run, later, parts, runs, record, remind, shownToOthers };
}

/** Rows of any applet table that hold the text and are not Sam's own. */
function rowsNotSams(db: SettingsDb["db"]): string[] {
	const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'applet%'").all() as { name: string }[];
	return tables.flatMap(({ name }) => db.prepare(`SELECT * FROM ${name}`).all().filter((row) => row.user_id !== SAM.userId && JSON.stringify(row).includes(FIELD)).map((row) => `${name}: ${JSON.stringify(row)}`));
}

describe("what a person's part keeps is seen by nobody else", () => {
	const PATHS: [string, string, string][] = [
		["a store key", "return 1", `${SAMS}await store.set(person.fields.f, 1)`],
		["a store value", "return 1", `${SAMS}await store.set("k", person.fields.f)`],
		["a store value that run returns", 'return await store.get("k")', `${SAMS}await store.set("k", person.fields.f)`],
		["a store value that run logs", 'log(await store.get("k"))', `${SAMS}await store.set("k", person.fields.f)`],
		["a store value in run's step and error", 'const v = await store.get("k"); if (v) await step("x " + v, () => { throw new Error("E " + v) })', `${SAMS}await store.set("k", person.fields.f)`],
		["a store value another part reads", "return 1", `const seen = [await store.get("k"), await store.has("k")]; if (person.name === "Sam") await store.set("k", person.fields.f); else return seen`],
		["a sensor value", "return 1", `${SAMS}await expose.sensor("s", person.fields.f)`],
		["a sensor attribute", "return 1", `${SAMS}await expose.sensor("s", 1, { a: person.fields.f })`],
		["follow-up data", "return 1", `${SAMS}${ONCE}await later("1m", { key: "fu", data: person.fields.f })`],
		["follow-up data that run logs", 'if (ctx.trigger.kind === "follow_up") log(ctx.trigger.data.data)', `${SAMS}${ONCE}await later("1m", { key: "fu", data: person.fields.f })`],
		["follow-up data another part's trigger gets", "return 1", `if (ctx.trigger.kind === "follow_up") return ctx.trigger.data; if (person.name === "Sam") await later("1m", { key: "fu", data: person.fields.f })`],
		["its own log", "return 1", `${SAMS}log(person.fields.f)`],
		["its own error", "return 1", `${SAMS}throw new Error(person.fields.f)`],
		["its own step", "return 1", `${SAMS}await step(person.fields.f, () => { throw new Error(person.fields.f) })`],
		["a sensor name in an error", "return 1", `${SAMS}await expose.sensor(person.fields.f, 1)`],
		["an undeclared follow-up in an error", "return 1", `${SAMS}await later("1m", { key: person.fields.f })`],
		["what it returns", "return 1", `${SAMS}return person.fields.f`],
		["a change to shared", "return { a: 1 }", `${SAMS}shared.a = person.fields.f; ctx.inputs.x = person.fields.f`],
	];
	// Real and test runs apart, Kim's part only where another part is the one looking, and a second run only where `run`
	// reads what a part left: a sandbox is what costs time. A follow-up, if one was set, fires after the check.
	it.each(["real", "test"].flatMap((how) => PATHS.map(([what, ...code]) => [`${what}, ${how} runs`, how, ...code] as const)))("%s", async (_what, how, run, forPerson) => {
		const rig = personalRig();
		if (forPerson.startsWith(SAMS)) rig.people.splice(1);
		const id = rig.started(run, forPerson);
		rig.service.savePersonal(id, SAM, { f: FIELD });
		const again = async () => {
			if (how === "real") return rig.run(id);
			rig.service.testRun(id, 1);
			await rig.idle(id);
		};
		await again();
		expect(await rig.shownToOthers(id)).not.toContain(FIELD);
		await rig.later(id);
		if (run.includes("store.get(")) await again();
		expect(await rig.shownToOthers(id)).not.toContain(FIELD);
		expect(rowsNotSams(rig.settings.db)).toEqual([]);
	});
});

describe("a person's store", () => {
	it("is apart from run's and from another person's under the same key", async () => {
		const rig = personalRig();
		const twice = (value: string) => `const before = await store.get("k"); await store.set("k", ${value}); return [before, await store.get("k")]`;
		const id = rig.started(twice('"run"'), twice("person.name"));
		await rig.run(id);
		expect(rig.runs(id)[0]!.value).toEqual([null, "run"]);
		expect([rig.parts(SAM.userId)[0]!.value, rig.parts(KIM.userId)[0]!.value]).toEqual([[null, "Sam"], [null, "Kim"]]);
		const of = (userId?: number) => rig.service.state(id, 1, { test: false, kind: "manual", userId }).store;
		expect([of().get("k"), of(SAM.userId).get("k"), of(KIM.userId).get("k")]).toEqual(["run", "Sam", "Kim"]);
		const sams = of(SAM.userId);
		sams.delete("k");
		expect(sams.has("k")).toBe(false);
		expect(rig.service.state(id, 1).store.get("k")).toBe("run");
		expect(rig.detail(id).store.map((e) => e.key)).toEqual(["k"]);
		expect(rig.detail(id).personalStore).toEqual({ people: 1, bytes: 6 });
	});

	it("takes 100 KB of its own, beside the 1 MB of run's", () => {
		const rig = personalRig();
		const id = rig.started();
		const of = (userId?: number) => rig.service.state(id, 1, { test: false, kind: "manual", userId }).store;
		of().set("big", "x".repeat(1000 * 1024));
		of(SAM.userId).set("a", "x".repeat(60 * 1024));
		expect(() => of(SAM.userId).set("b", "x".repeat(60 * 1024))).toThrow("your store is full (100 KB per person)");
		of(SAM.userId).set("a", "x".repeat(90 * 1024));
		expect(() => of(KIM.userId).set("a", "x".repeat(90 * 1024))).not.toThrow();
		expect(() => of().set("more", "x".repeat(10 * 1024))).not.toThrow();
		expect(rig.detail(id).personalStore).toEqual({ people: 2, bytes: 2 * (90 * 1024 + 3) });
	});

	it("is not counted once expired", () => {
		const rig = personalRig();
		const id = rig.started();
		rig.service.state(id, 1, { test: false, kind: "manual", userId: SAM.userId }).store.set("a", 1, { expires: "1m" });
		rig.clock.at += MINUTE;
		expect(rig.detail(id).personalStore).toEqual({ people: 0, bytes: 0 });
	});
});

describe("expose in forPerson", () => {
	it.each(['await expose.sensor("s", 1)', 'await expose.binary("b", true)'])("is refused: %s", async (call) => {
		const rig = personalRig();
		const id = rig.started("return 1", call);
		await rig.run(id);
		expect(rig.parts(SAM.userId)).toMatchObject([{ ok: false, error: "expose is not available in forPerson: a sensor is seen by everyone" }]);
		expect(rig.detail(id).entities.filter((e) => e.value !== undefined)).toEqual([]);
	});
});

const COUNT = 'await store.set("runs", ((await store.get("runs")) ?? 0) + 1)';
const REMIND = `if (ctx.trigger.kind === "follow_up") return [shared, ctx.trigger.data]; await later("1m", { key: "fu", data: person.name })`;

describe("a person's follow-up", () => {
	const reminded = (name: string) => [null, { followUp: "fu", data: name }];

	it("runs only forPerson, once, for its person, and the record names only the follow-up", async () => {
		const rig = personalRig();
		const id = rig.started(COUNT, SAMS + REMIND);
		await rig.run(id);
		expect(rig.detail(id).followUps).toEqual([{ key: "fu", name: "Remind", dueAt: rig.clock.at + MINUTE, personal: true }]);
		await rig.later(id);
		await rig.later(id);
		expect(rig.service.state(id, 1).store.get("runs")).toBe(1);
		expect(rig.runs(id).slice(1)).toMatchObject([{ ok: true, value: null, log: [], steps: [], trigger: { kind: "follow_up", data: { followUp: "fu" } }, parts: [{ own: false, ok: true }] }]);
		expect(rig.parts(SAM.userId).map((p) => p.value)).toEqual([null, reminded("Sam")]);
		expect(rig.parts(KIM.userId).map((p) => p.value)).toEqual([null]);
		expect(rig.detail(id).followUps).toEqual([]);
	});

	it("is replaced and cancelled only by its own person, and run's by run", async () => {
		const rig = personalRig();
		const id = rig.started();
		const of = (userId?: number) => rig.service.state(id, 1, { test: false, kind: "manual", userId }).later;
		of().schedule("1h", { key: "fu" });
		of(SAM.userId).schedule("1h", { key: "fu" });
		of(SAM.userId).schedule("2h", { key: "fu" });
		of(KIM.userId).schedule("3h", { key: "fu" });
		const due = () => rig.detail(id).followUps.map((f) => [(f.dueAt - rig.clock.at) / MINUTE / 60, f.personal ?? false]);
		expect(due()).toEqual([[1, false], [2, true], [3, true]]);
		expect(of().cancel("fu")).toBe(true);
		expect(of().cancel("fu")).toBe(false);
		expect(of(KIM.userId).cancel("fu")).toBe(true);
		expect(due()).toEqual([[2, true]]);
	});

	it("fires after a restart, for its person", async () => {
		const rig = personalRig();
		const id = rig.started(COUNT, REMIND);
		rig.remind(id, SAM.userId);
		rig.remind(id, KIM.userId);
		const next = rig.restart();
		next.home.connect();
		next.service.listen();
		next.advance(rig.clock.at + MINUTE);
		await rig.idle(id, next.service);
		expect(rig.parts(SAM.userId, next.settings).map((p) => p.value)).toEqual([reminded("Sam")]);
		expect(rig.parts(KIM.userId, next.settings).map((p) => p.value)).toEqual([reminded("Kim")]);
		expect(next.service.state(id, 1).store.get("runs")).toBe(null);
	});

	it("whose run cannot begin neither holds back nor loses another person's with the same name and time", async () => {
		const rig = personalRig();
		const id = rig.started(COUNT, REMIND);
		rig.remind(id, SAM.userId);
		rig.remind(id, KIM.userId);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		rig.settings.db.exec(`CREATE TEMP TRIGGER stuck BEFORE DELETE ON applet_followups WHEN OLD.user_id = ${SAM.userId} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
		await rig.later(id);
		expect(rig.parts(KIM.userId).map((p) => p.value)).toEqual([reminded("Kim")]);
		expect(rig.parts(SAM.userId)).toHaveLength(0);
		expect(rig.detail(id).followUps).toHaveLength(1);
		expect(warn).toHaveBeenCalledTimes(1);
		rig.settings.db.exec("DROP TRIGGER stuck");
		await rig.later(id);
		expect(rig.parts(SAM.userId).map((p) => p.value)).toEqual([reminded("Sam")]);
		warn.mockRestore();
	});

	it("waits for a version switch, and then fires once", async () => {
		const rig = personalRig();
		rig.people.splice(1);
		const id = rig.started(`if (ctx.trigger.kind === "event") ${HOLD}`, `if (ctx.trigger.kind === "event") return; ${REMIND}`);
		rig.approved(content({ ...SETTINGS, change: "Two" }, "return 1", REMIND), id);
		rig.remind(id, SAM.userId);
		rig.service.trigger(id, "event");
		await rig.http.calls(1);
		const switched = rig.service.stopThenStart(id, 2);
		rig.advance(rig.clock.at + MINUTE);
		expect(rig.detail(id)).toMatchObject({ waiting: 0, followUps: [{ personal: true }] });
		rig.http.release();
		await switched;
		await rig.later(id, 0);
		await rig.idle(id);
		expect(rig.runs(id).filter((r) => r.trigger.kind === "follow_up").map((r) => r.version)).toEqual([2]);
		expect(rig.detail(id).followUps).toEqual([]);
	});

	it("runs after the daily limit, without AI, and otherwise has the AI limits of one part", async () => {
		const rig = personalRig();
		const id = rig.started("return 1", 'for (let i = 0; i < 3; i++) await ai.text("x")');
		rig.faux.setResponses(Array.from({ length: 2 }, () => answer("hi")));
		rig.people.splice(1);
		rig.remind(id, SAM.userId);
		await rig.later(id);
		expect(rig.parts(SAM.userId)[0]).toMatchObject({ ok: false, error: "AI limit reached: 2 calls", aiCalls: 2 });
		rig.remind(id, SAM.userId);
		rig.service.setDailyAiTokens(id, 1);
		expect(rig.detail(id).on).toBe(false);
		await rig.later(id);
		expect(rig.parts(SAM.userId)[1]).toMatchObject({ ok: false, error: "AI limit reached: 0 tokens", aiCalls: 0 });
	});

	it("of a test run is apart from the real one, and runs as a test", async () => {
		const rig = personalRig();
		rig.people.splice(1);
		const id = rig.started(COUNT, REMIND);
		rig.remind(id, SAM.userId);
		rig.service.testRun(id, 1);
		await rig.idle(id);
		expect(rig.detail(id).followUps.map((f) => [f.testVersion ?? "real", f.personal])).toEqual([["real", true], [1, true]]);
		await rig.later(id);
		expect(rig.runs(id).filter((r) => r.trigger.kind === "follow_up").map((r) => r.test).sort()).toEqual([false, true]);
		expect(rig.detail(id).followUps).toEqual([]);
	});

	it("is cancelled by Stop", async () => {
		const rig = personalRig();
		const id = rig.started(COUNT, REMIND);
		await rig.run(id);
		rig.service.stop(id);
		expect(rig.detail(id).followUps).toEqual([]);
		await rig.later(id);
		expect(rig.runs(id)).toHaveLength(1);
	});

	it("of a disabled account does not run, and is dropped when due", async () => {
		const rig = personalRig();
		const id = rig.started(COUNT, REMIND);
		await rig.run(id);
		rig.people.shift(); // Sam is disabled: `people` has the active accounts only
		expect(rig.detail(id).followUps).toHaveLength(2);
		await rig.later(id);
		expect(rig.detail(id).followUps).toEqual([]);
		expect(rig.runs(id)).toHaveLength(2);
		expect(rig.parts(SAM.userId)).toHaveLength(1);
		expect(rig.parts(KIM.userId)).toHaveLength(2);
	});

	it("and what the person stored go with a deleted account", async () => {
		const rig = personalRig();
		const id = rig.started(COUNT, `await store.set("k", 1); ${REMIND}`);
		await rig.run(id);
		rig.settings.db.prepare("DELETE FROM users WHERE id = ?").run(SAM.userId);
		expect(rig.detail(id).followUps).toHaveLength(1);
		expect(rig.detail(id).personalStore.people).toBe(1);
		expect(rig.service.state(id, 1).store.get("runs")).toBe(1);
		expect(() => rig.service.state(id, 1, { test: false, kind: "manual", userId: SAM.userId }).store.set("k", 1)).toThrow("FOREIGN KEY");
	});

	it.each([
		["keeps it when the new version declares it and has a forPerson", content({ ...SETTINGS, change: "Two" }, "return 1", "return 2"), [false, true, true]],
		["drops it without a forPerson, and keeps run's", content({ change: "Two", followUps: SETTINGS.followUps }), [false]],
		["drops it when the new version does not declare it", content({ change: "Two" }, "return 1", "return 2"), []],
	])("Start vN %s", async (_what, next, kept) => {
		const rig = personalRig();
		const id = rig.started('await later("1h", { key: "fu" })', 'await later("1h", { key: "fu" })');
		await rig.run(id);
		rig.approved(next, id);
		rig.service.start(id, 2);
		expect(rig.detail(id).followUps.map((f) => f.personal ?? false)).toEqual(kept);
	});
});

const ended = (value: string | null): AppletResult => ({ ok: true, value, returned: null, steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 });
const failedPart: AppletResult = { ok: false, error: "no", steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 };

describe("personal follow-ups and what is kept", () => {
	it("more than 200 of one person's drop neither a person's result nor the last ordinary run", () => {
		const rig = personalRig();
		const id = rig.started();
		const at = rig.clock.at;
		let kept: number[] = [];
		rig.settings.transaction(() => {
			/** An ordinary run a minute after the one before. */
			const ordinary = (sams: AppletResult, kims: AppletResult) => {
				const runId = rig.record(id, "schedule", null, [[SAM.userId, sams], [KIM.userId, kims]]);
				rig.clock.at += MINUTE;
				return runId;
			};
			// Sam's result, Kim's result, and the last ordinary run, which holds neither.
			kept = [ordinary(ended("Brief for Sam"), failedPart), ordinary(failedPart, ended("Brief for Kim")), ordinary(failedPart, failedPart)];
			// Reminders that return nothing: they are no result of Sam's.
			for (let i = 0; i < 205; i++) rig.record(id, "follow_up", { followUp: "fu" }, [[SAM.userId, ended(null)]]);
		});
		const result = (viewer: typeof SAM) => (rig.service.read(id, viewer) as MemberApplet).result;
		expect(result(SAM)).toEqual({ value: "Brief for Sam", at });
		expect(result(KIM)).toEqual({ value: "Brief for Kim", at: at + MINUTE });
		expect(rig.runs(id).map((r) => r.id).slice(0, -200)).toEqual(kept);
		expect(rig.service.list(ADMIN)).toMatchObject([{ lastRun: { startedAt: at + 2 * MINUTE, ok: true } }]);
	});

	it("leave a failed run as the last run, also when that was run's own follow-up without data", async () => {
		const rig = personalRig();
		rig.people.splice(1);
		const id = rig.started(
			'if (ctx.trigger.kind === "follow_up") throw new Error("x"); await later("1m", { key: "fu" })',
			'if (ctx.trigger.kind !== "follow_up") await later("2m", { key: "fu" })',
		);
		await rig.run(id);
		await rig.later(id);
		const failed = rig.detail(id).lastRun;
		expect(failed).toMatchObject({ ok: false });
		await rig.later(id);
		expect(rig.runs(id)).toHaveLength(3);
		expect(rig.detail(id).lastRun).toEqual(failed);
	});
});

/** An ordinary run gives "Brief", or nothing for an event; a follow-up does what its data says. */
const PART = `if (ctx.trigger.kind !== "follow_up") return ctx.trigger.kind === "event" ? undefined : "Brief";
const what = ctx.trigger.data.data; if (what === "fail") throw new Error("x"); if (what !== "nothing") return what`;

describe.each(["run", "a part"])("a follow-up set by %s", (setBy) => {
	/** With the brief of an earlier ordinary run, as recorded. */
	function setup() {
		const rig = personalRig();
		rig.people.splice(1);
		const id = rig.started("return 1", PART);
		rig.record(id, "schedule", null, [[SAM.userId, ended("Brief")]]);
		const fire = async (data: string) => {
			const userId = setBy === "run" ? undefined : SAM.userId;
			rig.service.state(id, 1, { test: false, kind: "manual", userId }).later.schedule("1m", { key: "fu", data });
			await rig.later(id);
		};
		const result = () => (rig.service.read(id, SAM) as MemberApplet).result;
		return { fire, result, brief: result()! };
	}

	it("that returns nothing keeps the last result", async () => {
		const { fire, result, brief } = setup();
		expect(brief.value).toBe("Brief");
		await fire("nothing");
		expect(result()).toEqual(brief);
	});

	it("that returns a text replaces the last result, and one that returns nothing keeps that too", async () => {
		const { fire, result } = setup();
		await fire("New");
		const replaced = result();
		expect(replaced?.value).toBe("New");
		await fire("nothing");
		expect(result()).toEqual(replaced);
	});

	it('that fails leaves the last result, one that returns "" clears it', async () => {
		const { fire, result, brief } = setup();
		await fire("fail");
		expect(result()).toEqual(brief);
		await fire("");
		expect(result()?.value).toBe("");
	});
});

describe("an ordinary run that returns nothing", () => {
	it("clears the person's last result", async () => {
		const rig = personalRig();
		rig.people.splice(1);
		const id = rig.started("return 1", PART);
		const result = () => (rig.service.read(id, SAM) as MemberApplet).result;
		await rig.run(id);
		expect(result()?.value).toBe("Brief");
		rig.service.trigger(id, "event");
		await rig.idle(id);
		expect(result()?.value).toBeNull();
	});
});

describe("the applet tables", () => {
	it("keys store and follow-ups by person", async () => {
		const dir = await tempDir("jeffi-applets-");
		try {
			const jeffi = SettingsDb.open(dir);
			const { db } = jeffi;
			db.exec("INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (2, 'sam', 'x', 'member', 1, 1); INSERT INTO applets (id, slug) VALUES (1, 'a')");
			const kept = new AppletStateStore(db, () => 0);
			for (const userId of [undefined, 2]) {
				kept.setValue(1, "k", JSON.stringify(userId ?? "run"), undefined, userId);
				kept.setFollowUp(1, "fu", 1, null, { userId });
			}
			expect([kept.getValue(1, "k"), kept.getValue(1, "k", 2)]).toEqual(['"run"', "2"]);
			expect(kept.followUps(1)).toHaveLength(2);
			expect(() => kept.setValue(1, "k", "1", undefined, 9)).toThrow("FOREIGN KEY");
			expect(() => kept.setFollowUp(1, "fu", 1, null, { userId: 9 })).toThrow("FOREIGN KEY");
			db.exec("DELETE FROM users WHERE id = 2");
			expect([kept.getValue(1, "k"), kept.getValue(1, "k", 2)]).toEqual(['"run"', undefined]);
			expect(kept.followUps(1)).toEqual([expect.not.objectContaining({ userId: 2 })]);
			jeffi.close();
		} finally {
			await removeDir(dir);
		}
	});
});
