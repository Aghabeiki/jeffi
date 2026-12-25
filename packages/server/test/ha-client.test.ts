import { describe, expect, it, vi } from "vitest";
import { SETTINGS_SPECS, saveSettingsSection } from "../src/api/settings-sections.ts";
import { HA_SECTION, normalizeHaUrl } from "../src/ha/settings.ts";
import { setup, STATE_LIGHT, TOKEN } from "./ha-client-helpers.ts";

describe("HaClient", () => {
	it("authenticates through the supervisor, loads a snapshot and resolves inherited areas", async () => {
		const { ha, mock } = await setup();
		await ha.reconfigure();
		expect(ha.status()).toEqual({ connected: true, source: "supervisor" });
		const snap = ha.snapshot();
		expect(snap.config.location_name).toBe("Home");
		expect(snap.areas).toHaveLength(2);
		expect(snap.devices).toHaveLength(1);
		expect(snap.entities).toHaveLength(2);
		expect(snap.states).toEqual([STATE_LIGHT]);
		expect(snap.mobileNotifyServices).toEqual(["mobile_app_pixel"]);
		expect(snap.networkUrls.internal).toBe("http://ha.local:8123");
		expect(ha.resolveEntityArea("light.kitchen")).toBe("kitchen");
		expect(ha.resolveEntityArea("sensor.temp")).toBe("living");
		expect(ha.resolveEntityArea("nope.nothing")).toBeUndefined();
		const meta = ha.meta(false);
		expect(meta).toMatchObject({ connected: true, haVersion: "2026.1.0", entityCount: 1, areaCount: 2, internalUrl: "http://ha.local:8123", externalUrl: null });
		expect(mock.commands.filter((c) => c.type === "subscribe_events").map((c) => c.event_type).sort()).toEqual(["area_registry_updated", "device_registry_updated", "entity_registry_updated", "state_changed"]);
	});

	it("follows state_changed and entity_registry_updated events", async () => {
		const { ha, mock } = await setup();
		await ha.reconfigure();
		mock.emit({ event_type: "state_changed", data: { entity_id: "light.kitchen", new_state: { ...STATE_LIGHT, state: "off" } } });
		mock.emit({ event_type: "state_changed", data: { entity_id: "light.new", new_state: { entity_id: "light.new", state: "on", attributes: {} } } });
		await expect.poll(() => ha.snapshot().states.length).toBe(2);
		expect(ha.snapshot().states.find((s) => s.entity_id === "light.kitchen")?.state).toBe("off");
		mock.emit({ event_type: "state_changed", data: { entity_id: "light.new", new_state: null } });
		await expect.poll(() => ha.snapshot().states.length).toBe(1);
		mock.entities = [{ entity_id: "sensor.temp", area_id: "kitchen", device_id: "dev1" }];
		mock.emit({ event_type: "entity_registry_updated", data: {} });
		await expect.poll(() => ha.resolveEntityArea("sensor.temp")).toBe("kitchen");
	});

	it("runs commands and REST calls over the same connection (external mode, pasted dashboard URL)", async () => {
		const { ha, mock } = await setup("external");
		await ha.reconfigure();
		expect(ha.status().source).toBe("external");
		await ha.callService("light", "turn_on", { brightness: 10 }, { entity_id: "light.kitchen" }, true);
		expect(mock.commands.find((c) => c.type === "call_service")).toMatchObject({ domain: "light", service: "turn_on", service_data: { brightness: 10 }, target: { entity_id: "light.kitchen" }, return_response: true });
		await expect(ha.listTraces("automation")).resolves.toEqual([{ run_id: "r1" }]);
		await expect(ha.getTrace("script", "s1", "r9")).resolves.toEqual({ run_id: "r9" });
		await ha.updateEntityRegistry("light.kitchen", { area_id: "living" });
		expect(mock.commands.find((c) => c.type === "config/entity_registry/update")).toMatchObject({ entity_id: "light.kitchen", area_id: "living" });
		await ha.listHaUsers();
		const jpeg = await ha.fetchCameraJpeg("camera.door");
		expect(jpeg.contentType).toBe("image/jpeg");
		expect([...jpeg.bytes]).toEqual([0xff, 0xd8, 0xff]);
		await expect(ha.restJson("GET", "/missing")).rejects.toThrow("404");
	});

	it("saves the ha section through SETTINGS_SPECS and reconnects with the new mode", async () => {
		const { ha, mock, settings, host } = await setup();
		const offline = vi.fn(async () => undefined);
		const runtime = { ha, settings, guard: { audit: () => undefined }, appletsMqtt: { offline } } as never;
		const ctx = { runtime };
		const view = await saveSettingsSection(ctx, { type: "settings_save", section: "ha", revision: 0, values: { mode: "external", url: `http://${host}` } }, () => undefined).catch((e: Error) => e);
		expect((view as Error).message).toContain("access token");
		const saved = await saveSettingsSection(ctx, { type: "settings_save", section: "ha", revision: 0, values: { mode: "external", url: `http://${host}/` }, secrets: { token: TOKEN } }, () => undefined);
		expect(saved.secrets).toMatchObject({ token: { set: true } });
		expect(saved.meta).toMatchObject({ source: "external", hasToken: true });
		expect(mock.connections).toBe(1);
		await saveSettingsSection(ctx, { type: "settings_save", section: "ha", revision: saved.revision, values: { mode: "off", url: "" } }, () => undefined);
		expect(ha.status()).toEqual({ connected: false, source: "none" });
		// Applets on MQTT say `offline` before each change of the connection.
		expect(offline).toHaveBeenCalledTimes(2);
		expect(SETTINGS_SPECS.ha.sectionDef).toBe(HA_SECTION);
	});

	it("clears cached snapshot data on stop() and rejects bad entity ids and REST paths", async () => {
		const { ha } = await setup();
		await ha.reconfigure();
		expect(ha.snapshot().entities).toHaveLength(2);
		await expect(ha.fetchCameraJpeg("../x")).rejects.toThrow("invalid entity id");
		await expect(ha.updateEntityRegistry("bad id", {})).rejects.toThrow("invalid entity id");
		await expect(ha.restJson("GET", "/a/../b")).rejects.toThrow("invalid");
		await ha.stop();
		const snap = ha.snapshot();
		expect([snap.states, snap.areas, snap.devices, snap.entities, snap.mobileNotifyServices]).toEqual([[], [], [], [], []]);
		expect(snap.config).toEqual({});
		expect(ha.meta(false).haVersion).toBeUndefined();
	});

	it("reports only a change of status, not every retry of an unreachable Home Assistant", async () => {
		const changes: string[] = [];
		const { ha, mock } = await setup("external", { report: ({ to }) => changes.push(to) });
		await ha.reconfigure();
		mock.close();
		// Long enough for several retries (10 to 20 ms apart).
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(changes).toEqual(["connecting", "connected", "disconnected"]);
	});

	it("normalizes pasted URLs and rejects bad ones", () => {
		expect(normalizeHaUrl("https://ha.example.com:8123/lovelace/0/")).toEqual({ httpBase: "https://ha.example.com:8123/api", wsUrl: "wss://ha.example.com:8123/api/websocket" });
		expect(normalizeHaUrl("http://ha.local/api")).toEqual({ httpBase: "http://ha.local/api", wsUrl: "ws://ha.local/api/websocket" });
		expect(() => normalizeHaUrl("ftp://x")).toThrow();
		expect(() => HA_SECTION.parse({ mode: "external", url: "" })).toThrow();
	});

	const conf = (server_port: unknown) => ({ server_port });
	it.each<[string, unknown, number]>([
		["a new install on port 80", { stable: conf(80), pending: null, active_config_type: "stable", default: conf(80) }, 80],
		["an existing install on 8123", { stable: conf(8123), pending: null, active_config_type: "stable", default: conf(80) }, 8123],
		["a pending configuration on trial", { stable: conf(8123), pending: conf(8000), active_config_type: "pending", default: conf(80) }, 8000],
		["a pending configuration that was not applied", { stable: conf(80), pending: conf(8000), active_config_type: "stable", default: conf(80) }, 80],
		["the built-in default", { stable: conf(9000), pending: null, active_config_type: "default", default: conf(80) }, 80],
		["the old default port, taken in recovery", { stable: conf(80), pending: null, active_config_type: "default_legacy_port", default: conf(80) }, 8123],
		["a Core that does not know the command", undefined, 8123],
		["a malformed answer", { stable: conf("80"), active_config_type: "stable" }, 8123],
		["an active configuration that is not there", { stable: conf(80), pending: null, active_config_type: "pending" }, 8123],
		["no object at all", "80", 8123],
	])("knows Core's port: %s", async (_what, httpConfig, port) => {
		const { ha, mock } = await setup();
		mock.httpConfig = httpConfig;
		await ha.reconfigure();
		expect(ha.status().connected).toBe(true);
		expect(ha.serverPort()).toBe(port);
	});

	it("reads Core's port again at the next connection, as after the restart a new port needs", async () => {
		const { ha, mock } = await setup();
		const on = (port: number) => ({ stable: conf(port), pending: null, active_config_type: "stable", default: conf(80) });
		mock.httpConfig = on(80);
		await ha.reconfigure();
		expect(ha.serverPort()).toBe(80);
		mock.httpConfig = on(8124);
		for (const socket of mock.sockets) socket.terminate();
		await vi.waitFor(() => expect(ha.serverPort()).toBe(8124));
		await ha.stop();
		expect(ha.serverPort()).toBe(8123);
	});

	it("handles null network/url responses without throwing in meta()", async () => {
		const { ha, mock } = await setup();
		mock.nullNetworkUrl = true;
		await ha.reconfigure();
		expect(ha.meta(false)).toMatchObject({ connected: true, source: "supervisor", haVersion: "2026.1.0" });
	});

	it("moves the device's area when Core refuses an entity area, and reports the device's prior area", async () => {
		const { ha, mock } = await setup();
		await ha.reconfigure();
		mock.refuseEntityArea = true;
		const done = await ha.updateEntityRegistry("sensor.temp", { area_id: "kitchen", name: "Temp" });
		expect(done.device).toEqual({ deviceId: "dev1", before: "living", after: "kitchen" });
		expect(mock.commands.find((c) => c.type === "config/device_registry/update")).toMatchObject({ device_id: "dev1", area_id: "kitchen" });
		const last = mock.commands.filter((c) => c.type === "config/entity_registry/update").at(-1)!;
		expect(last).toMatchObject({ entity_id: "sensor.temp", name: "Temp" });
		expect(last).not.toHaveProperty("area_id");
		expect(ha.resolveEntityArea("sensor.temp")).toBe("kitchen");
		await expect(ha.updateEntityRegistry("sensor.temp", { area_id: "living" }, { deviceFallback: false })).rejects.toThrow("device instead");
		await expect(ha.updateEntityRegistry("light.kitchen", { area_id: "living" })).rejects.toThrow("device instead"); // no device: nothing to fall back to
		mock.refuseEntityArea = false;
		await expect(ha.updateEntityRegistry("light.kitchen", { name: "K" })).resolves.toEqual({ result: null });
	});

	it("keeps the newest camera stills by snapshot id, only for the camera that took them", async () => {
		const { ha } = await setup();
		await ha.reconfigure();
		const first = await ha.captureCamera("camera.door");
		expect(first.snapId).toMatch(/^[0-9a-f]{16}$/);
		expect([...ha.cachedCamera("camera.door", first.snapId)!.bytes]).toEqual([0xff, 0xd8, 0xff]);
		expect(ha.cachedCamera("camera.porch", first.snapId)).toBeUndefined();
		expect(ha.cachedCamera("camera.door", "0000000000000000")).toBeUndefined();
		const later = [];
		for (let i = 0; i < 32; i++) later.push(await ha.captureCamera("camera.door"));
		expect(ha.cachedCamera("camera.door", first.snapId)).toBeUndefined();
		expect(ha.cachedCamera("camera.door", later[0]!.snapId)).toBeDefined();
	});
});
