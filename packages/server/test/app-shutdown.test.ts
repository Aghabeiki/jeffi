/** Shutdown: the audit log holds every record handed over before the app closed. */
import { createServer } from "node:net";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startApp } from "../src/app.ts";
import { loadGuard } from "../src/config/guard.ts";
import { GENERAL_SECTION } from "../src/config/general.ts";
import { SettingsStore } from "../src/store/settings.ts";
import type { AuditRecord } from "../src/guard/types.ts";
import { maskingGuard, SecretMask } from "../src/vault/mask.ts";
import { boot, fauxModels, localHosts, removeDir, tempDir, testConfig } from "./helpers.ts";

const dirs: string[] = [];
afterEach(async () => {
	for (const d of dirs.splice(0)) await removeDir(d);
});

describe("app shutdown", () => {
	it("closes the guard after the runtime, so a record written right before shutdown is on disk", async () => {
		const dir = await tempDir("jeffi-shutdown-");
		dirs.push(dir);
		const guard = await loadGuard(testConfig(dir));
		const close = vi.spyOn(guard, "close");
		const app = await boot({ dataDir: dir, guard, faux: fauxModels() });
		guard.audit({ kind: "outcome", at: Date.UTC(2026, 11, 7, 12), callId: "last-call", conversationId: "c", isError: false, durationMs: 1 } as AuditRecord);
		await app.close();
		expect(close).toHaveBeenCalledTimes(1);
		const audit = join(dir, "audit");
		expect(existsSync(audit)).toBe(true);
		const text = readdirSync(audit).map((f) => readFileSync(join(audit, f), "utf8")).join("");
		expect(text).toContain('"callId":"last-call"');
	});

	it("leaves a settings store the caller passed in open (the guard shares it), and closes the one it opened itself", async () => {
		const dir = await tempDir("jeffi-shutdown-");
		dirs.push(dir);
		const settings = SettingsStore.open(dir);
		const guard = await loadGuard(testConfig(dir), settings);
		const app = await startApp({ config: testConfig(dir), guard, settings, port: 0, bind: "127.0.0.1", modelSetup: fauxModels().setup, envFactory: localHosts(dir), webDist: join(dir, "no-web"), brain: { webAccessBin: null }, onReport: () => undefined });
		await app.close();
		expect(() => settings.value(GENERAL_SECTION)).not.toThrow();
		settings.close();
	});

	it("closes the guard (flushing the audit) when the API cannot listen, and maskingGuard forwards close", async () => {
		const dir = await tempDir("jeffi-shutdown-");
		dirs.push(dir);
		const busy = createServer();
		await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", resolve));
		try {
			const guard = await loadGuard(testConfig(dir));
			const close = vi.spyOn(guard, "close");
			const masked = maskingGuard(guard, new SecretMask());
			await expect(
				startApp({
					config: testConfig(dir),
					guard: masked,
					port: (busy.address() as { port: number }).port,
					bind: "127.0.0.1",
					modelSetup: fauxModels().setup,
					envFactory: localHosts(dir),
					webDist: join(dir, "no-web"),
					brain: { webAccessBin: null },
					onReport: () => undefined,
				}),
			).rejects.toThrow();
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			busy.close();
		}
	});
});
