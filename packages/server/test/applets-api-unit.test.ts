/** The applet frames: what each kind of account is answered, the version switch, run pages, live changes and secrets. */
import type { AppletDetail, AppletRunPage, AppletRunView, AppletServerFrame, AppletSummary, ClientFrame, MemberApplet, UserRole } from "@jeffi/shared/protocol";
import { APPLET_FRAME_TYPES, APPLET_MEMBER_FRAME_TYPES } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleAppletFrame, isAppletFrame, watchApplets } from "../src/applets/api.ts";
import type { AppletResult } from "../src/applets/runner.ts";
import type { Actor } from "../src/auth/store.ts";
import { MEMBER_FRAMES } from "../src/api/frames.ts";
import { answer } from "./helpers.ts";
import { ADMIN, content, serviceRig } from "./applets-service-rig.ts";

const HOLD = 'await tools.http("GET", "http://test.example/a")';
const SENSOR = { kind: "sensor", key: "next", name: "Next bin" };
const PERSONAL = { personalFields: [{ type: "text", key: "station", name: "Station" }] };
const NOTHING = "there is no such applet";
const NOT_STARTED = (id: number) => ({ type: "applet_switch_failed", id, name: "Bin day", message: "v2 was not started: the applet was stopped." });

const actor = (userId: number, role: UserRole, allowedAreas: string[] = []) => ({ userId, role, allowedAreas, displayName: `User ${userId}` }) as unknown as Actor;
const OWNER = actor(1, "admin");
const SAM = actor(2, "member");
/** Kim, three ways. */
const LIMITED = [actor(3, "member", ["kitchen"]), actor(3, "restricted")];

afterEach(() => void vi.useRealTimers());

function apiRig() {
	const rig = serviceRig();
	const audit: string[] = [];
	const pushed: AppletServerFrame[] = [];
	const send = async <T = unknown>(frame: Record<string, unknown>, as: Actor = OWNER, on = rig.service): Promise<T> => {
		const message = { reqId: "r", ...frame } as unknown as ClientFrame;
		if (!isAppletFrame(message)) throw new Error("not an applet frame");
		return (await handleAppletFrame({ applets: on, actor: as, audit: (note) => audit.push(note), toAdmins: (f) => pushed.push(f) }, message)) as T;
	};
	const started = (settings: Record<string, unknown> = {}, run = "return 1", forPerson?: string) => {
		const { id } = rig.approved(content(settings, run, forPerson));
		rig.service.start(id, 1);
		return id;
	};
	const detail = (id: number) => rig.service.read(id, ADMIN) as AppletDetail;
	const idle = async (id: number) => {
		while (detail(id).running || detail(id).waiting > 0) await new Promise((wake) => setTimeout(wake, 2));
	};
	return { ...rig, send, started, detail, idle, audit, pushed };
}

describe("applet frames", () => {
	it("lets everyone signed in send only the three member frames", () => {
		const open = [...APPLET_FRAME_TYPES].filter((type) => MEMBER_FRAMES.has(type));
		expect(open).toEqual(["applet_list", "applet_read", "applet_fields"]);
		expect(APPLET_MEMBER_FRAME_TYPES).toEqual(open);
	});

	it("refuses a missing or wrong field and says which, and ignores one nobody asked for", async () => {
		const rig = apiRig();
		const id = rig.started();
		for (const [frame, error] of [
			[{ type: "applet_read" }, /id/],
			[{ type: "applet_read", id: "1" }, /\/id/],
			[{ type: "applet_fields", id, fields: [] }, /\/fields/],
			[{ type: "applet_approve", id, revision: 1 }, /hash/],
			[{ type: "applet_start", id }, /version/],
			[{ type: "applet_pin", id, version: 1, pinned: "yes" }, /\/pinned/],
			[{ type: "applet_model", id, thinking: "lots" }, /\/thinking/],
			[{ type: "applet_limit", id, dailyAiTokens: "5" }, /\/dailyAiTokens/],
			[{ type: "applet_input", id, key: "a", value: true }, /\/value/],
			[{ type: "applet_runs", id, limit: 101 }, /\/limit/],
			[{ type: "applet_run" }, /runId/],
			[{ type: "applet_secret_set", name: "a" }, /value/],
			[{ type: "applet_secret_delete", name: "" }, /\/name/],
		] as const) {
			await expect(rig.send(frame)).rejects.toThrow(error);
		}
		await expect(rig.send({ type: "applet_list", userId: 99 })).resolves.toHaveLength(1);
	});

	it("answers an admin's frames, and audits each change by name and version", async () => {
		const rig = apiRig();
		rig.faux.setResponses([answer("hi")]);
		const draft = rig.service.draft(content({ inputs: [{ type: "number", key: "hours", name: "Hours", default: 1 }] }));
		const id = draft.id;
		await rig.send({ type: "applet_approve", id, revision: draft.revision, hash: draft.hash });
		await rig.send({ type: "applet_start", id, version: 1 });
		await rig.send({ type: "applet_input", id, key: "hours", value: 5 });
		await rig.send({ type: "applet_pin", id, version: 1, pinned: true });
		await rig.send({ type: "applet_pin", id, version: 1, pinned: false });
		await rig.send({ type: "applet_limit", id, dailyAiTokens: 1000 });
		// "max" passes the frame check: the refusal, if any, is the model's, not the frame's.
		await expect(rig.send({ type: "applet_model", id, thinking: "max" })).rejects.toThrow(/does not support thinking level max/);
		await rig.send({ type: "applet_model", id, thinking: null });
		await expect(rig.send({ type: "applet_test", id, version: 1 })).resolves.toEqual({ requested: "started" });
		await rig.idle(id);
		await expect(rig.send({ type: "applet_restore", id, version: 1 })).resolves.toMatchObject({ id, version: 2 });
		await rig.send({ type: "applet_reject", id });
		await rig.send({ type: "applet_stop", id });
		expect(await rig.send<AppletDetail>({ type: "applet_read", id })).toMatchObject({ on: false, inputs: { hours: 5 }, dailyAiTokens: 1000 });
		await rig.send({ type: "applet_delete", id });
		expect(await rig.send({ type: "applet_list" })).toEqual([]);
		expect(rig.audit).toEqual([
			'approved applet "Bin day" v1',
			'started applet "Bin day" v1',
			'set the input hours of applet "Bin day"',
			'pinned applet "Bin day" v1',
			'unpinned applet "Bin day" v1',
			'set the daily AI limit of applet "Bin day" to 1000 tokens',
			'changed the model of applet "Bin day"',
			'test run of applet "Bin day" v1',
			'restored applet "Bin day" v1 as the draft v2',
			'rejected the draft v2 of applet "Bin day"',
			'stopped applet "Bin day"',
			'deleted applet "Bin day"',
		]);
		for (const type of ["applet_read", "applet_delete", "applet_runs", "applet_stop"]) await expect(rig.send({ type, id })).rejects.toThrow(NOTHING);
		await expect(rig.send({ type: "applet_run", runId: 999 })).rejects.toThrow("there is no such run");
	});
});

describe("a dropped test run", () => {
	it("is not audited", async () => {
		const rig = apiRig();
		const id = rig.started({}, HOLD);
		rig.service.trigger(id, "schedule");
		await rig.http.calls(1);
		for (let i = 0; i < 10; i++) await rig.send({ type: "applet_test", id, version: 1 });
		expect(rig.audit).toHaveLength(10);
		await expect(rig.send({ type: "applet_test", id, version: 1 })).resolves.toEqual({ requested: "dropped" });
		expect(rig.audit).toHaveLength(10);
		rig.service.stop(id);
		rig.http.release();
		await rig.idle(id);
	});
});

describe("who sees what", () => {
	/** A sensor only, a sensor and a personal part, a personal part only, neither. All started, the first two run once. */
	async function four() {
		const rig = apiRig();
		const ids = [
			rig.started({ name: "sensor", sensors: [SENSOR] }, 'await expose.sensor("next", "SENSOR-VALUE")'),
			rig.started({ name: "both", sensors: [SENSOR], ...PERSONAL }, 'await expose.sensor("next", "BOTH-VALUE")', "return `hello ${person.name} ${person.fields.station}`"),
			rig.started({ name: "personal", ...PERSONAL }, "return 1", "return `only ${person.name}`"),
			rig.started({ name: "neither" }),
		] as const;
		await rig.send({ type: "applet_fields", id: ids[1], fields: { station: "SAM-STATION" } }, SAM);
		await rig.send({ type: "applet_fields", id: ids[1], fields: { station: "KIM-STATION" }, userId: 2 }, LIMITED[0]);
		// Side by side; only these two have values and results that are asserted on.
		for (const id of ids.slice(0, 2)) rig.service.trigger(id, "schedule");
		for (const id of ids.slice(0, 2)) await rig.idle(id);
		return { ...rig, ids };
	}
	const names = (list: (AppletSummary | MemberApplet)[]) => list.map((a) => a.name).sort();

	it("gives an admin every applet, and of other people's parts only that they ran", async () => {
		const rig = await four();
		const [, both] = rig.ids;
		expect(names(await rig.send<AppletSummary[]>({ type: "applet_list" }))).toEqual(["both", "neither", "personal", "sensor"]);
		const [summary] = (await rig.send<AppletRunPage>({ type: "applet_runs", id: both })).runs;
		const run = await rig.send<AppletRunView>({ type: "applet_run", runId: summary!.id });
		expect(run.parts.map((p) => [p.own, p.ok])).toEqual([
			[false, true],
			[false, true],
		]);
		const everything = JSON.stringify([await rig.send({ type: "applet_read", id: both }), await rig.send({ type: "applet_list" }), summary, run]);
		for (const hidden of ["SAM-STATION", "KIM-STATION", "hello Sam", "hello Kim"]) expect(everything).not.toContain(hidden);
	});

	it("gives a whole-home member the sensors and their own part, and nobody else's", async () => {
		const rig = await four();
		const [sensor, both] = rig.ids;
		const list = await rig.send<MemberApplet[]>({ type: "applet_list" }, SAM);
		expect(names(list)).toEqual(["both", "personal", "sensor"]);
		const read = await rig.send<MemberApplet>({ type: "applet_read", id: both, userId: 3 }, SAM);
		expect(read).toMatchObject({ sensors: [{ name: "Next bin", value: "BOTH-VALUE" }], fields: { station: "SAM-STATION" }, result: { value: "hello Sam SAM-STATION" } });
		expect(await rig.send<MemberApplet>({ type: "applet_read", id: sensor }, SAM)).toMatchObject({ sensors: [{ value: "SENSOR-VALUE" }] });
		expect(JSON.stringify([list, read])).not.toContain("KIM-STATION");
		expect(JSON.stringify([list, read])).not.toContain("hello Kim");
		expect(read).not.toHaveProperty("versions");
	});

	it("gives a room-limited or restricted account its own part of personal applets, and never a sensor", async () => {
		const rig = await four();
		const [, both] = rig.ids;
		for (const kim of LIMITED) {
			const list = await rig.send<MemberApplet[]>({ type: "applet_list" }, kim);
			expect(names(list)).toEqual(["both", "personal"]);
			expect(list.flatMap((a) => a.sensors)).toEqual([]);
			const read = await rig.send<MemberApplet>({ type: "applet_read", id: both }, kim);
			expect(read).toMatchObject({ sensors: [], fields: { station: "KIM-STATION" }, result: { value: "hello Kim KIM-STATION" } });
			const shown = JSON.stringify([list, read]);
			for (const hidden of ["BOTH-VALUE", "SENSOR-VALUE", "Next bin", "SAM-STATION", "hello Sam"]) expect(shown).not.toContain(hidden);
		}
	});

	it("answers about an applet someone may not see as about none, for read and for save", async () => {
		const rig = await four();
		const [sensor, , , neither] = rig.ids;
		const unstarted = rig.approved(content({ name: "unstarted", ...PERSONAL }, "return 1", "return 2")).id;
		const hidden = [...LIMITED.map((kim) => [kim, sensor] as const), ...LIMITED.map((kim) => [kim, neither] as const), [SAM, neither] as const, [SAM, unstarted] as const, [SAM, 999] as const];
		for (const [who, id] of hidden) {
			await expect(rig.send({ type: "applet_read", id }, who)).rejects.toThrow(new Error(NOTHING));
			await expect(rig.send({ type: "applet_fields", id, fields: {} }, who)).rejects.toThrow(new Error(NOTHING));
		}
		await expect(rig.send({ type: "applet_fields", id: sensor, fields: {} }, SAM)).rejects.toThrow("no personal part");
	});
});

describe("stop, then start", () => {
	/** v1 holds its run open; v2 is approved. */
	async function held() {
		const rig = apiRig();
		const id = rig.started({}, HOLD);
		rig.approved(content({ change: "Two" }, "return 2"), id);
		rig.service.trigger(id, "schedule");
		await rig.http.calls(1);
		return { ...rig, id };
	}

	it("answers a known error on the request", async () => {
		const rig = await held();
		await expect(rig.send({ type: "applet_switch", id: rig.id, version: 7 })).rejects.toThrow("v7 is not an approved version");
		await rig.send({ type: "applet_switch", id: rig.id, version: 2 });
		await expect(rig.send({ type: "applet_switch", id: rig.id, version: 2 })).rejects.toThrow("v2 starts when the current run ends.");
		expect(rig.pushed).toEqual([]);
		rig.http.release();
	});

	it("answers at once while it waits, shows what starts next, and then starts it", async () => {
		const rig = await held();
		await rig.send({ type: "applet_switch", id: rig.id, version: 2 });
		expect((await rig.send<AppletSummary[]>({ type: "applet_list" }))[0]).toMatchObject({ activeVersion: 1, nextVersion: 2, running: true });
		expect(await rig.send<AppletDetail>({ type: "applet_read", id: rig.id })).toMatchObject({ nextVersion: 2 });
		rig.http.release();
		await vi.waitUntil(() => rig.detail(rig.id).activeVersion === 2, { interval: 2 });
		expect(rig.detail(rig.id)).not.toHaveProperty("nextVersion");
		expect(rig.pushed).toEqual([]);
		expect(rig.audit).toEqual(['asked to start applet "Bin day" v2 after its current run']);
	});

	it.each([
		["Stop", (rig: ReturnType<typeof apiRig>, id: number) => void rig.service.stop(id)],
		["the daily limit", (rig: ReturnType<typeof apiRig>, id: number) => {
			rig.settings.db.prepare("UPDATE applets SET ai_day = '2026-12-21', ai_day_tokens = 10").run();
			rig.service.setDailyAiTokens(id, 5);
		}],
	])("tells the admins once when %s cancels the waiting switch", async (_, cancel) => {
		const rig = await held();
		await rig.send({ type: "applet_switch", id: rig.id, version: 2 });
		cancel(rig, rig.id);
		await vi.waitFor(() => expect(rig.pushed).toEqual([NOT_STARTED(rig.id)]), { interval: 2, timeout: 200 });
		expect(rig.detail(rig.id)).toMatchObject({ on: false, activeVersion: 1, running: true });
		rig.http.release();
		await rig.idle(rig.id);
		expect(rig.pushed).toEqual([NOT_STARTED(rig.id)]);
	});

	it("tells of the first switch only, when it is asked again after a Stop", async () => {
		const rig = await held();
		await rig.send({ type: "applet_switch", id: rig.id, version: 2 });
		await rig.send({ type: "applet_stop", id: rig.id });
		await rig.send({ type: "applet_switch", id: rig.id, version: 2 });
		expect(rig.pushed).toEqual([NOT_STARTED(rig.id)]);
		rig.http.release();
		await vi.waitUntil(() => rig.detail(rig.id).activeVersion === 2, { interval: 2 });
		expect(rig.detail(rig.id)).toMatchObject({ on: true });
		expect(rig.pushed).toEqual([NOT_STARTED(rig.id)]);
	});
});

describe("AI use today", () => {
	it("counts the run and its parts, and is 0 after midnight in Home Assistant's time zone", async () => {
		const rig = apiRig();
		rig.faux.setResponses([answer("hi"), answer("hi"), answer("hi")]);
		const id = rig.started(PERSONAL, 'await ai.text("x")', 'await ai.text("y")');
		expect(rig.detail(id).aiTokensToday).toBe(0);
		rig.service.trigger(id, "schedule");
		await rig.idle(id);
		const [run] = (await rig.send<AppletRunPage>({ type: "applet_runs", id })).runs;
		expect(run).toMatchObject({ totalAiCalls: 3 });
		const full = await rig.send<AppletRunView>({ type: "applet_run", runId: run!.id });
		expect(full.totalAiTokens).toBeGreaterThan(full.aiTokens);
		expect((await rig.send<AppletDetail>({ type: "applet_read", id })).aiTokensToday).toBe(run!.totalAiTokens);
		// 23:59 and then 00:00 in Amsterdam.
		rig.clock.at = Date.parse("2026-12-21T22:59:00Z");
		expect(rig.detail(id).aiTokensToday).toBe(run!.totalAiTokens);
		rig.clock.at = Date.parse("2026-12-21T23:00:00Z");
		expect(rig.detail(id).aiTokensToday).toBe(0);
	});

	it("counts the day in UTC while Home Assistant has not said its time zone", () => {
		const rig = apiRig();
		rig.home.home.time_zone = undefined;
		const id = rig.started();
		rig.settings.db.prepare("UPDATE applets SET ai_day = '2026-12-21', ai_day_tokens = 70").run();
		rig.clock.at = Date.parse("2026-12-21T23:30:00Z");
		expect(rig.detail(id).aiTokensToday).toBe(70);
		rig.clock.at = Date.parse("2026-12-22T00:00:00Z");
		expect(rig.detail(id).aiTokensToday).toBe(0);
	});
});

describe("run pages", () => {
	it("lists the newest first without logs, step details or parts, and reads one run in full", async () => {
		const rig = apiRig();
		const id = rig.started(PERSONAL, "return 5", "return 1");
		// Stored as a run records them: what a frame answers of the rows is what is tested.
		const ended = (value: unknown, line: string, step: string): AppletResult => ({
			ok: true,
			value: value as never,
			returned: value,
			steps: [{ name: step, status: "ok", at: 0, ms: 1 }],
			calls: [],
			callsLeftOut: 0,
			log: [line],
			aiCalls: 0,
			aiTokens: 0,
		});
		for (let i = 0; i < 2; i++) {
			const runId = rig.service.beginRun({ appletId: id, version: 1, trigger: { kind: "schedule" }, test: false });
			const parts = [2, 3].map((userId) => ({ userId, ms: 1, result: ended("PART-VALUE", "PART-LINE", "PART-STEP") }));
			rig.service.finishRun(runId, ended(5, "LOG-LINE", "STEP-NAME"), parts);
		}
		const first = await rig.send<AppletRunPage>({ type: "applet_runs", id, limit: 1 });
		expect(first).toMatchObject({ more: true, runs: [{ value: 5, ok: true, stepCount: 1, parts: { total: 2, failed: 0 }, totalAiCalls: 0 }] });
		const second = await rig.send<AppletRunPage>({ type: "applet_runs", id, limit: 1, before: first.runs[0]!.id });
		expect(second.more).toBe(false);
		const ids = [...first.runs, ...second.runs].map((r) => r.id);
		expect(ids).toEqual([...ids].sort((a, b) => b - a));
		expect(new Set(ids).size).toBe(2);
		const listed = JSON.stringify([first, second]);
		for (const hidden of ["LOG-LINE", "STEP-NAME", "PART-LINE", "PART-VALUE", '"log"', '"steps"']) expect(listed).not.toContain(hidden);
		expect(await rig.send<AppletRunView>({ type: "applet_run", runId: ids[0]! })).toMatchObject({ log: ["LOG-LINE"], steps: [{ name: "STEP-NAME" }] });
	});

	it("sums what the parts used, and counts the ones that failed", async () => {
		const rig = apiRig();
		rig.faux.setResponses([answer("hi"), answer("hi")]);
		const id = rig.started(PERSONAL, "return 1", 'await ai.text("x"); if (person.name === "Kim") throw new Error("no")');
		rig.service.trigger(id, "schedule");
		await rig.idle(id);
		const [run] = (await rig.send<AppletRunPage>({ type: "applet_runs", id })).runs;
		expect(run).toMatchObject({ parts: { total: 2, failed: 1 }, totalAiCalls: 2 });
		expect(run!.totalAiTokens).toBeGreaterThan(0);
	});
});

describe("live changes", () => {
	it("says so for drafts, versions, on and off, runs, waiting, dropped, sensors and inputs, and never while idle", async () => {
		const rig = apiRig();
		let changes = 0;
		rig.service.onChange(() => changes++);
		const changed = <T>(what: string, act: () => T): T => {
			const before = changes;
			const result = act();
			expect([what, changes > before]).toEqual([what, true]);
			return result;
		};
		const input = { type: "number", key: "hours", name: "Hours", default: 1 };
		const draft = changed("draft", () => rig.service.draft(content({ sensors: [SENSOR], inputs: [input] }, HOLD)));
		const id = draft.id;
		changed("approve", () => rig.service.approve(id, draft));
		changed("pin", () => rig.service.pin(id, 1, true));
		changed("start", () => rig.service.start(id, 1));
		changed("input", () => rig.service.setInput(id, "hours", 2));
		changed("sensor", () => rig.service.state(id, 1).expose.sensor("next", 3));
		changed("limit", () => rig.service.setDailyAiTokens(id, 100));
		changed("secret set", () => rig.service.secrets.set("token", "abcdef"));
		changed("secret delete", () => rig.service.secrets.delete("token"));
		changed("run begins", () => rig.service.trigger(id, "schedule"));
		changed("waiting", () => rig.service.trigger(id, "schedule"));
		for (let i = 0; i < 9; i++) rig.service.trigger(id, "schedule");
		changed("dropped", () => expect(rig.service.trigger(id, "schedule")).toBe("dropped"));
		changed("stop", () => rig.service.stop(id));
		await rig.http.calls(1);
		let before = changes;
		rig.http.release();
		await rig.idle(id);
		await new Promise((wake) => setTimeout(wake, 2));
		expect(changes).toBeGreaterThan(before);
		changed("delete", () => rig.service.delete(id, "Owner"));

		// Idle, with the clock awake every minute for a schedule that is far off.
		rig.home.connect();
		rig.service.listen();
		const later = rig.approved(content({ name: "later", triggers: [{ kind: "schedule", every: "1d" }] })).id;
		rig.service.start(later, 1);
		before = changes;
		rig.advance(rig.clock.at + 3_600_000);
		rig.home.connect();
		expect(changes).toBe(before);
	});

	it("says so when a trigger is or is no longer connected", async () => {
		const rig = apiRig();
		rig.home.home.time_zone = undefined;
		rig.service.listen();
		let changes = 0;
		rig.started({ triggers: [{ kind: "schedule", at: "07:00" }] });
		rig.service.onChange(() => changes++);
		rig.home.home.time_zone = "UTC";
		rig.home.connect();
		expect(changes).toBe(1);

		rig.home.refusedEvents.add("secret_event");
		const other = rig.approved(content({ name: "events", triggers: [{ kind: "event", event: "secret_event" }] })).id;
		rig.service.start(other, 1);
		changes = 0;
		await vi.waitUntil(() => rig.detail(other).notConnected.length === 1, { interval: 2 });
		expect(changes).toBe(1);
	});

	it("sends one frame for a burst, and none while nothing changes", () => {
		vi.useFakeTimers();
		let listener = () => {};
		const sent: AppletServerFrame[] = [];
		const stop = watchApplets({ onChange: (added) => ((listener = added), () => void (listener = () => {})) }, (frame) => sent.push(frame));
		vi.advanceTimersByTime(3_600_000);
		expect(sent).toEqual([]);
		for (let i = 0; i < 5; i++) listener();
		vi.advanceTimersByTime(249);
		expect(sent).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(sent).toEqual([{ type: "applets_changed" }]);
		listener();
		vi.advanceTimersByTime(250);
		expect(sent).toHaveLength(2);
		listener();
		stop();
		vi.advanceTimersByTime(3_600_000);
		expect(sent).toHaveLength(2);
	});
});

describe("applet secrets", () => {
	const VALUE = "SUPER-SECRET-VALUE-1234";

	it("are set, listed and deleted, and their value is in no answer, error, audit note or console line", async () => {
		const rig = apiRig();
		const said: unknown[] = [];
		for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...line) => void said.push(line));
		const id = rig.started({ secrets: ["energy_key"] }, 'const key = await secrets.get("energy_key"); log(key); await store.set(key, key); return key');
		await rig.send({ type: "applet_secret_set", name: "energy_key", value: VALUE });
		expect(rig.service.secrets.get("energy_key")).toBe(VALUE);
		rig.service.trigger(id, "schedule");
		await rig.idle(id);
		const [run] = (await rig.send<AppletRunPage>({ type: "applet_runs", id })).runs;
		said.push(
			await rig.send({ type: "applet_secret_list" }),
			await rig.send({ type: "applet_read", id }),
			await rig.send({ type: "applet_list" }),
			run,
			await rig.send({ type: "applet_run", runId: run!.id }),
		);
		for (const bad of [{ name: "Not A Name", value: VALUE }, { name: "x".repeat(65), value: VALUE }, { name: "ok", value: [VALUE] }, { value: VALUE }]) {
			said.push(await rig.send({ type: "applet_secret_set", ...bad }).catch((error: Error) => error.message));
		}
		await expect(rig.send({ type: "applet_secret_set", name: "short", value: "abc" })).rejects.toThrow("at least 4 characters");
		await rig.send({ type: "applet_secret_delete", name: "energy_key" });
		await expect(rig.send({ type: "applet_secret_delete", name: "energy_key" })).rejects.toThrow("there is no such secret");
		expect(JSON.stringify([said, rig.audit, rig.pushed])).not.toContain(VALUE);
		expect(rig.audit).toEqual(["set the applet secret energy_key", "deleted the applet secret energy_key"]);
		vi.restoreAllMocks();
	});
});

describe("shutdown", () => {
	it("forgets what waits, records nothing more, and the next start marks the run as interrupted", async () => {
		const rig = apiRig();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const id = rig.started({}, `${HOLD}; await store.set("after", 1); return 1`);
		rig.approved(content({ change: "Two" }, "return 2"), id);
		rig.service.trigger(id, "schedule");
		rig.service.trigger(id, "schedule");
		await rig.http.calls(1);
		await rig.send({ type: "applet_switch", id, version: 2 });
		rig.service.close();
		rig.settings.close();
		rig.http.release();
		await new Promise((wake) => setTimeout(wake, 100));
		expect(rig.pushed).toEqual([]);
		const next = rig.open();
		const runs = next.service.runs(id, ADMIN).runs;
		expect(runs).toMatchObject([{ ok: false, error: "Interrupted by a restart" }]);
		expect(next.service.read(id, ADMIN)).toMatchObject({ activeVersion: 1, running: false, waiting: 0 });
		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it("says no run was lost when a part cannot run after the database closed", async () => {
		const rig = apiRig();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		rig.service.secrets.set("token", "abcdef");
		const id = rig.started({ ...PERSONAL, secrets: ["token"] }, HOLD, "return 1");
		rig.service.trigger(id, "schedule");
		await rig.http.calls(1);
		rig.service.close();
		rig.settings.close();
		rig.http.release();
		await new Promise((wake) => setTimeout(wake, 100));
		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
	});
});
