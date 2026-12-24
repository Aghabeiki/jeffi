import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
