/** What a run uses and leaves: the real store and expose, the run records, and secrets on the way through the sandbox. */
import { describe, expect, it } from "vitest";
import type { AppletResult } from "../src/applets/runner.ts";
import type { AppletService } from "../src/applets/service.ts";
import { REDACTED } from "../src/guard/redact.ts";
import { exportSettings } from "../src/store/export.ts";
import { appletRig } from "./applets-rig.ts";
import { answer } from "./helpers.ts";
import { ADMIN, content, SAM, serviceRig, fullRuns } from "./applets-service-rig.ts";

const SECRET = "city-key-4417-zzz";
const UNREAD = "other-password-9931";

function started(settings: Record<string, unknown> = {}, forPerson?: string) {
	const rig = serviceRig();
	const { id } = rig.approved(content(settings, "return 1", forPerson));
	rig.service.start(id, 1);
	return { ...rig, id, state: () => rig.service.state(id, 1) };
}

const finished = (more: Partial<Extract<AppletResult, { ok: true }>> = {}): AppletResult => ({ ok: true, value: null, returned: null, steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0, ...more });

function record(service: AppletService, id: number, result: AppletResult = finished()) {
	const run = service.beginRun({ appletId: id, version: 1, trigger: { kind: "manual" }, test: false });
	service.finishRun(run, result);
	return run;
}

describe("store", () => {
	it("throws above 1 MB for the applet as a whole, counting a replaced key once", () => {
		const { state, approved, service } = started();
		const { store } = state();
		store.set("a", "x".repeat(600 * 1024));
		expect(() => store.set("b", "x".repeat(600 * 1024))).toThrow("the store is full (1 MB per applet)");
		expect(store.has("b")).toBe(false);
		store.set("a", "x".repeat(1000 * 1024));
		expect(() => store.set("c", "é".repeat(20 * 1024))).toThrow("the store is full");
		const other = approved(content({ name: "Other" }));
		expect(() => service.state(other.id, 1).store.set("a", "x".repeat(900 * 1024))).not.toThrow();
	});

	it("reads an expired key as missing, and frees its space", () => {
		const { state, clock, service, id } = started();
		const { store } = state();
		store.set("brief", "x".repeat(900 * 1024), { expires: "1d" });
		clock.at += 86_400_000 - 1;
		expect(store.has("brief")).toBe(true);
		clock.at += 1;
		expect(store.has("brief")).toBe(false);
		expect(store.get("brief")).toBeNull();
		expect((service.read(id, ADMIN) as { store: unknown[] }).store).toEqual([]);
		expect(() => store.set("next", "x".repeat(900 * 1024))).not.toThrow();
	});

	it("keeps values across a restart", () => {
		const { state, restart, id } = started();
		state().store.set("tries", { n: 2 });
		expect(restart().service.state(id, 1).store.get("tries")).toEqual({ n: 2 });
	});
});

describe("runs", () => {
	it("keeps the last 200 and the last 20 failures", () => {
		const { service, settings, id } = started();
		const failed: AppletResult = { ok: false, error: "no", steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 };
		settings.transaction(() => {
			for (let i = 0; i < 25; i++) record(service, id, failed);
			for (let i = 0; i < 205; i++) record(service, id);
		});
		const runs = fullRuns(service, id);
		expect(runs.filter((run) => run.ok)).toHaveLength(200);
		expect(runs.filter((run) => !run.ok).map((run) => run.id)).toEqual(Array.from({ length: 20 }, (_, i) => 25 - i));
	});

	it("counts each applet's runs on their own, also for the last run", () => {
		const { service, settings, approved, id } = started();
		const other = approved(content({ name: "Other" })).id;
		const failed: AppletResult = { ok: false, error: "no", steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 };
		settings.transaction(() => {
			record(service, id, failed);
			for (let i = 0; i < 200; i++) record(service, id);
			for (let i = 0; i < 20; i++) record(service, other, failed);
		});
		expect(service.list(ADMIN)).toMatchObject([{ lastRun: { ok: true } }, { lastRun: { ok: false } }]);
		record(service, id);
		expect(fullRuns(service, id)).toHaveLength(201);
	});

	it("marks a run still unfinished at boot as interrupted", () => {
		const { service, restart, id } = started();
		const done = record(service, id);
		const cut = service.beginRun({ appletId: id, version: 1, trigger: { kind: "schedule" }, test: false });
		expect(service.readRun(cut, ADMIN)!.ok).toBeUndefined();
		const after = restart().service;
		expect(after.list(ADMIN)).toMatchObject([{ lastRun: { ok: false, startedAt: expect.any(Number), finishedAt: expect.any(Number) } }]);
		expect(after.readRun(cut, ADMIN)).toMatchObject({ ok: false, error: "Interrupted by a restart" });
		expect(after.readRun(done, ADMIN)).toMatchObject({ ok: true });
	});
});

describe("secrets", () => {
	it("are write-only: views say set or not set, and only a declaring version reads one", () => {
		const { service, state, id } = started({ secrets: ["city_api_key", "school_password"] });
		service.secrets.set("city_api_key", SECRET);
		service.secrets.set("unused", UNREAD);
		expect((service.read(id, ADMIN) as { secrets: unknown }).secrets).toEqual([{ name: "city_api_key", set: true }, { name: "school_password", set: false }]);
		expect(service.secretList()).toEqual([
			{ name: "city_api_key", set: true, usedBy: [{ id, name: "Bin day", version: 1, active: true }] },
			{ name: "school_password", set: false, usedBy: [{ id, name: "Bin day", version: 1, active: true }] },
			{ name: "unused", set: true, usedBy: [] },
		]);
		expect(state().secrets.get("city_api_key")).toBe(SECRET);
		expect(() => state().secrets.get("school_password")).toThrow('secret "school_password" is not set');
		expect(() => state().secrets.get("unused")).toThrow('secret "unused" is not declared');
		expect(service.secrets.delete("city_api_key")).toBe(true);
		expect(service.secrets.isSet("city_api_key")).toBe(false);
	});

	it("lists a secret that only a version not started yet declares", () => {
		const { service, approved, id } = started();
		approved(content({ secrets: ["energy_key"] }), id);
		expect(service.secretList()).toEqual([{ name: "energy_key", set: false, usedBy: [{ id, name: "Bin day", version: 2, active: false }] }]);
	});

	it("change nothing in other applets, and a sensor keeps ordinary text", async () => {
		const { service, state, id } = started({ sensors: [{ kind: "sensor", key: "next", name: "Next" }] });
		service.secrets.set("alarm_code", "1000");
		const run = service.beginRun({ appletId: id, version: 1, trigger: { kind: "call", data: "1000 W" }, test: false });
		const rig = await appletRig();
		const result = await rig.execute('await expose.sensor("next", "Next session: Tuesday, 1000 W", { key: "paper" }); return "1000 W"', { state: state() });
		expect(result).toMatchObject({ ok: true, value: "1000 W" });
		expect(service.readRun(run, ADMIN)!.trigger.data).toBe("1000 W");
		expect((service.read(id, ADMIN) as { entities: unknown[] }).entities[0]).toMatchObject({ value: "Next session: Tuesday, 1000 W", attributes: { key: "paper" } });
		expect(() => service.draft(content({ name: "Hello" }))).not.toThrow();
	});

	it("of an older kept version stay masked in a newer one, which cannot read them; another applet's do not", async () => {
		const { service, approved, id } = started({ secrets: ["city_api_key"] });
		service.secrets.set("city_api_key", SECRET);
		service.secrets.set("other_key", UNREAD);
		approved(content({ name: "Other", secrets: ["other_key"] }));
		service.state(id, 1).store.set("cache", SECRET);
		approved(content({ sensors: [{ kind: "sensor", key: "next", name: "Next" }] }), id);
		service.start(id, 2);
		const state = service.state(id, 2);
		expect(() => state.secrets.get("city_api_key")).toThrow("is not declared");
		const rig = await appletRig();
		const run = service.beginRun({ appletId: id, version: 2, trigger: { kind: "call", data: SECRET }, test: false });
		const result = await rig.execute(`const old = await store.get("cache"); await expose.sensor("next", old); return [old, "${UNREAD}"];`, { state });
		service.finishRun(run, result);
		const read = service.read(id, ADMIN) as { entities: { value?: unknown }[] };
		expect(read.entities[0]!.value).toBe("***");
		expect(service.readRun(run, ADMIN)).toMatchObject({ value: ["***", UNREAD], trigger: { data: "***" } });
	});

	it("needs a value long enough to mask", () => {
		const { service } = serviceRig();
		expect(() => service.secrets.set("pin", "123")).toThrow("at least 4 characters");
		expect(() => service.secrets.set("Bad Name", "12345")).toThrow("lower-case");
	});

	it("are all masked in what a run records and shows, read in that run or not", async () => {
		const { service, state, id } = started({ secrets: ["city_api_key", "unused"], sensors: [{ kind: "sensor", key: "next", name: "Next" }] });
		service.secrets.set("city_api_key", SECRET);
		service.secrets.set("unused", UNREAD);
		state().store.set(`cache:${UNREAD}`, SECRET);
		const rig = await appletRig();
		const body = `
log("key", "${UNREAD.slice(0, 5)}" + "${UNREAD.slice(5)}");
await step("Use " + await secrets.get("city_api_key"), () => expose.sensor("next", "is ${UNREAD}", { echo: "${UNREAD}" }));
return ["${UNREAD}"];`;
		const run = service.beginRun({ appletId: id, version: 1, trigger: { kind: "call", data: { password: "x", note: UNREAD } }, test: false });
		const result = await rig.execute(body, { state: state() });
		service.finishRun(run, result);
		const failing = await rig.execute(`throw new Error("${UNREAD}")`, { state: state() });
		record(service, id, failing);
		expect(result.ok).toBe(true);
		expect(failing.ok).toBe(false);
		const shown = JSON.stringify([service.read(id, ADMIN), service.read(id, SAM), service.list(ADMIN), service.list(SAM), fullRuns(service, id), service.secretList()]);
		for (const value of [SECRET, UNREAD]) expect(shown).not.toContain(value);
		expect(shown).toContain("is ***");
	});

	it("are not in an export, only their names", () => {
		const { service, settings } = serviceRig();
		service.secrets.set("city_api_key", SECRET);
		const file = exportSettings(settings, [], { agentVersion: "test" });
		expect(JSON.stringify(file)).not.toContain(SECRET);
		expect(file.reenter).toEqual([{ name: "applets/city_api_key", what: "applet secret city_api_key (Settings → Applet secrets)" }]);
	});

	it("refuses a draft that holds a key or a stored secret, without repeating it", () => {
		const { service } = serviceRig();
		service.secrets.set("city_api_key", SECRET);
		const token = `sk-${"a1B2".repeat(8)}`;
		for (const draft of [content({}, `return "${token}"`), content({ description: SECRET }), content({}, "return 1", `return "${SECRET}"`)]) {
			let message = "";
			try {
				service.draft(draft);
			} catch (error) {
				message = (error as Error).message;
			}
			expect(message).toContain("read it with secrets.get");
			expect(message).not.toContain(SECRET);
			expect(message).not.toContain(token);
		}
		expect(service.list(ADMIN)).toEqual([]);
		expect(() => service.draft(content({}, 'const key = await secrets.get("k"); return { headers: { "x-api-key": key } };'))).not.toThrow();
	});
});

describe("forPerson", () => {
	it("receives what run returned as it was, and stores results with only the applet's secrets masked", async () => {
		const { service, state, id } = started({ secrets: ["city_api_key"] }, "return shared");
		service.secrets.set("city_api_key", SECRET);
		const rig = await appletRig();
		const run = service.beginRun({ appletId: id, version: 1, trigger: { kind: "manual" }, test: false });
		const general = await rig.execute(`return { key: "brief:2026-12-21", token: "Session: Tuesday", note: "is ${SECRET}" }`, { state: state() });
		if (!general.ok) throw new Error(general.error);
		expect(general.returned).toEqual({ key: "brief:2026-12-21", token: "Session: Tuesday", note: `is ${SECRET}` });
		const part = await rig.execute("return [shared.token, shared.note]", { state: state(), person: { name: "Sam", fields: {} }, shared: general.returned });
		expect(part).toMatchObject({ ok: true, returned: ["Session: Tuesday", `is ${SECRET}`] });
		const echo = await rig.execute("return shared", { state: state(), person: { name: "Sam", fields: {} }, shared: general.returned });
		service.finishRun(run, general, [{ userId: ADMIN.userId, ms: 1, result: echo }]);
		const stored = service.readRun(run, ADMIN)!;
		const masked = { key: "brief:2026-12-21", token: "Session: Tuesday", note: "is ***" };
		expect(stored.value).toEqual(masked);
		expect(stored.parts).toEqual([expect.objectContaining({ value: masked })]);
	});

	it("keeps logs, step text, errors and trigger data under both masks", async () => {
		const { service, state, id } = started();
		const rig = await appletRig();
		const run = service.beginRun({ appletId: id, version: 1, trigger: { kind: "call", data: { token: "abc123def456" } }, test: false });
		const result = await rig.execute('log({ token: "abc123def456" }); await step("password=hunter2abc", () => 1); throw new Error("password=hunter2abc")', { state: state() });
		service.finishRun(run, result);
		const shown = JSON.stringify(service.readRun(run, ADMIN));
		expect(shown).not.toContain("abc123def456");
		expect(shown).not.toContain("hunter2abc");
		expect(shown).toContain(REDACTED);
	});

	it("counts the AI calls and tokens of a run", async () => {
		const { service, state, id } = started();
		const rig = await appletRig();
		rig.faux.setResponses([answer("hi")]);
		record(service, id, await rig.execute('return ai.text("x")', { state: state() }));
		const [run] = fullRuns(service, id);
		expect(run!.aiCalls).toBe(1);
		expect(run!.aiTokens).toBeGreaterThan(0);
	});
});

describe("expose", () => {
	it("takes only a sensor the version declares, of its kind", () => {
		const { state } = started({ sensors: [{ kind: "binary_sensor", key: "cheap", name: "Cheap now" }] });
		expect(() => state().expose.sensor("cheap", 1)).toThrow('sensor "cheap" is not declared');
		expect(() => state().expose.binary("other", true)).toThrow('binary_sensor "other" is not declared');
		expect(() => state().expose.binary("cheap", true)).not.toThrow();
	});
});
