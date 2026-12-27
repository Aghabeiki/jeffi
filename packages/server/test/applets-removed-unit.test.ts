/** Removed applets: what keeps them, what no longer reaches them, bringing them back and the purge after 30 days. */
import { rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AppletDetail, ClientFrame, RemovedApplet } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { handleAppletFrame, isAppletFrame } from "../src/applets/api.ts";
import { checkDraft } from "../src/applets/draft-check.ts";
import { createAppletTools } from "../src/applets/tools.ts";
import type { Actor } from "../src/auth/store.ts";
import { redactText } from "../src/guard/redact.ts";
import { DataImport } from "../src/store/data-import.ts";
import { migrate, SettingsDb } from "../src/store/db.ts";
import { MIGRATIONS } from "../src/store/migrations.ts";
import { ADMIN, content, SAM, serviceRig } from "./applets-service-rig.ts";
import { install, sql } from "./data-import-rig.ts";

const DAY = 86_400_000;
const NOTHING = "there is no such applet";
const SENSOR = { kind: "sensor", key: "next", name: "Next bin" };
const PERSONAL = { personalFields: [{ type: "text", key: "station", name: "Station" }] };
const TABLES = ["applets", "applet_versions", "applet_runs", "applet_run_parts", "applet_kv", "applet_personal", "applet_followups", "applet_inputs", "applet_entities"];

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "jeffi-removed-"));
	dirs.push(dir);
	return dir;
};

/** An applet that is on, with something of every kind kept for it. */
function full(rig: ReturnType<typeof serviceRig>, settings: Record<string, unknown> = {}) {
	const { service } = rig;
	const { id } = rig.approved(
		content(
			{ sensors: [SENSOR], secrets: ["api_key"], triggers: [{ kind: "schedule", every: "1h" }, { kind: "state", entity: "binary_sensor.door" }], inputs: [{ type: "text", key: "note", name: "Note", default: "" }], followUps: [{ key: "off", name: "Off" }], ...PERSONAL, ...settings },
			"return 1",
			"return 2",
		),
	);
	service.start(id, 1);
	const state = service.state(id, 1);
	state.store.set("counter", 1);
	state.expose.sensor("next", "Paper");
	state.later.schedule("1h", { key: "off" });
	service.setInput(id, "note", "x");
	service.savePersonal(id, SAM, { station: "Mill Road" });
	const runId = service.beginRun({ appletId: id, version: 1, trigger: { kind: "manual" }, test: false });
	const result = { ok: true as const, value: 1, returned: 1, steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 };
	service.finishRun(runId, result, [{ userId: 2, ms: 1, result }]);
	return { id, runId };
}

const count = (db: DatabaseSync, table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const only = (list: RemovedApplet[]) => {
	expect(list).toHaveLength(1);
	return list[0]!;
};

describe("removing", () => {
	it("keeps a deleted applet with everything under it, off and with nothing to come", () => {
		const rig = serviceRig();
		rig.home.connect();
		rig.service.listen();
		const { id } = full(rig);
		const before = Object.fromEntries(TABLES.map((t) => [t, count(rig.settings.db, t)]));
		rig.service.delete(id, "Alex");

		expect(rig.service.removed()).toEqual([{ id, name: "Bin day", removedAt: rig.clock.at, removedBy: "Alex", how: "deleted", daysLeft: 30 }]);
		expect(Object.fromEntries(TABLES.map((t) => [t, count(rig.settings.db, t)]))).toEqual({ ...before, applet_followups: 0 });
		expect(rig.settings.db.prepare("SELECT slug, removed_slug, enabled FROM applets").get()).toEqual({ slug: `~${id}`, removed_slug: "bin_day", enabled: 0 });
		expect(rig.service.haApplets()).toEqual([]);
		expect([...rig.home.subscriptions.values()]).toEqual([]);
		expect(rig.timers.size).toBe(0);
	});

	it("keeps the draft of an applet rejected before any approval", () => {
		const rig = serviceRig();
		const { id } = rig.service.draft(content());
		rig.service.reject(id, "Alex");
		expect(only(rig.service.removed())).toMatchObject({ how: "rejected", removedBy: "Alex" });
		expect(count(rig.settings.db, "applet_versions")).toBe(1);
	});

	it("starts nothing for it after a restart or when its times come", () => {
		const rig = serviceRig();
		const { id } = full(rig);
		rig.service.delete(id, "Alex");
		const next = rig.restart();
		next.home.connect();
		next.service.listen();
		next.advance(rig.clock.at + 2 * DAY);
		expect(count(next.settings.db, "applet_runs")).toBe(1);
		expect([...next.home.subscriptions.values()]).toEqual([]);
	});

	it("forgets the run that waited for a free place", async () => {
		const rig = serviceRig();
		const busy = [1, 2, 3, 4].map((n) => rig.approved(content({ name: `Busy ${n}` }, `await tools.http("GET", "http://test.example/${n}")`)).id);
		for (const id of busy) rig.service.testRun(id, 1);
		await rig.http.calls(4);
		const { id } = rig.approved(content());
		expect(rig.service.testRun(id, 1)).toBe("waiting");
		rig.service.delete(id, "Alex");
		rig.service.undelete(id);
		expect(rig.service.read(id, ADMIN)).toMatchObject({ waiting: 0 });
		for (let n = 0; n < 4; n++) rig.http.release();
	});

	it("is out of reach of every list, lookup and action", async () => {
		const rig = serviceRig();
		const { service } = rig;
		const { id, runId } = full(rig);
		const draft = service.draft(content({ ...PERSONAL }, "return 3", "return 2"), id);
		service.delete(id, "Alex");

		expect(service.list(ADMIN)).toEqual([]);
		expect(service.list(SAM)).toEqual([]);
		expect(service.read(id, ADMIN)).toBeUndefined();
		expect(service.read(id, SAM)).toBeUndefined();
		expect(service.haApplets()).toEqual([]);
		expect(service.secretList()).toEqual([]);
		expect(service.runs(id, ADMIN)).toEqual({ runs: [], more: false });
		expect(service.readRun(runId, ADMIN)).toBeUndefined();
		for (const act of [
			() => service.name(id),
			() => service.draft(content(), id),
			() => service.approve(id, draft),
			// Not "the draft changed": a removed applet has nothing to read.
			() => service.approve(id, { revision: draft.revision + 1, hash: draft.hash }),
			() => service.reject(id, "Alex"),
			() => service.pin(id, 1, true),
			() => service.restore(id, 1),
			() => service.start(id, 1),
			() => service.stopThenStart(id, 1),
			() => service.stop(id),
			() => service.delete(id, "Alex"),
			() => service.testRun(id, 1),
			() => service.trigger(id, "call"),
			() => service.requireReady(id),
			() => service.state(id, 1),
			() => service.beginRun({ appletId: id, version: 1, trigger: { kind: "manual" }, test: false }),
			() => service.setInput(id, "note", "y"),
			() => service.savePersonal(id, ADMIN, { station: "y" }),
			() => service.clearStore(id),
			() => service.setDailyAiTokens(id, 5),
		]) {
			expect(act, String(act)).toThrow(NOTHING);
		}
		await expect(service.setModel(id, { thinking: null })).rejects.toThrow(NOTHING);
	});

	it("frees its name and entity ids for another applet", () => {
		const rig = serviceRig();
		const { id } = rig.approved(content({ sensors: [SENSOR] }));
		rig.service.delete(id, "Alex");
		const again = rig.service.draft(content({ sensors: [SENSOR] }));
		expect(rig.service.read(again.id, ADMIN)).toMatchObject({ slug: "bin_day" });
	});

	it("says on an approved applet that its last draft was rejected, until there is a newer one", () => {
		const rig = serviceRig();
		const { id } = rig.approved(content());
		rig.service.draft(content({}, "return 2"), id);
		rig.service.reject(id, "Alex");
		expect(rig.service.removed()).toEqual([]);
		expect(rig.service.read(id, ADMIN)).toMatchObject({ draftRejectedAt: rig.clock.at });
		rig.service.draft(content({}, "return 3"), id);
		expect(rig.service.read(id, ADMIN)).not.toHaveProperty("draftRejectedAt");
	});
});

describe("bringing back", () => {
	it("brings an approved applet back off, still approved, with what was kept", () => {
		const rig = serviceRig();
		const { id, runId } = full(rig);
		rig.service.delete(id, "Alex");
		expect(rig.service.undelete(id)).toEqual({ name: "Bin day" });

		const back = rig.service.read(id, ADMIN) as AppletDetail;
		expect(back).toMatchObject({ slug: "bin_day", on: false, activeVersion: 1, followUps: [], store: [{ key: "counter" }], filledIn: 1 });
		expect(back.versions[0]!.approvedAt).toBeDefined();
		expect(rig.service.readRun(runId, ADMIN)).toBeDefined();
		expect(rig.service.removed()).toEqual([]);
		rig.service.start(id, 1);
	});

	it("brings a rejected applet back as a draft that needs approval", () => {
		const rig = serviceRig();
		const { id } = rig.service.draft(content());
		rig.service.reject(id, "Alex");
		rig.service.undelete(id);
		expect(rig.service.read(id, ADMIN)).toMatchObject({ on: false, draftVersion: 1 });
		expect(() => rig.service.start(id, 1)).toThrow("v1 is not an approved version");
	});

	it("takes a free name when the old one is taken, and says so", () => {
		const rig = serviceRig();
		const { id } = rig.approved(content({ sensors: [SENSOR] }));
		rig.service.delete(id, "Alex");
		rig.service.draft(content({ sensors: [SENSOR] }));
		expect(rig.service.undelete(id)).toEqual({ name: "Bin day", slug: "bin_day_2" });
		expect((rig.service.read(id, ADMIN) as AppletDetail).entities.map((e) => e.id)).toContain("sensor.applet_bin_day_2_next");
	});

	it("takes a free name too when another applet took its entity ids under another name", () => {
		const rig = serviceRig();
		const { id } = rig.approved(content({ name: "Bin", sensors: [{ kind: "sensor", key: "day_next", name: "Next" }] }));
		rig.service.delete(id, "Alex");
		rig.service.draft(content({ sensors: [SENSOR] }));
		expect(rig.service.undelete(id)).toEqual({ name: "Bin", slug: "bin_2" });
	});

	it("refuses what was not removed", () => {
		const rig = serviceRig();
		const { id } = rig.approved(content());
		expect(() => rig.service.undelete(id)).toThrow("there is no such removed applet");
		expect(() => rig.service.purge(id)).toThrow("there is no such removed applet");
		expect(rig.service.read(id, ADMIN)).toBeDefined();
	});
});

describe("purging", () => {
	const removedRig = () => {
		const rig = serviceRig();
		const { id } = full(rig);
		rig.service.delete(id, "Alex");
		return { ...rig, id };
	};

	it("deletes it with everything under it on Delete now", () => {
		const rig = removedRig();
		expect(rig.service.purge(rig.id)).toBe("Bin day");
		for (const table of TABLES) expect(count(rig.settings.db, table), table).toBe(0);
	});

	it("purges at boot after 30 days, not a moment before", () => {
		const rig = removedRig();
		const removedAt = rig.clock.at;
		rig.clock.at = removedAt + 30 * DAY - 1;
		const early = rig.restart();
		expect(only(early.service.removed()).daysLeft).toBe(1);
		early.service.close();
		early.settings.close();
		rig.clock.at = removedAt + 30 * DAY;
		const late = rig.open();
		expect(late.service.removed()).toEqual([]);
		expect(count(late.settings.db, "applet_runs")).toBe(0);
	});

	it("purges the old ones at each removal", () => {
		const rig = removedRig();
		rig.clock.at += 31 * DAY;
		expect(only(rig.service.removed()).daysLeft).toBe(0);
		const other = rig.service.draft(content({ name: "Other" }));
		rig.service.reject(other.id, "Alex");
		expect(only(rig.service.removed()).name).toBe("Other");
	});

	it("never purges early when the clock jumped back", () => {
		const rig = removedRig();
		rig.clock.at -= 400 * DAY;
		const next = rig.restart();
		expect(only(next.service.removed()).daysLeft).toBe(30);
	});
});

describe("the frames", () => {
	it("lists, brings back and purges for an admin, naming who removed it, and audits each", async () => {
		const rig = serviceRig();
		const audit: string[] = [];
		const actor = { userId: 1, role: "admin", displayName: "Alex", allowedAreas: [] } as unknown as Actor;
		const send = (frame: Record<string, unknown>) => {
			const message = frame as unknown as ClientFrame;
			if (!isAppletFrame(message)) throw new Error("not an applet frame");
			return handleAppletFrame({ applets: rig.service, actor, audit: (note) => audit.push(note), toAdmins: () => undefined }, message);
		};
		const { id } = rig.approved(content());
		await send({ type: "applet_delete", id });
		expect(await send({ type: "applet_removed_list" })).toMatchObject([{ id, removedBy: "Alex", how: "deleted" }]);
		expect(await send({ type: "applet_undelete", id })).toEqual({});
		rig.service.draft(content({}, "return 2"), id);
		await send({ type: "applet_reject", id });
		await send({ type: "applet_delete", id });
		await send({ type: "applet_purge", id });
		expect(await send({ type: "applet_removed_list" })).toEqual([]);
		expect(audit).toEqual([
			'deleted applet "Bin day"',
			'brought back the removed applet "Bin day"',
			'rejected the draft v2 of applet "Bin day"',
			'deleted applet "Bin day"',
			'deleted the removed applet "Bin day" for good',
		]);
	});
});

describe("what the agent reads", () => {
	const reader = (rig: ReturnType<typeof serviceRig>) => {
		const tools = createAppletTools({ applets: rig.service, ha: rig.home.ha, actor: () => undefined });
		return async (name: string, args: Record<string, unknown> = {}) => {
			const answer = (await tools.find((t) => t.name === name)!.execute(args, {} as never, {} as never)) as { output: { text: string }[] };
			return answer.output.map((o) => o.text).join("");
		};
	};

	it("is told in applet_list what was removed, when, how and by whom, the newest 20", async () => {
		const rig = serviceRig();
		for (let n = 1; n <= 22; n++) {
			const { id } = rig.service.draft(content({ name: `Applet ${n}` }));
			rig.clock.at += 1000;
			rig.service.reject(id, "Alex");
		}
		const text = await reader(rig)("applet_list");
		expect(text).toContain("There are no applets.");
		expect(text).toContain(`{"id":22,"name":"Applet 22","how":"rejected","by":"Alex","at":"${new Date(rig.clock.at).toISOString()}","daysLeft":30}`);
		expect(text).toContain('"name":"Applet 3"');
		expect(text).not.toContain('"name":"Applet 2"');
		expect(text).toContain("and 2 older.");
	});

	it("is told in applet_list and applet_read that the last draft was rejected", async () => {
		const rig = serviceRig();
		const call = reader(rig);
		const { id } = rig.approved(content());
		rig.service.draft(content({}, "return 2"), id);
		rig.service.reject(id, "Alex");
		const said = `"lastDraftRejected":"${new Date(rig.clock.at).toISOString()}"`;
		expect(await call("applet_list")).toContain(said);
		expect(await call("applet_read", { id })).toContain(said);
	});

	it("names store entries so that the redaction leaves harmless names", async () => {
		const rig = serviceRig();
		const { id } = rig.approved(content());
		rig.service.state(id, 1).store.set("last_pickup", 1);
		const text = redactText(await reader(rig)("applet_read", { id }));
		expect(text).toContain('{"name":"last_pickup","bytes":12}');
	});
});

describe("the draft check", () => {
	it("refuses a local time that was not awaited", () => {
		expect(() => checkDraft({ settings: {}, run: 'const t = "at " + tools.time.local(0); return t' })).toThrow('takes the promise of tools.time.local');
	});
});

describe("the database", () => {
	it("of 2.2.0 keeps every applet, version, run and what people stored", () => {
		const db = new DatabaseSync(":memory:");
		db.exec("PRAGMA foreign_keys = ON");
		const before = MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === "0005_removed_applets"));
		migrate(db, before);
		db.exec(`INSERT INTO users (id, username, role, created_at, updated_at) VALUES (2, 'sam', 'member', 1, 1);
			INSERT INTO applets (id, slug, active_version, enabled, last_version, last_revision) VALUES (1, 'a', 1, 1, 2, 3), (2, 'b', NULL, 0, 1, 1);
			INSERT INTO applet_versions (applet_id, version, settings, run_body, hash, revision, approved_at) VALUES (1, 1, '{}', 'return 1', 'h', 1, 5), (1, 2, '{}', 'return 2', 'h', 3, NULL), (2, 1, '{}', 'return 3', 'h', 1, NULL);
			INSERT INTO applet_runs (id, applet_id, version, trigger_kind, trigger_data, test, started_at) VALUES (1, 1, 1, 'manual', 'null', 0, 5);
			INSERT INTO applet_run_parts VALUES (1, 2, 1, 1, NULL, '1', '[]', '[]', 0, '[]', 0, 0);
			INSERT INTO applet_kv (applet_id, user_id, key, value) VALUES (1, 0, 'k', '1'), (1, 2, 'mine', '2');
			INSERT INTO applet_personal VALUES (1, 2, '{"station":"x"}');
			INSERT INTO applet_followups (applet_id, user_id, key, due_at, data, test_version) VALUES (1, 2, 'again', 9, 'null', 0);
			INSERT INTO applet_inputs VALUES (1, 'note', '"x"');
			INSERT INTO applet_entities VALUES (1, 'sensor', 'next', '1', '{}', 5);`);
		const rows = () => TABLES.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().map((row) => ({ ...row })));
		const was = rows();
		migrate(db, MIGRATIONS);
		const added = { removed_at: null, removed_by: null, removed_how: null, removed_slug: null, draft_rejected_at: null };
		expect(rows()).toEqual([was[0]!.map((row) => ({ ...row, ...added })), ...was.slice(1)]);
		db.close();
	});

	it("is empty to the import when its applets are all removed ones", async () => {
		const dir = tempDir();
		await install(dir, "boss");
		SettingsDb.open(dir).close();
		const data = new DataImport({ dataDir: dir });
		sql(dir, "jeffi.sqlite", "INSERT INTO applets (slug) VALUES ('a')");
		expect(data.empty()).toBe(false);
		sql(dir, "jeffi.sqlite", "UPDATE applets SET removed_at = 1");
		expect(data.empty()).toBe(true);
	});
});
