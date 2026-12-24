/**
 * A failed `AgentRuntime.open` closes what it opened, last opened first (real on-disk runtime, so integration, not unit): the Home Assistant undo store throws
 * after the approval registry (and its timer) started, so the approvals stop before the harness closes the database, no timer is
 * left running, and the database connection is closed.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalRegistry } from "../src/approvals/registry.ts";
import { loadGuard } from "../src/config/guard.ts";
import { AgentRuntime } from "../src/harness/runtime.ts";
import { fauxModels, localHosts, testConfig } from "./helpers.ts";

vi.mock("../src/ha/undo.ts", () => ({
	HaUndoStore: class {
		constructor() {
			throw new Error("undo store failed to start");
		}
	},
}));

let dir = "";
let guard: Awaited<ReturnType<typeof loadGuard>> | undefined;
afterEach(async () => {
	vi.restoreAllMocks();
	await guard?.close?.();
	guard = undefined;
	if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

describe("AgentRuntime.open failure", () => {
	it("unwinds in reverse order and leaves no timer behind", async () => {
		dir = mkdtempSync(join(tmpdir(), "jeffi-open-fail-"));
		const events: string[] = [];
		const trace = <T extends object>(proto: T, method: keyof T & string, label: string) => {
			const original = proto[method] as unknown as (...args: unknown[]) => unknown;
			vi.spyOn(proto, method as never).mockImplementation(function (this: unknown, ...args: unknown[]) {
				events.push(label);
				return original.apply(this, args);
			} as never);
		};
		trace(ApprovalRegistry.prototype, "start", "approvals.start");
		trace(ApprovalRegistry.prototype, "stop", "approvals.stop");
		trace(SqliteStorage.prototype, "close", "database.close");
		const timers = new Set<unknown>();
		const realSet = globalThis.setInterval;
		const realClear = globalThis.clearInterval;
		vi.spyOn(globalThis, "setInterval").mockImplementation(((...args: Parameters<typeof setInterval>) => {
			const id = realSet(...args);
			timers.add(id);
			return id;
		}) as typeof setInterval);
		vi.spyOn(globalThis, "clearInterval").mockImplementation(((id: Parameters<typeof clearInterval>[0]) => {
			timers.delete(id);
			realClear(id);
		}) as typeof clearInterval);

		const config = testConfig(dir, []);
		guard = await loadGuard(config);
		await expect(AgentRuntime.open({ config, guard, modelSetup: fauxModels().setup, envFactory: localHosts(dir), brain: { webAccessBin: null } })).rejects.toThrow("undo store failed to start");

		expect(events).toEqual(["approvals.start", "approvals.stop", "database.close"]);
		expect([...timers]).toEqual([]);
	});
});
