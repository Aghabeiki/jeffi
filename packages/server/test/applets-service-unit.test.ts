/** `AppletService`: drafts, approval, versions, switching, entity ids and the views. */
import { describe, expect, it } from "vitest";
import { parseContent } from "../src/applets/model.ts";
import type { AppletResult } from "../src/applets/runner.ts";
import { DraftChanged, type AppletService } from "../src/applets/service.ts";
import { ADMIN, content, KIM, SAM, serviceRig, fullRuns } from "./applets-service-rig.ts";

const detail = (service: AppletService, id: number) => service.read(id, ADMIN) as Extract<ReturnType<AppletService["read"]>, { versions: unknown }>;
const numbers = (service: AppletService, id: number) => detail(service, id).versions.map((v) => v.version);
const sensor = (key: string, name = "Next bin") => ({ kind: "sensor", key, name });
const followUps = (...keys: string[]) => keys.map((key) => ({ key, name: `Name of ${key}` }));

describe("settings", () => {
	const refused = (settings: Record<string, unknown>, error: RegExp) => expect(() => parseContent(content(settings))).toThrow(error);

	it("refuses state_changed as an event trigger, and a schedule under 10 s", () => {
		refused({ triggers: [{ kind: "event", event: "state_changed" }] }, /use a state trigger/);
		refused({ triggers: [{ kind: "schedule", every: "9s" }] }, /at most every 10 s/);
		refused({ triggers: [{ kind: "schedule", every: "soon" }] }, /not a duration/);
		refused({ triggers: [{ kind: "schedule" }] }, /either "every" or "at"/);
		refused({ triggers: [{ kind: "schedule", every: "1h", at: "07:00" }] }, /either "every" or "at"/);
		expect(() => parseContent(content({ triggers: [{ kind: "schedule", every: "10s" }, { kind: "schedule", at: "07:00" }, { kind: "event", event: "zha_event" }] }))).not.toThrow();
	});

	it("says where an unknown or wrong field is, and refuses a key used twice", () => {
		refused({ triggers: [{ kind: "state", entity: "nope" }] }, /settings\/triggers\/0\/entity/);
		refused({ colour: "red" }, /colour/);
		refused({ change: undefined }, /change/);
		refused({ sensors: [sensor("next"), { kind: "binary_sensor", key: "next", name: "Again" }] }, /"next" is there twice/);
		refused({ sensors: [sensor("problem")] }, /own problem sensor/);
		refused({ inputs: [{ type: "select", key: "length", name: "Length", default: "short" }] }, /a select has options/);
		refused({ triggers: [{ kind: "input", key: "length" }] }, /there is no input "length"/);
		refused({ personalFields: [{ type: "text", key: "station", name: "Station" }] }, /need a forPerson body/);
	});

	it("takes only entity keys Home Assistant keeps as they are, and says which", () => {
		for (const key of ["a__b", "end_", "_a"]) refused({ sensors: [sensor(key)] }, /settings\/sensors\/0\/key: an entity key is 1 to 40 lowercase letters/);
		expect(() => parseContent(content({ sensors: [sensor("a_b2")] }))).not.toThrow();
	});

	it("needs a default the input takes, and a unit only on a number", () => {
		const input = { type: "number", key: "hours", name: "Hours", default: 12, unit: "h" };
		refused({ inputs: [{ ...input, default: undefined }] }, /inputs\/0\/default/);
		refused({ inputs: [{ ...input, default: "twelve" }] }, /default is not a value it takes/);
		refused({ inputs: [{ ...input, type: "text", default: "12" }] }, /only a number has a unit/);
		expect(() => parseContent(content({ inputs: [input] }))).not.toThrow();
	});

	it("takes a part of the day on a state trigger, with both ends", () => {
		const trigger = (between: unknown) => ({ triggers: [{ kind: "state", entity: "binary_sensor.kitchen_motion", from: "off", to: "on", between }] });
		refused(trigger({ start: "06:00" }), /end/);
		refused(trigger({ start: "06:00", end: "25:00" }), /between\/end/);
		expect(() => parseContent(content(trigger({ start: "06:00", end: "09:00" })))).not.toThrow();
	});

	it("runs the draft check on both bodies", () => {
		expect(() => parseContent(content({}, "import x from 'y'"))).toThrow(/^run: /);
		expect(() => parseContent(content({}, "return 1", "const person = 1"))).toThrow(/^forPerson: /);
	});

	it("fills the default limits", () => {
		expect(parseContent(content({ limits: { aiCalls: 1 } })).settings.limits).toEqual({ timeoutMs: 10_000, memoryMb: 128, aiCalls: 1, aiTokens: 20_000 });
	});
});

describe("approval", () => {
	it("refuses a draft that changed since it was read, also when it was changed back", () => {
		const { service } = serviceRig();
		const read = service.draft(content());
		service.draft(content({}, "return 2"), read.id);
		const back = service.draft(content(), read.id);
		expect(back.hash).toBe(read.hash);
		expect(() => service.approve(read.id, read)).toThrow(DraftChanged);
		expect(() => service.approve(read.id, { revision: back.revision, hash: "0".repeat(64) })).toThrow("The agent changed this draft while you were reading it. Read the new one.");
		expect(detail(service, read.id).versions[0]!.approvedAt).toBeUndefined();
		service.approve(read.id, back);
		expect(detail(service, read.id).versions[0]!.approvedAt).toBeDefined();
	});

	it("says so when the draft was approved already", () => {
		const { service, approved } = serviceRig();
		const draft = approved(content());
		expect(() => service.approve(draft.id, draft)).toThrow("there is no draft to approve");
	});

	it("hashes the settings and both bodies", () => {
		const { service } = serviceRig();
		const base = service.draft(content({}, "return 1", "return 2"));
		const hashes = [
			base,
			service.draft(content({ description: "Other." }, "return 1", "return 2"), base.id),
			service.draft(content({}, "return 3", "return 2"), base.id),
			service.draft(content({}, "return 1", "return 3"), base.id),
		].map((d) => d.hash);
		expect(new Set(hashes).size).toBe(4);
	});

	it("changes neither the active version nor whether the applet is on", () => {
		const { service, approved } = serviceRig();
		const first = approved(content());
		expect(detail(service, first.id)).toMatchObject({ on: false, versions: [{ version: 1 }] });
		expect(detail(service, first.id).activeVersion).toBeUndefined();
		service.start(first.id, 1);
		approved(content({}, "return 2"), first.id);
		expect(detail(service, first.id)).toMatchObject({ on: true, activeVersion: 1 });
		service.stop(first.id);
		approved(content({}, "return 3"), first.id);
		expect(detail(service, first.id)).toMatchObject({ on: false, activeVersion: 1 });
	});

	it("never uses a version number or a revision again", () => {
		const { service, approved } = serviceRig();
		const first = approved(content());
		const rejected = service.draft(content({}, "return 2"), first.id);
		service.reject(first.id, "Owner");
		expect(numbers(service, first.id)).toEqual([1]);
		const next = service.draft(content({}, "return 2"), first.id);
		expect([rejected.version, next.version]).toEqual([2, 3]);
		expect(next.revision).toBeGreaterThan(rejected.revision);
	});

	it("keeps the number of a draft that is updated", () => {
		const { service } = serviceRig();
		const first = service.draft(content());
		expect(service.draft(content({}, "return 2"), first.id)).toMatchObject({ version: 1, revision: 2 });
		expect(numbers(service, first.id)).toEqual([1]);
	});

	it("removes an applet whose only draft is rejected", () => {
		const { service } = serviceRig();
		const draft = service.draft(content());
		service.reject(draft.id, "Owner");
		expect(service.list(ADMIN)).toEqual([]);
	});

	it("restores an old version as a new draft that needs approval", () => {
		const { service, approved } = serviceRig();
		const first = approved(content({}, "return 'old'"));
		approved(content({}, "return 'new'"), first.id);
		expect(service.restore(first.id, 1)).toMatchObject({ version: 3 });
		expect(detail(service, first.id).versions[0]).toMatchObject({ version: 3, run: "return 'old'", settings: { ...detail(service, first.id).versions[2]!.settings, change: "Restored from v1" } });
		expect(detail(service, first.id).versions[0]!.approvedAt).toBeUndefined();
		expect(() => service.restore(first.id, 3)).toThrow("v3 is not an approved version");
		expect(() => service.start(first.id, 3)).toThrow("v3 is not an approved version");
	});
});

describe("pruning", () => {
	it("keeps the last 3, the active one and the pinned ones", () => {
		const { service, approved } = serviceRig();
		const { id } = approved(content({}, "return 1"));
		service.start(id, 1);
		for (const n of [2, 3, 4]) approved(content({}, `return ${n}`), id);
		expect(numbers(service, id)).toEqual([4, 3, 2, 1]);
		service.pin(id, 2, true);
		approved(content({}, "return 5"), id);
		expect(numbers(service, id)).toEqual([5, 4, 3, 2, 1]);
		service.pin(id, 2, false);
		expect(numbers(service, id)).toEqual([5, 4, 3, 1]);
		service.start(id, 5);
		expect(numbers(service, id)).toEqual([5, 4, 3]);
	});

	it("does not count the draft as one of the 3", () => {
		const { service, approved } = serviceRig();
		const { id } = approved(content({}, "return 1"));
		for (const n of [2, 3]) approved(content({}, `return ${n}`), id);
		service.draft(content({}, "return 4"), id);
		service.pin(id, 2, false);
		expect(numbers(service, id)).toEqual([4, 3, 2, 1]);
	});
});

describe("switching and stopping", () => {
	function twoVersions() {
		const rig = serviceRig();
		const { id } = rig.approved(content({ followUps: followUps("light-off", "retry") }));
		rig.service.start(id, 1);
		rig.approved(content({ followUps: followUps("retry") }), id);
		const later = rig.service.state(id, 1).later;
		later.schedule("3m", { key: "light-off" });
		later.schedule("15m", { key: "retry" });
		const keys = () => detail(rig.service, id).followUps.map((f) => f.key);
		return { ...rig, id, keys };
	}

	it("sets the active version and removes the follow-ups it does not declare", () => {
		const { service, id, keys } = twoVersions();
		service.start(id, 2);
		expect(detail(service, id)).toMatchObject({ on: true, activeVersion: 2 });
		expect(keys()).toEqual(["retry"]);
	});

	it("does all of it or nothing: a failure in the middle leaves the old version active", () => {
		const { service, settings, id, keys } = twoVersions();
		settings.db.exec("CREATE TEMP TRIGGER crash BEFORE DELETE ON applet_followups BEGIN SELECT RAISE(ABORT, 'crash'); END");
		expect(() => service.start(id, 2)).toThrow("crash");
		expect(detail(service, id)).toMatchObject({ activeVersion: 1 });
		expect(keys()).toEqual(["light-off", "retry"]);
	});

	it("cancels every follow-up when the applet is turned off", () => {
		const { service, id, keys } = twoVersions();
		service.stop(id);
		expect(detail(service, id)).toMatchObject({ on: false, activeVersion: 1 });
		expect(keys()).toEqual([]);
		expect(() => service.state(id, 1).later.schedule("3m", { key: "retry" })).toThrow("the applet is stopped");
	});

	it("replaces the pending follow-up of the same key", () => {
		const { service, clock, id } = twoVersions();
		service.state(id, 1).later.schedule("1h", { key: "retry", data: { tries: 2 } });
		expect(detail(service, id).followUps).toEqual([
			{ key: "light-off", name: "Name of light-off", dueAt: clock.at + 180_000 },
			{ key: "retry", name: "Name of retry", dueAt: clock.at + 3_600_000 },
		]);
		expect(service.state(id, 1).later.cancel("retry")).toBe(true);
		expect(service.state(id, 1).later.cancel("retry")).toBe(false);
	});

	it("refuses a follow-up that the version does not declare, and a delay that is none", () => {
		const { service, id } = twoVersions();
		expect(() => service.state(id, 2).later.schedule("1m", { key: "light-off" })).toThrow('follow-up "light-off" is not declared');
		expect(() => service.state(id, 1).later.schedule("soon", { key: "retry" })).toThrow("is not a duration");
	});
});

describe("entity ids", () => {
	const ids = (service: AppletService, id: number) => detail(service, id).entities.map((e) => e.id);

	it("stay the same across versions, also when the name changes", () => {
		const { service, approved } = serviceRig();
		const { id } = approved(content({ sensors: [sensor("next")], inputs: [{ type: "number", key: "hours", name: "Hours", default: 12, unit: "h" }], triggers: [{ kind: "button", key: "refresh", name: "Refresh" }] }));
		const before = ids(service, id);
		expect(before).toEqual(["sensor.applet_bin_day_next", "number.applet_bin_day_hours", "button.applet_bin_day_refresh", "binary_sensor.applet_bin_day_problem"]);
		service.start(id, 1);
		approved(content({ name: "Waste", sensors: [sensor("next")], inputs: [{ type: "number", key: "hours", name: "Hours", default: 12, unit: "h" }], triggers: [{ kind: "button", key: "refresh", name: "Refresh" }] }), id);
		service.start(id, 2);
		expect(ids(service, id)).toEqual(before);
	});

	it("do not collide between two applets with the same key, or the same name", () => {
		const { service, approved } = serviceRig();
		const a = approved(content({ name: "Bin day", sensors: [sensor("next")] }));
		const b = approved(content({ name: "Bin day!", sensors: [sensor("next")] }));
		const c = approved(content({ name: "Power", sensors: [sensor("next")] }));
		expect([a, b, c].map((applet) => ids(service, applet.id)[0])).toEqual(["sensor.applet_bin_day_next", "sensor.applet_bin_day_2_next", "sensor.applet_power_next"]);
	});

	it("refuses a key that would give another applet's entity id, from any of its versions", () => {
		const { service, approved } = serviceRig();
		approved(content({ name: "Bin day", sensors: [sensor("next")] }));
		expect(() => service.draft(content({ name: "Bin", sensors: [sensor("day_next")] }))).toThrow('sensor.applet_bin_day_next already belongs to "Bin day"');
		approved(content({ name: "Hall", sensors: [{ kind: "binary_sensor", key: "light_problem", name: "Light" }] }));
		expect(() => service.draft(content({ name: "Hall light" }))).toThrow("binary_sensor.applet_hall_light_problem");
		expect(service.list(ADMIN)).toHaveLength(2);
	});
});

describe("views", () => {
	const PERSONAL = content(
		{ name: "Morning brief", sensors: [sensor("text", "Brief")], personalFields: [{ type: "text", key: "station", name: "Station" }, { type: "weekdays", key: "gymDays", name: "Gym days" }] },
		"return 1",
		"return 2",
	);

	it("shows a member only applets with a sensor or a personal part, once one is active", () => {
		const { service, approved } = serviceRig();
		const quiet = approved(content({ name: "Hall light" }));
		const withSensor = approved(content({ name: "Bin day", sensors: [sensor("next")] }));
		const personal = approved(content({ name: "Gym" }, "return 1", "return 2"));
		expect(service.list(SAM)).toEqual([]);
		for (const { id } of [quiet, withSensor, personal]) service.start(id, 1);
		expect(service.list(SAM).map((a) => a.name)).toEqual(["Bin day", "Gym"]);
		expect(service.read(quiet.id, SAM)).toBeUndefined();
	});

	it("gives a member the sensors and their own part, and no code, versions or settings", () => {
		const { clock, service, approved } = serviceRig();
		const { id } = approved(PERSONAL);
		service.start(id, 1);
		service.state(id, 1).expose.sensor("text", "Dry.");
		const writtenAt = (clock.at += 60_000);
		service.state(id, 1).expose.sensor("text", "Rain until 10:00.");
		service.savePersonal(id, SAM, { station: "Mill Road", gymDays: ["mon"] });
		service.savePersonal(id, KIM, { station: "Harbour Street" });
		const run = service.beginRun({ appletId: id, version: 1, trigger: { kind: "schedule" }, test: false });
		const part = (value: string) => ({ ok: true as const, value, returned: value, steps: [], calls: [], callsLeftOut: 0, log: [`log for ${value}`], aiCalls: 1, aiTokens: 10 });
		service.finishRun(run, part("general"), [
			{ userId: SAM.userId, ms: 900, result: part("for Sam") },
			{ userId: KIM.userId, ms: 800, result: part("for Kim") },
		]);
		expect(service.read(id, SAM)).toEqual({
			id,
			name: "Morning brief",
			description: "When the bins go out.",
			sensors: [{ name: "Brief", value: "Rain until 10:00.", at: writtenAt }],
			personalFields: PERSONAL.settings.personalFields,
			fields: { station: "Mill Road", gymDays: ["mon"] },
			result: { value: "for Sam", at: expect.any(Number) },
		});
		expect(service.read(id, KIM)).toMatchObject({ fields: { station: "Harbour Street" }, result: { value: "for Kim" } });
		expect(service.runs(id, SAM)).toEqual({ runs: [], more: false });
		expect(service.readRun(run, SAM)).toBeUndefined();

		// Neither a test run nor a failed part takes the place of the last result.
		for (const [test, result] of [
			[true, part("from a test")],
			[false, { ok: false, error: "no", steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 }],
		] satisfies [boolean, AppletResult][]) {
			service.finishRun(service.beginRun({ appletId: id, version: 1, trigger: { kind: "manual" }, test }), part("general"), [{ userId: SAM.userId, ms: 1, result }]);
		}
		expect(service.read(id, SAM)).toMatchObject({ result: { value: "for Sam" } });
	});

	it("gives an admin the count of people, never their fields, and of their parts only ok and the time", () => {
		const { service, approved } = serviceRig();
		const { id } = approved(PERSONAL);
		service.start(id, 1);
		service.savePersonal(id, ADMIN, { station: "Harbour Street" });
		service.savePersonal(id, SAM, { station: "Mill Road" });
		service.savePersonal(id, KIM, { station: "", gymDays: [] });
		const run = service.beginRun({ appletId: id, version: 1, trigger: { kind: "schedule" }, test: false });
		const ok = { ok: true as const, value: "Mill Road today", returned: null, steps: [], calls: [], callsLeftOut: 0, log: ["Mill Road"], aiCalls: 1, aiTokens: 10 };
		const failed = { ok: false as const, error: "Mill Road is closed", steps: [{ name: "Mill Road", status: "failed" as const, at: 0, ms: 1 }], calls: [{ name: "http GET Mill Road", at: 0, ms: 1, ok: false }], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 };
		service.finishRun(run, { ...ok, value: "general", log: [] }, [
			{ userId: ADMIN.userId, ms: 700, result: { ...ok, value: "for the admin", log: [] } },
			{ userId: SAM.userId, ms: 900, result: ok },
			{ userId: KIM.userId, ms: 800, result: failed },
		]);
		const read = detail(service, id);
		expect(read).toMatchObject({ filledIn: 2, ownFields: { station: "Harbour Street" } });
		expect(service.readRun(run, ADMIN)).toMatchObject({ aiCalls: 1, aiTokens: 10, totalAiCalls: 3, totalAiTokens: 30 });
		expect(service.readRun(run, ADMIN)!.parts).toEqual([
			expect.objectContaining({ own: true, value: "for the admin" }),
			{ own: false, ok: true, ms: 900 },
			{ own: false, ok: false, ms: 800 },
		]);
		expect(JSON.stringify([read, service.list(ADMIN), fullRuns(service, id), service.readRun(run, ADMIN)])).not.toContain("Mill Road");
	});

	it("takes only the declared personal fields and input values", () => {
		const { service, approved } = serviceRig();
		const { id } = approved(content({ inputs: [{ type: "select", key: "length", name: "Length", default: "normal", options: ["short", "normal"] }], personalFields: PERSONAL.settings.personalFields }, "return 1", "return 2"));
		expect(() => service.savePersonal(id, SAM, {})).toThrow("there is no such applet");
		expect(() => service.savePersonal(id, ADMIN, {})).toThrow("never started");
		service.start(id, 1);
		expect(() => service.savePersonal(id, SAM, { shoe: "42" })).toThrow("not the applet's personal fields");
		expect(() => service.savePersonal(id, SAM, { gymDays: ["someday"] })).toThrow("not the applet's personal fields");
		expect(() => service.savePersonal(id, SAM, { station: "x".repeat(10_001) })).toThrow("not the applet's personal fields");
		expect(() => service.setInput(id, "other", 1)).toThrow('there is no input "other"');
		expect(() => service.setInput(id, "length", "long")).toThrow("does not take this value");
		service.setInput(id, "length", "short");
		expect(detail(service, id).inputs).toEqual({ length: "short" });
	});

	it("gives an input its default until it is set, and again when the active version no longer takes the saved value", () => {
		const { service, approved } = serviceRig();
		const length = (...options: string[]) => content({ inputs: [{ type: "select", key: "length", name: "Length", default: "short", options }] });
		const { id } = approved(length("short", "long"));
		service.start(id, 1);
		expect(detail(service, id).inputs).toEqual({ length: "short" });
		service.setInput(id, "length", "long");
		approved(length("short", "normal"), id);
		expect(detail(service, id).inputs).toEqual({ length: "long" });
		service.start(id, 2);
		expect(detail(service, id).inputs).toEqual({ length: "short" });
	});

	it("says in the list whether the code calls the AI and whether there are follow-ups", () => {
		const { service, approved } = serviceRig();
		approved(content({ name: "A" }, "return ctx.now"));
		approved(content({ name: "B" }, "return 1", 'return ai.text("Hi")'));
		approved(content({ name: "C", followUps: followUps("off") }));
		expect(service.list(ADMIN)).toMatchObject([{ ai: false, hasFollowUps: false }, { ai: true, hasFollowUps: false }, { ai: false, hasFollowUps: true }]);
	});

	it("keeps two applets with the same keys apart, and drops a deleted person's data", () => {
		const { service, settings, approved } = serviceRig();
		const part = (value: string) => ({ ok: true as const, value, returned: value, steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 });
		const run = (id: number, value: string) => service.finishRun(service.beginRun({ appletId: id, version: 1, trigger: { kind: "manual" }, test: false }), part(value), [{ userId: SAM.userId, ms: 1, result: part(value) }]);
		const ids = ["a", "b"].map((name) => {
			const { id } = approved(content({ name, sensors: [sensor("next")], inputs: [{ type: "text", key: "text", name: "Text", default: "" }], followUps: followUps("off"), personalFields: PERSONAL.settings.personalFields }, "return 1", "return 2"));
			service.start(id, 1);
			const state = service.state(id, 1);
			state.store.set("k", name);
			state.expose.sensor("next", name);
			state.later.schedule("1h", { key: "off" });
			service.setInput(id, "text", name);
			service.savePersonal(id, SAM, { station: name });
			run(id, name);
			return id;
		});
		const [a, b] = ids as [number, number];
		settings.transaction(() => {
			for (let i = 0; i < 200; i++) run(b, "b");
		});
		service.stop(b);
		for (const [id, value] of [[a, "a"], [b, "b"]] as const) {
			expect(service.state(id, 1).store.get("k")).toBe(value);
			expect(service.read(id, SAM)).toMatchObject({ sensors: [{ value }], fields: { station: value }, result: { value } });
			expect(detail(service, id)).toMatchObject({ inputs: { text: value }, filledIn: 1 });
		}
		expect(detail(service, a).followUps).toMatchObject([{ key: "off" }]);
		expect(fullRuns(service, a)).toMatchObject([{ value: "a" }]);
		expect(fullRuns(service, b)).toHaveLength(200);

		settings.db.exec(`DELETE FROM users WHERE id = ${SAM.userId}`);
		for (const table of ["applet_personal", "applet_run_parts"]) expect(settings.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
	});

	it("changes nothing in another applet with the same version numbers and keys", () => {
		const { service, approved } = serviceRig();
		const [a, b] = ["a", "b"].map((name) => service.draft(content({ name, followUps: followUps("off") }))) as [ReturnType<AppletService["draft"]>, ReturnType<AppletService["draft"]>];
		service.approve(a.id, a);
		expect(detail(service, b.id).versions[0]!.approvedAt).toBeUndefined();
		service.approve(b.id, b);
		service.pin(a.id, 1, true);
		expect(detail(service, b.id).versions[0]!.pinned).toBe(false);
		for (const { id } of [a, b]) service.draft(content({ name: "next" }), id);
		service.reject(a.id, "Owner");
		expect(numbers(service, b.id)).toEqual([2, 1]);

		for (const { id } of [a, b]) {
			service.start(id, 1);
			service.state(id, 1).store.set("k", id);
			service.state(id, 1).later.schedule("1h", { key: "off" });
		}
		expect(detail(service, a.id).store).toHaveLength(1);
		expect(detail(service, a.id).followUps).toHaveLength(1);
		service.state(a.id, 1).store.delete("k");
		service.state(a.id, 1).later.cancel("off");
		expect(service.state(b.id, 1).store.get("k")).toBe(b.id);
		expect(detail(service, b.id).followUps).toHaveLength(1);
	});

	it("removes everything kept for a deleted applet, once it is purged", () => {
		const { service, settings, approved } = serviceRig();
		const { id } = approved(content({ sensors: [sensor("next")], inputs: [{ type: "text", key: "text", name: "Text", default: "" }], followUps: followUps("off"), personalFields: PERSONAL.settings.personalFields }, "return 1", "return 2"));
		service.start(id, 1);
		service.state(id, 1).store.set("k", 1);
		service.state(id, 1).expose.sensor("next", 1);
		service.state(id, 1).later.schedule("1h", { key: "off" });
		service.setInput(id, "text", "x");
		service.savePersonal(id, SAM, { station: "x" });
		service.beginRun({ appletId: id, version: 1, trigger: { kind: "manual" }, test: false });
		service.delete(id, "Owner");
		service.purge(id);
		const tables = settings.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'applet%'").all() as { name: string }[];
		expect(tables.length).toBe(9);
		for (const { name } of tables) expect(settings.db.prepare(`SELECT count(*) AS n FROM ${name}`).get()).toEqual({ n: 0 });
	});
});
