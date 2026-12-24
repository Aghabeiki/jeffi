/**
 * HaClient's timing behaviour (reconnects, keepalive, debounce, service timeouts) against a real local WebSocket server and
 * real timers: integration, not unit (the unit rule is < 1 s per test and no sockets).
 */
import { describe, expect, it } from "vitest";
import { setup } from "./ha-client-helpers.ts";

describe("HaClient", () => {
	it("the handshake timer ends with the handshake: a snapshot slower than it still loads", async () => {
		const { ha, mock } = await setup("auto", { handshakeMs: 100 });
		mock.statesDelayMs = 250;
		await ha.reconfigure();
		expect(ha.status().connected).toBe(true);
		expect(mock.connections).toBe(1);
	});

	it("reports auth_invalid without reconnecting in a loop, and recovers after a reconfigure", async () => {
		const { ha, mock } = await setup();
		mock.rejectAuth = true;
		await ha.reconfigure();
		expect(ha.status()).toMatchObject({ connected: false, error: expect.stringContaining("rejected the access token") });
		await new Promise((r) => setTimeout(r, 80));
		expect(mock.connections).toBe(1);
		await expect(ha.wsCommand({ type: "get_config" })).rejects.toThrow("rejected");
		mock.rejectAuth = false;
		await ha.reconfigure();
		expect(ha.status().connected).toBe(true);
	});

	it("reconnects after the socket drops and stop() rejects pending commands", async () => {
		const { ha, mock } = await setup();
		await ha.reconfigure();
		for (const ws of mock.sockets) ws.terminate();
		await expect.poll(() => mock.connections, { timeout: 800 }).toBe(2);
		await expect.poll(() => ha.status().connected, { timeout: 800 }).toBe(true);
		const pending = ha.wsCommand({ type: "never_answered_in_time" }, 5000);
		const stopped = ha.stop();
		await expect(pending).rejects.toThrow();
		await stopped;
		expect(ha.status()).toEqual({ connected: false, source: "none" });
	});

	it("opens at most one live connection for concurrent reconfigure() calls", async () => {
		const { ha, mock } = await setup();
		await Promise.all([ha.reconfigure(), ha.reconfigure()]);
		expect(ha.status().connected).toBe(true);
		await new Promise((r) => setTimeout(r, 50));
		expect(mock.sockets.filter((ws) => ws.readyState === ws.OPEN)).toHaveLength(1);
	});

	it("pings on a period, accepts Core's `pong` answer, and reconnects when pongs stop (half-open socket)", async () => {
		const { ha, mock } = await setup("auto", { pingIntervalMs: 20, pongTimeoutMs: 40 });
		mock.pings = "pong";
		await ha.reconfigure();
		await new Promise((r) => setTimeout(r, 110));
		expect(mock.commands.filter((c) => c.type === "ping").length).toBeGreaterThanOrEqual(2);
		expect(mock.connections).toBe(1);
		expect(ha.status().connected).toBe(true);
		mock.pings = "drop";
		await expect.poll(() => mock.connections, { timeout: 600, interval: 10 }).toBe(2);
		mock.pings = "pong";
		await expect.poll(() => ha.status().connected, { timeout: 600, interval: 10 }).toBe(true);
	});

	it("stops pinging after stop()", async () => {
		const { ha, mock } = await setup("auto", { pingIntervalMs: 15, pongTimeoutMs: 40 });
		mock.pings = "pong";
		await ha.reconfigure();
		await ha.stop();
		const sent = mock.commands.filter((c) => c.type === "ping").length;
		await new Promise((r) => setTimeout(r, 60));
		expect(mock.commands.filter((c) => c.type === "ping").length).toBe(sent);
	});

	it("gives a service call its own timeout, says it may still be running, and keeps the connection", async () => {
		const { ha, mock } = await setup("auto", { serviceTimeoutMs: 50 });
		await ha.reconfigure();
		mock.holdServices = true;
		const failed = await ha.callService("script", "slow_one").catch((e: Error & { code?: string }) => e);
		expect((failed as Error).message).toContain("script.slow_one did not answer within 0.05 s");
		expect((failed as Error).message).toContain("may still be running in Home Assistant — check state before retrying");
		expect((failed as { code?: string }).code).toBe("timeout");
		expect(ha.status().connected).toBe(true);
	});

	it("coalesces a burst of registry events into one reload per registry", async () => {
		const { ha, mock } = await setup("auto", { registryDebounceMs: 30 });
		await ha.reconfigure();
		const lists = (type: string) => mock.commands.filter((c) => c.type === type).length;
		const entityLists = lists("config/entity_registry/list");
		const areaLists = lists("config/area_registry/list");
		mock.entities = [{ entity_id: "sensor.temp", area_id: "kitchen", device_id: "dev1" }];
		for (let i = 0; i < 25; i++) mock.emit({ event_type: "entity_registry_updated", data: { action: "update" } });
		for (let i = 0; i < 5; i++) mock.emit({ event_type: "area_registry_updated", data: {} });
		await expect.poll(() => ha.resolveEntityArea("sensor.temp"), { interval: 10 }).toBe("kitchen");
		await new Promise((r) => setTimeout(r, 60));
		expect(lists("config/entity_registry/list") - entityLists).toBe(1);
		expect(lists("config/area_registry/list") - areaLists).toBe(1);
	});
});
