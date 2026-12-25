import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POLICY_SECTION } from "../src/config/policy.ts";
import { SettingsDb } from "../src/store/db.ts";
import { MIGRATIONS } from "../src/store/migrations.ts";
import { defineSection, SettingsConflict, SettingsError, SettingsStore } from "../src/store/settings.ts";
import { removeDir, tempDir } from "./helpers.ts";
import { databaseBytes, tablesTextWithoutSecrets } from "./secret-leaks.ts";

const DEMO = defineSection<{ days: number; name: string }>({
	id: "demo",
	defaults: () => ({ days: 30, name: "jeffi" }),
	parse(raw) {
		const r = raw as { days?: unknown; name?: unknown };
		if (typeof r.days !== "number" || r.days < 1) throw new SettingsError("days must be at least 1");
		return { days: r.days, name: typeof r.name === "string" ? r.name : "jeffi" };
	},
});

let dir: string;
beforeEach(async () => {
	dir = await tempDir("jeffi-settings-");
});
afterEach(async () => {
	await removeDir(dir);
});

describe("SettingsStore", () => {
	it("sections: defaults, validated saves, revisions, conflicts, live events after commit, audit without values", () => {
		const store = SettingsStore.open(dir);
		try {
			expect(store.get(DEMO)).toEqual({ value: { days: 30, name: "jeffi" }, revision: 0, updatedAt: 0 });
			const events: unknown[] = [];
			const off = store.onChange(DEMO, (c) => events.push(c));
			const all: string[] = [];
			store.onChange(null, (c) => all.push(c.section));
			expect(store.save(DEMO, { days: 7, name: "jeffi" }, { expectRevision: 0 }).revision).toBe(1);
			expect(events).toEqual([{ section: "demo", revision: 1, value: { days: 7, name: "jeffi" } }]);
			expect(() => store.save(DEMO, { days: 0, name: "x" })).toThrow(/at least 1/);
			expect(() => store.save(DEMO, { days: 9, name: "x" }, { expectRevision: 0 })).toThrow(SettingsConflict);
			expect(store.update(DEMO, (v) => ({ ...v, name: "ops" })).value).toEqual({ days: 7, name: "ops" });
			expect(store.revision(DEMO)).toBe(2);
			// A failed transaction changes nothing and sends no event.
			expect(() =>
				store.transaction(() => {
					store.save(DEMO, { days: 99, name: "x" });
					store.secrets.set("demo/token", "rolled-back-secret-1");
					throw new Error("boom");
				}),
			).toThrow("boom");
			expect(store.get(DEMO)).toMatchObject({ value: { days: 7, name: "ops" }, revision: 2 });
			expect(store.secrets.has("demo/token")).toBe(false);
			expect(events).toHaveLength(2);
			off();
			store.save(DEMO, { days: 8, name: "ops" });
			expect(events).toHaveLength(2);
			expect(all).toEqual(["demo", "demo", "demo"]);
			// Another handle of the same database sees the same value (shared per file).
			const other = SettingsStore.open(dir);
			expect(other.value(DEMO).days).toBe(8);
			other.close();
		} finally {
			store.close();
		}
	});

	it("secrets: write-only values by name, never in settings rows or in the database once removed", () => {
		const store = SettingsStore.open(dir);
		try {
			const changed: string[] = [];
			store.secrets.onChange((n) => changed.push(n));
			store.secrets.set("demo/a", "value-a-0123456789", { meta: { baseUrl: "https://x" } });
			store.secrets.set("demo/b", "value-b-0123456789");
			store.secrets.set("other/c", "value-c-0123456789");
			expect(store.secrets.entry("demo/a")).toMatchObject({ value: "value-a-0123456789", meta: { baseUrl: "https://x" } });
			expect(store.secrets.names("demo/")).toEqual(["demo/a", "demo/b"]);
			expect(store.secrets.values("demo/").sort()).toEqual(["value-a-0123456789", "value-b-0123456789"]);
			expect(store.secrets.deletePrefix("demo/")).toBe(2);
			expect(store.secrets.names()).toEqual(["other/c"]);
			expect(() => store.secrets.deletePrefix("")).toThrow();
			expect(changed).toEqual(["demo/a", "demo/b", "other/c", "demo/a", "demo/b"]);
			expect(tablesTextWithoutSecrets(store.db)).not.toContain("value-");
			expect(databaseBytes(dir)).not.toContain("value-a-0123456789");
			expect(databaseBytes(dir)).not.toContain("value-b-0123456789");
		} finally {
			store.close();
		}
	});
});

describe("a stored row that no longer parses", () => {
	const broken = (): void => {
		const store = SettingsStore.open(dir);
		store.db.prepare("INSERT INTO settings (section, value, revision, updated_at) VALUES ('demo', '{\"days\":0}', 4, 1)").run();
		store.close();
	};

	it("is a state: told once, kept from update, cleared by an explicit save", () => {
		broken();
		const store = SettingsStore.open(dir);
		try {
			const told: (string | undefined)[] = [];
			store.onUnreadable((found) => told.push(found?.reason));
			expect(store.get(DEMO)).toMatchObject({ value: { days: 30 }, revision: 4, unreadable: { section: "demo", reason: "days must be at least 1" } });
			store.value(DEMO);
			expect(() => store.update(DEMO, (v) => ({ ...v, name: "ops" }))).toThrow("The saved demo settings can't be read, so nothing was changed.");
			expect(store.revision(DEMO)).toBe(4);
			expect(told).toEqual(["days must be at least 1"]);
			// Someone who listens later hears what is already known.
			const late: (string | undefined)[] = [];
			store.onUnreadable((found) => late.push(found?.section))();
			expect(late).toEqual(["demo"]);

			store.save(DEMO, { days: 5, name: "ops" }, { expectRevision: 4 });
			expect(told).toEqual(["days must be at least 1", undefined]);
			expect(store.unreadable()).toEqual([]);
			expect(store.update(DEMO, (v) => ({ ...v, days: 6 })).value.days).toBe(6);
		} finally {
			store.close();
		}
	});

	it("uses the section's own value for that state, and never quotes a row that is not JSON", () => {
		const store = SettingsStore.open(dir);
		try {
			store.db.prepare("INSERT INTO settings (section, value, revision, updated_at) VALUES ('demo', 'private words', 1, 1)").run();
			const found = store.get({ ...DEMO, unreadableValue: () => ({ days: 1, name: "careful" }) });
			expect(found.value).toEqual({ days: 1, name: "careful" });
			expect(found.unreadable).toEqual({ section: "demo", reason: "the saved value is not valid JSON", keys: [] });
		} finally {
			store.close();
		}
	});
});

describe("0004: the stored token of the removed integration", () => {
	it("goes from a database as 1.1.0 left it; every other secret stays", () => {
		const first = SettingsDb.open(dir, MIGRATIONS.slice(0, 1));
		const insert = first.db.prepare("INSERT INTO secrets (name, value, updated_at) VALUES (?, ?, 1)");
		const kept = ["applets/assist_token", "ha/token", "mcp/cmdb/header/Authorization", "notify/token"];
		for (const name of ["ha/assist_token", ...kept]) insert.run(name, `value-of-${name}`);
		first.close();
		const store = SettingsStore.open(dir);
		try {
			expect(store.secrets.names()).toEqual(kept);
			for (const name of kept) expect(store.secrets.get(name)).toBe(`value-of-${name}`);
		} finally {
			store.close();
		}
	});
});

describe("0002: the removed class `forbidden` leaves a stored policy", () => {
	const ask = { prod: "ask", staging: "ask", lab: "ask" };
	/** A database as 1.1.0 left it, holding `value` as its policy row. */
	function before(value: string): void {
		const first = SettingsDb.open(dir, MIGRATIONS.slice(0, 1));
		first.db.prepare("INSERT INTO settings (section, value, revision, updated_at) VALUES ('policy', ?, 7, 11)").run(value);
		first.db.prepare("INSERT INTO settings (section, value, revision, updated_at) VALUES ('general', '{\"forbidden\":1}', 2, 3)").run();
		first.close();
	}
	const rows = () => {
		const db = SettingsDb.open(dir);
		try {
			return Object.fromEntries(db.db.prepare("SELECT section, value, revision, updated_at FROM settings").all().map((r) => [r.section, { value: r.value as string, revision: r.revision, at: r.updated_at }]));
		} finally {
			db.close();
		}
	};

	it("from both matrices, every override and the tools table, and nothing else", () => {
		before(
			JSON.stringify({
				interactive: { write: ask, forbidden: ask },
				unattended: { forbidden: "deny" },
				overrides: [
					{ match: { tier: "lab" }, interactive: { forbidden: "deny" } },
					{ match: { host: "a" }, interactive: { forbidden: "deny" }, unattended: { read: "deny" } },
					{ match: { host: "b" }, unattended: { forbidden: "deny" } },
					{ match: { host: "c" }, interactive: { write: "deny" } },
				],
				tools: { mcp__a__b: "forbidden", mcp__a__c: "read" },
				grants: { minutes: 5, idleMinutes: 5 },
			}),
		);
		const after = rows();
		expect(after.policy).toMatchObject({ revision: 7, at: 11 });
		expect(JSON.parse(after.policy!.value)).toEqual({
			interactive: { write: ask },
			unattended: {},
			overrides: [
				{ match: { host: "a" }, interactive: {}, unattended: { read: "deny" } },
				{ match: { host: "c" }, interactive: { write: "deny" } },
			],
			tools: { mcp__a__b: "unknown", mcp__a__c: "read" },
			grants: { minutes: 5, idleMinutes: 5 },
		});
		expect(after.general).toEqual({ value: '{"forbidden":1}', revision: 2, at: 3 });
		const store = SettingsStore.open(dir);
		try {
			expect(store.get(POLICY_SECTION).unreadable).toBeUndefined();
		} finally {
			store.close();
		}
	});

	it.each(["not json {", "[1]", "null", '{"overrides":["x",null],"tools":[]}'])("leaves the row %s as it is and lets the server start", (value) => {
		before(value);
		expect(rows().policy!.value).toBe(value);
	});
});
