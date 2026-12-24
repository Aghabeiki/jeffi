import { afterEach, describe, expect, it } from "vitest";
import { GENERAL_DEFAULTS, GENERAL_SECTION } from "../src/config/general.ts";
import { loadConfig } from "../src/config/index.ts";
import { SettingsConflict, SettingsError, SettingsStore } from "../src/store/settings.ts";
import { removeDir, tempDir } from "./helpers.ts";

const dirs: string[] = [];
afterEach(async () => {
	for (const d of dirs.splice(0)) await removeDir(d);
});

describe("config", () => {
	it("loads without any agent.yaml: listen address from the environment, everything else in the settings database", () => {
		const config = loadConfig({ dataDir: "/tmp/jeffi-unused" });
		expect(config.server).toMatchObject({ bind: process.env.BIND || "127.0.0.1", port: process.env.PORT ? Number(process.env.PORT) : 7420, ingressPeer: "172.30.32.2" });
		const dirs = { dataDir: "/tmp/jeffi-unused" };
		expect(loadConfig(dirs, {}).server.ingressPort).toBeUndefined();
		expect(loadConfig(dirs, { SUPERVISOR_TOKEN: "t" }).server.ingressPort).toBe(7422);
		expect(loadConfig(dirs, { SUPERVISOR_TOKEN: "t", INGRESS_PORT: "7500" }).server.ingressPort).toBe(7500);
		expect(loadConfig(dirs, { INGRESS_PORT: "7501" }).server.ingressPort).toBe(7501);
		// Hosts are not configuration: they come from the hosts database (src/hosts/store.ts).
		expect(config.hosts).toEqual([]);
	});

});

describe("general settings section", () => {
	it("has defaults, refuses bad values and a stale revision, and follows saves live", async () => {
		const dir = await tempDir("jeffi-general-");
		dirs.push(dir);
		const store = SettingsStore.open(dir);
		expect(store.value(GENERAL_SECTION)).toEqual(GENERAL_DEFAULTS);
		const seen: number[] = [];
		const off = store.onChange(GENERAL_SECTION, ({ value }) => seen.push((value as typeof GENERAL_DEFAULTS).maxTurns));
		for (const bad of [{ name: "" }, { name: "x".repeat(61) }, { name: "a\nb" }, { maxTurns: 0 }, { maxTurns: 1.5 }, { approvalTimeoutMinutes: 0 }, { subagentsMaxConcurrent: 99 }, { compactIdle: "yes" }, { compactIdlePercent: 9 }, { compactIdlePercent: 91 }, { compactIdleMinutes: 4 }, { compactIdleMinutes: 10_081 }]) {
			expect(() => store.save(GENERAL_SECTION, { ...GENERAL_DEFAULTS, ...bad }), JSON.stringify(bad)).toThrow(SettingsError);
		}
		const first = store.save(GENERAL_SECTION, { ...GENERAL_DEFAULTS, name: "  lab agent ", maxTurns: 25 }, { expectRevision: 0 });
		expect(first.value).toMatchObject({ name: "lab agent", maxTurns: 25 });
		expect(() => store.save(GENERAL_SECTION, GENERAL_DEFAULTS, { expectRevision: 0 })).toThrow(SettingsConflict);
		expect(seen).toEqual([25]);
		off();
		// A row with an unknown key still reads: the key is dropped.
		expect(GENERAL_SECTION.parse({ unattendedRetentionDays: 7, maxTurns: 9 })).toEqual({ ...GENERAL_DEFAULTS, maxTurns: 9 });
		store.close();
	});
});
