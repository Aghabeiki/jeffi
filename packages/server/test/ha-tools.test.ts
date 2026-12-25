import { mkdtempSync } from "node:fs";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActorView, Json } from "@jeffi/shared/protocol";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OriginPolicy } from "../src/auth/origins.ts";
import { OWN_TOOL_CLASSES, compileOwnerPolicy } from "../src/config/policy.ts";
import { createGuard, defaultPolicyDoc } from "../src/guard/index.ts";
import type { ActorGuardPolicy, HaEntityGuardInfo } from "../src/guard/types.ts";
import { grantCovers, grantScopeFor, type RunRef, type StandingGrant } from "../src/harness/docs.ts";
import { HaClient } from "../src/ha/client.ts";
import type { HaSocket } from "../src/ha/types.ts";
import { handleHaHttp } from "../src/ha/http.ts";
import { createHaTools } from "../src/ha/tools.ts";
import { HaUndoStore, jsonDiff } from "../src/ha/undo.ts";
import { describeChange, queryTokens, sameReading, singular, summarizeSeries } from "../src/ha/view.ts";
import { HA_SECTION, HA_TOKEN_SECRET } from "../src/ha/settings.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { removeDir, tempDir } from "./helpers.ts";

const TOKEN = "tok";
const state = (entity_id: string, s: string, attributes: Record<string, unknown> = {}) => ({ entity_id, state: s, attributes });

/** What the mock sends to the client (the server end of an in-memory socket). */
type Peer = { send(data: string): void };

/** The client's end of an in-memory socket to the mock: messages cross in microtasks, in order, with no network. */
class MemorySocket extends EventEmitter implements HaSocket {
	readyState = 1;
	readonly peer: Peer = { send: (data) => queueMicrotask(() => this.readyState === 1 && this.emit("message", data)) };
	readonly #toServer: (data: string) => void;

	constructor(toServer: (data: string) => void) {
		super();
		this.#toServer = toServer;
	}

	send(data: string, callback?: (error?: Error) => void): void {
		if (this.readyState !== 1) return callback?.(new Error("not open"));
		queueMicrotask(() => this.readyState === 1 && this.#toServer(data));
		callback?.();
	}

	close(): void {
		if (this.readyState === 3) return;
		this.readyState = 3;
		queueMicrotask(() => this.emit("close"));
	}

	terminate(): void {
		this.close();
	}
}

/** An in-memory HA Core: the WebSocket protocol plus the REST routes the tools use; registry, devices and dashboards keep state. */
class MockHa {
	/** The REST routes, as the client's `fetch`. */
	readonly fetch: typeof fetch = async (input, init) => {
		const headers = new Headers(init?.headers);
		const reply = (status: number, body: unknown, type = "application/json") => new Response(typeof body === "string" ? body : Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body), { status, headers: { "content-type": type } });
		if (headers.get("authorization") !== `Bearer ${TOKEN}`) return new Response(null, { status: 401 });
		const method = init?.method ?? "GET";
		const path = new URL(String(input)).pathname.replace(/^\/api/, "") + new URL(String(input)).search;
		if (path.startsWith("/camera_proxy/")) return reply(200, this.jpeg, this.cameraType);
		if (path.startsWith("/history/period/")) return reply(200, this.history);
		if (path.startsWith("/logbook/")) return reply(200, this.logbook);
		if (path === "/config/core/check_config") return reply(200, { result: "valid", errors: null });
		const m = /^\/config\/(automation|script|scene)\/config\/([A-Za-z0-9_-]+)$/.exec(path);
		if (m === null) return reply(404, {});
		const key = `${m[1]}/${m[2]}`;
		if (method === "GET") return this.configs.has(key) ? reply(200, this.configs.get(key)) : reply(404, {});
		this.onWrite?.(key);
		if (this.failWrites) return reply(500, { message: "disk full" });
		if (method === "DELETE") return this.configs.delete(key) ? reply(200, { result: "ok" }) : reply(404, {});
		// Like Core, a stored automation or scene carries its config key as `id`.
		const config = JSON.parse(String(init?.body)) as Record<string, unknown>;
		this.configs.set(key, m[1] === "script" ? config : { id: m[2], ...config });
		return reply(200, { result: "ok" });
	};
	sockets: MemorySocket[] = [];
	commands: Record<string, unknown>[] = [];
	jpeg = Buffer.from([0xff, 0xd8, 0xff]);
	cameraType = "image/jpeg";
	history: unknown = [[{ entity_id: "sensor.temp", state: "20", last_changed: "2026-01-01T10:00:00Z" }, { entity_id: "sensor.temp", state: "24", last_changed: "2026-01-01T11:00:00Z" }]];
	logbook: unknown = [{ when: "2026-01-01T10:00:00Z", message: "turned on", context_name: "hallway motion" }];
	failWrites = false;
	/** Refuse an area on an entity that has a device, as Core does when the entity takes the device's area. */
	refuseEntityArea = false;
	/** Entities whose service calls change nothing visible (a device that reports late). */
	silent = new Set<string>();
	onWrite: ((key: string) => void) | undefined;
	configs = new Map<string, unknown>([["automation/hallway", { id: "hallway", alias: "Hallway", trigger: [], action: [{ service: "light.turn_on" }] }]]);
	dashboards = new Map<string, unknown>([["default", { views: [{ title: "Old" }] }]]);
	devices: Record<string, unknown>[] = [{ id: "dev-hall", area_id: "kitchen" }];
	registry: Record<string, unknown>[] = [
		{ entity_id: "light.kitchen", area_id: "kitchen", name: null, aliases: [] },
		{ entity_id: "light.bedroom", area_id: "bedroom", options: { conversation: { should_expose: true } } },
		{ entity_id: "sensor.temp", area_id: null },
		{ entity_id: "lock.front", area_id: "kitchen" },
		{ entity_id: "camera.porch", area_id: "kitchen" },
		{ entity_id: "camera.bedroom_cam", area_id: "bedroom" },
		{ entity_id: "automation.kitchen_motion", area_id: "kitchen" },
		{ entity_id: "automation.bedroom_secret", area_id: "bedroom" },
		{ entity_id: "light.living_ceiling", area_id: "living_room" },
		{ entity_id: "switch.living_fan", area_id: "living_room" },
		{ entity_id: "climate.hall", area_id: null, device_id: "dev-hall", name: null },
		{ entity_id: "light.hidden", area_id: "kitchen", options: { conversation: { should_expose: false } } },
	];
	states = [
		state("light.kitchen", "off", { friendly_name: "Kitchen light" }),
		state("light.bedroom", "on", { friendly_name: "Bedroom light" }),
		state("sensor.temp", "unavailable", { friendly_name: "Hall temp", unit_of_measurement: "°C" }),
		state("lock.front", "locked", { friendly_name: "Front door" }),
		state("camera.porch", "idle", {}),
		state("camera.bedroom_cam", "idle", {}),
		state("automation.kitchen_motion", "on", { id: "1712345678901" }),
		state("automation.bedroom_secret", "on", { id: "1799999999999" }),
		state("automation.morning_lights", "on", { id: "Morning-Lights" }),
		state("light.living_ceiling", "off", { friendly_name: "Ceiling" }),
		state("switch.living_fan", "off", { friendly_name: "Fan switch" }),
		state("climate.hall", "heat", { friendly_name: "Hall thermostat", temperature: 20 }),
		state("light.hidden", "off", { friendly_name: "Hidden lamp" }),
	];

	#fail(ws: Peer, id: unknown, code: string, message: string): void {
		ws.send(JSON.stringify({ id, type: "result", success: false, error: { code, message } }));
	}

	#updateEntity(ws: Peer, msg: Record<string, unknown>, reply: (result: unknown) => void): void {
		const { id: _id, type: _type, entity_id: entityId, ...patch } = msg;
		const entry = this.registry.find((e) => e.entity_id === entityId);
		if (entry === undefined) return this.#fail(ws, msg.id, "not_found", "Entity not found");
		if (this.refuseEntityArea && "area_id" in patch && entry.device_id) return this.#fail(ws, msg.id, "invalid_info", "This entity takes its area from its device; set the area on its device instead");
		Object.assign(entry, patch);
		reply({ entity_entry: entry });
	}

	/** A new connection: Core greets with `auth_required`, then answers each command. */
	socket(_url: string): MemorySocket {
		const socket = new MemorySocket((data) => this.#onMessage(socket.peer, JSON.parse(data) as Record<string, unknown>));
		this.sockets.push(socket);
		socket.peer.send(JSON.stringify({ type: "auth_required" }));
		return socket;
	}

	#onMessage(ws: Peer, msg: Record<string, unknown>): void {
		if (msg.type === "auth") return void ws.send(JSON.stringify({ type: "auth_ok", ha_version: "2026.1.0" }));
		this.commands.push(msg);
		const reply = (result: unknown) => ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result }));
		switch (msg.type) {
			case "get_states": return reply(this.states);
			case "config/area_registry/list": return reply([{ area_id: "kitchen", name: "Kitchen" }, { area_id: "bedroom", name: "Bedroom" }, { area_id: "living_room", name: "Living room" }]);
			case "config/device_registry/list": return reply(this.devices);
			case "config/device_registry/update": {
				const device = this.devices.find((d) => d.id === msg.device_id);
				if (device !== undefined) device.area_id = msg.area_id;
				return reply(device ?? null);
			}
			case "config/entity_registry/list": return reply(this.registry);
			case "config/entity_registry/get": {
				const entry = this.registry.find((e) => e.entity_id === msg.entity_id);
				return entry === undefined ? this.#fail(ws, msg.id, "not_found", "Entity not found") : reply(entry);
			}
			case "config/entity_registry/update": return this.#updateEntity(ws, msg, reply);
			case "get_services": return reply({});
			case "call_service": {
				const target = (msg.target as { entity_id?: string[] } | undefined)?.entity_id ?? [];
				for (const id of target) {
					const s = this.states.find((x) => x.entity_id === id);
					if (s === undefined || this.silent.has(id)) continue;
					s.state = msg.service === "turn_on" ? "on" : "off";
					const brightness = (msg.service_data as { brightness?: number } | undefined)?.brightness;
					s.attributes = { ...s.attributes, ...(s.state === "on" ? { brightness: brightness ?? 255 } : { brightness: null }) };
					ws.send(JSON.stringify({ type: "event", id: 1, event: { event_type: "state_changed", data: { entity_id: id, new_state: structuredClone(s) } } }));
				}
				return reply({});
			}
			case "trace/list": return reply([{ item_id: "hallway", run_id: "r1", timestamp: { start: "2026-01-01T10:00:00Z" }, state: "stopped", script_execution: "finished", trigger: "state of binary_sensor.motion" }, { item_id: "1712345678901", run_id: "rk", timestamp: { start: "2026-01-01T11:00:00Z" }, state: "stopped" }, { item_id: "1799999999999", run_id: "rb", timestamp: { start: "2026-01-01T12:00:00Z" }, state: "stopped" }]);
			case "trace/get": return reply({ state: "stopped", script_execution: "finished", trigger: "motion", trace: { "trigger/0": [{ path: "trigger/0" }], "condition/0": [{ result: { result: false } }], "action/0": [{ error: "service not found" }] } });
			case "recorder/statistics_during_period": return reply({ "sensor.temp": [{ start: 1, min: 18, max: 25, mean: 21 }] });
			case "lovelace/config": {
				const board = this.dashboards.get(String(msg.url_path ?? "default"));
				return board === undefined ? this.#fail(ws, msg.id, "config_not_found", "No config found.") : reply(board);
			}
			case "lovelace/config/save": {
				this.dashboards.set(String(msg.url_path ?? "default"), msg.config);
				return reply(null);
			}
			case "lovelace/config/delete": {
				this.dashboards.delete(String(msg.url_path ?? "default"));
				return reply(null);
			}
			default: return reply(null);
		}
	}
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const actorOf = (userId: number, over: Partial<ActorView> = {}): ActorView => ({ userId, username: `u${userId}`, displayName: `u${userId}`, hasPassword: false, role: "member", allowedAreas: [], allowedDomains: [], canLocks: false, canAutomations: false, ...over });
const ACTORS = new Map<number, ActorView>([
	[1, actorOf(1, { role: "admin" })],
	[2, actorOf(2, { allowedAreas: ["kitchen"] })],
	[3, actorOf(3, { role: "restricted", allowedAreas: [] })],
	[4, actorOf(4, { allowedAreas: ["kitchen"], canAutomations: true })],
	[6, actorOf(6, { canAutomations: true })],
	[5, actorOf(5, { role: "restricted", allowedAreas: ["kitchen"], canAutomations: true })],
	[7, actorOf(7, { allowedDomains: ["switch"] })],
]);

async function setup(prepare?: (mock: MockHa) => void) {
	const mock = new MockHa();
	prepare?.(mock);
	const dir = await tempDir("jeffi-ha-tools-");
	const settings = SettingsStore.open(dir);
	settings.secrets.set(HA_TOKEN_SECRET, TOKEN);
	settings.save(HA_SECTION, { mode: "external", url: "http://ha.test:8123" });
	const ha = new HaClient({ settings, transport: { socket: (url) => mock.socket(url), fetch: mock.fetch } });
	const undo = new HaUndoStore(dir);
	cleanups.push(() => undo.close(), () => ha.stop(), () => settings.close(), () => mock.sockets.forEach((ws) => ws.terminate()), () => removeDir(dir));
	await ha.reconfigure();
	const tools = new Map((createHaTools({ ha: () => ha, undo: () => undo, actor: (id) => ACTORS.get(id), settleMs: 5 }) as unknown as (ToolRegistration & { name: string })[]).map((t) => [t.name, t]));
	/** Run one tool as `userId` (the run memo carries the user, as the gate writes it; `run` adds voice / satellite). */
	const call = async (name: string, args: Record<string, unknown>, userId: number | null = 1, run: Partial<RunRef> = {}) => {
		const api = { conversationId: 7, memo: async () => ({ entry: 1, ...(userId === null ? {} : { userId }), ...run }) };
		const out = await (tools.get(name) as unknown as { execute: (a: unknown, b: unknown, c: unknown) => Promise<{ output: { type: string; text?: string; data?: string }[]; details?: { info?: { ha?: Record<string, unknown> }; diff?: string }; isError?: boolean }> }).execute(args, api, {});
		return { ...out, text: out.output.map((o) => o.text ?? "").join("\n") };
	};
	return { mock, ha, undo, call };
}

describe("ha tools", () => {
	it("ha_entities searches, diagnoses unavailable and scopes members to their areas", async () => {
		const { call } = await setup();
		const all = await call("ha_entities", { query: "light" });
		expect(all.text).toContain("light.kitchen | Kitchen light | off | Kitchen [kitchen]");
		expect(all.text).toContain("light.bedroom");
		expect(all.details?.info?.ha).toMatchObject({ kind: "entities" });
		const pills = (all.details?.info?.ha?.pills as { entityId: string }[]).map((p) => p.entityId);
		// Whole-word matches; actionable domains before an automation that also says "lights".
		expect(pills).toEqual(["light.bedroom", "light.hidden", "light.kitchen", "light.living_ceiling", "automation.morning_lights"]);
		const broken = await call("ha_entities", { filter: "unavailable" });
		expect(broken.text).toContain("sensor.temp");
		expect(broken.text).not.toContain("light.kitchen");
		expect((await call("ha_entities", { filter: "exposed" })).text).toContain("light.bedroom");
		const member = await call("ha_entities", { domain: "light" }, 2);
		expect(member.text).toContain("light.kitchen");
		expect(member.text).not.toContain("light.bedroom");
		expect((await call("ha_entities", {}, 3)).isError).toBe(true);
		const exact = await call("ha_entities", { entity_id: ["light.kitchen", "LIGHT.bedroom "] });
		expect(exact.text).toContain("2 entities match.");
		expect(exact.text).not.toContain("light.hidden");
		const one = await call("ha_entities", { entity_id: "light.kitchen" });
		expect(one.text).toContain("1 entities match.");
		expect(one.text).not.toContain("light.bedroom");
	});

	it("ha_history reads states, logbook and statistics", async () => {
		const { call } = await setup();
		expect((await call("ha_history", { entity_id: "sensor.temp" })).text).toContain("min 20, max 24, mean 22.00");
		expect((await call("ha_history", { entity_id: ["sensor.temp"], mode: "logbook" })).text).toContain("turned on (triggered by hallway motion)");
		expect((await call("ha_history", { entity_id: "sensor.temp", mode: "statistics", period: "hour" })).text).toContain("min 18, max 25, mean 21.00");
		expect((await call("ha_history", { entity_id: "light.bedroom" }, 2)).isError).toBe(true);
	});

	it("ha_trace lists runs and formats one run's steps", async () => {
		const { call, mock } = await setup();
		expect((await call("ha_trace", { item_id: "automation.hallway" })).text).toContain("run r1");
		expect(mock.commands.find((c) => c.type === "trace/list")).toMatchObject({ domain: "automation", item_id: "hallway" });
		const t = (await call("ha_trace", { item_id: "hallway", latest: true })).text;
		expect(t).toContain("condition/0 FAILED");
		expect(t).toContain("action/0 executed ERROR: service not found");
	});

	it("ha_control calls the service, returns the new states and refuses other areas", async () => {
		const { call, mock } = await setup();
		const res = await call("ha_control", { service: "light.turn_on", entity_id: "light.kitchen", data: { brightness_pct: 40 } }, 2);
		expect(mock.commands.find((c) => c.type === "call_service")).toMatchObject({ domain: "light", service: "turn_on", service_data: { brightness_pct: 40 }, target: { entity_id: ["light.kitchen"] } });
		expect(res.details?.info?.ha).toMatchObject({ kind: "control", pills: [{ entityId: "light.kitchen", state: "on" }] });
		expect((await call("ha_control", { domain: "light", service: "turn_on", entity_id: "light.bedroom" }, 2)).isError).toBe(true);
		expect((await call("ha_control", { domain: "light", service: "turn_on", entity_id: "light.kitchen", data: { device_id: "x" } })).isError).toBe(true);
	});

	it("the guard asks per call for locks and garage covers, even for an admin, and a grant for ha writes never covers them", () => {
		const policy = compileOwnerPolicy(defaultPolicyDoc());
		const guard = createGuard({ source: () => policy, auditDir: join(mkdtempSync(join(tmpdir(), "ha-guard-")), "audit") });
		const entities = new Map<string, HaEntityGuardInfo>([["cover.garage", { deviceClass: "garage" }], ["cover.blind", { deviceClass: "blind" }]]);
		guard.setActorPolicy?.((id): ActorGuardPolicy | undefined => ACTORS.get(id));
		guard.setHaEntityLookup?.((id) => entities.get(id));
		const run = (tool: string, args: Json) => guard.evaluate({ tool, arguments: args, origin: "interactive", conversationId: "c", callId: "k", userId: 1 });
		expect(run("ha_control", { service: "lock.unlock", entity_id: "lock.front" })).toMatchObject({ action: "ask", class: "destructive" });
		expect(run("ha_control", { service: "open_cover", domain: "cover", entity_id: "cover.garage" })).toMatchObject({ action: "ask", class: "destructive" });
		expect(run("ha_control", { service: "alarm_control_panel.alarm_disarm", entity_id: "alarm_control_panel.home" }).class).toBe("destructive");
		expect(run("ha_control", { service: "cover.open_cover", entity_id: "cover.blind" }).class).toBe("write");
		expect(run("ha_config", { action: "automation_delete", target_id: "x" }).class).toBe("destructive");
		expect(run("ha_config", { action: "config_check" })).toMatchObject({ action: "allow", class: "read" });
		expect(run("ha_config", { action: "get", target_id: "automation.x" }).class).toBe("read");
		expect(run("ha_config", { action: "automation_set", target_id: "x", config: {} }).class).toBe("write");
		expect(run("ha_control", { service: "cover.open_cover", entity_id: "cover.blind", area_id: "garage" }).class).toBe("destructive");
		expect(run("ha_control", { domain: "homeassistant", service: "toggle", area_id: "garage" }).class).toBe("destructive");
		expect(run("ha_control", { domain: "homeassistant", service: "turn_on", entity_id: "lock.front" }).class).toBe("destructive");
		expect(OWN_TOOL_CLASSES.ha_control).toBe("write");
		expect(grantScopeFor("ha_control", undefined, undefined)).toBe("ha");
		const grant: StandingGrant = { id: "g", conversationId: 1, tool: "ha_control", host: "ha", class: "write", at: 0, expiresAt: 9e9, callId: "c", grantedBy: 1 };
		const call = (tool: string, cls: "read" | "write" | "destructive") => ({ conversationId: 1, tool, host: "ha", class: cls, run: { entry: 1, userId: 1 } });
		expect(grantCovers(grant, call("ha_config", "write"), 1, 9e9)).toBe(false);
		expect(grantCovers(grant, call("ha_entities", "read"), 1, 9e9)).toBe(true);
		expect(grantCovers(grant, call("ha_thirdparty", "write"), 1, 9e9)).toBe(false);
		expect(grantScopeFor("ha_config", undefined, undefined)).toBeUndefined();
		expect(grantCovers(grant, call("ha_control", "destructive"), 1, 9e9)).toBe(false);
	});

	it("ha_config keeps a room-scoped member to their areas and away from dashboards", async () => {
		const { call, mock } = await setup();
		const refused = async (args: Record<string, unknown>) => (await call("ha_config", args, 4)).isError === true;
		expect(await refused({ action: "entity_update", target_id: "light.bedroom", entity_patch: { name: "x" } })).toBe(true);
		expect(await refused({ action: "entity_update", target_id: "light.bedroom", entity_patch: { area_id: "kitchen" } })).toBe(true);
		expect(await refused({ action: "entity_update", target_id: "light.kitchen", entity_patch: { area_id: "bedroom" } })).toBe(true);
		expect(await refused({ action: "entity_update", target_id: "light.kitchen", entity_patch: { area_id: null } })).toBe(true);
		expect(await refused({ action: "entity_update", target_id: "light.bedroom", entity_patch: { area_id: "kitchen" } })).toBe(true);
		expect(await refused({ action: "dashboard_set", target_id: "default", config: { views: [] } })).toBe(true);
		expect(await refused({ action: "automation_set", target_id: "hallway", config: { alias: "x", trigger: [], action: [{ device_id: "abc", domain: "lock", type: "unlock" }] } })).toBe(true);
		expect(await refused({ action: "scene_delete", target_id: "movie" })).toBe(true);
		expect(await refused({ action: "config_check" })).toBe(true);
		expect(await refused({ action: "get", target_id: "default", kind: "dashboard" })).toBe(true);
		expect(await refused({ action: "get", target_id: "light.bedroom", kind: "entity" })).toBe(true);
		expect(mock.commands.some((c) => c.type === "lovelace/config/save" || c.type === "config/entity_registry/update")).toBe(false);
		expect((await call("ha_config", { action: "entity_update", target_id: "light.kitchen", entity_patch: { name: "Mine" } }, 4)).isError).toBeUndefined();
	});

	it("ha_config resolves a renamed automation's real entity before the area check", async () => {
		const { call, mock } = await setup();
		mock.configs.set("automation/1712345678901", { alias: "Kitchen motion" });
		mock.configs.set("automation/1799999999999", { alias: "Bedroom secret" });
		const kitchen = await call("ha_config", { action: "get", target_id: "automation.kitchen_motion" }, 4);
		expect(kitchen.isError).toBeUndefined();
		expect(kitchen.text).toContain("Kitchen motion");
		expect((await call("ha_config", { action: "get", target_id: "1712345678901", kind: "automation" }, 4)).isError).toBeUndefined();
		const secret = await call("ha_config", { action: "get", target_id: "1799999999999", kind: "automation" }, 4);
		expect(secret.isError).toBe(true);
		expect(secret.text).not.toContain("Bedroom secret");
		expect((await call("ha_config", { action: "get", target_id: "automation.bedroom_secret" }, 4)).isError).toBe(true);
	});

	it("ha_trace hides out-of-area traces and refuses an out-of-area automation for a room-scoped member", async () => {
		const { call } = await setup();
		const listed = await call("ha_trace", {}, 4);
		expect(listed.text).toContain("run rk");
		expect(listed.text).not.toContain("run rb");
		expect(listed.text).not.toContain("run r1");
		expect((await call("ha_trace", { item_id: "automation.bedroom_secret" }, 4)).isError).toBe(true);
		expect((await call("ha_trace", { item_id: "1799999999999", run_id: "rb" }, 4)).isError).toBe(true);
		expect((await call("ha_trace", { item_id: "automation.kitchen_motion" }, 4)).isError).toBeUndefined();
		expect((await call("ha_trace", {})).text).toContain("run rb");
	});

	it("the guard asks per call for a member's ha_config write, never on a standing grant", () => {
		const policy = compileOwnerPolicy(defaultPolicyDoc());
		const guard = createGuard({ source: () => policy, auditDir: join(mkdtempSync(join(tmpdir(), "ha-guard-")), "audit") });
		guard.setActorPolicy?.((id): ActorGuardPolicy | undefined => ACTORS.get(id));
		const run = (args: Json) => guard.evaluate({ tool: "ha_config", arguments: args, origin: "interactive", conversationId: "c", callId: "k", userId: 4 });
		expect(run({ action: "automation_set", target_id: "x", config: {} })).toMatchObject({ action: "deny", rule: "actor.config-scoped" });
		expect(run({ action: "entity_update", target_id: "light.kitchen", entity_patch: { name: "x" } })).toMatchObject({ action: "ask", class: "destructive" });
		expect(run({ action: "get", target_id: "automation.x" })).toMatchObject({ action: "allow", class: "read" });
	});

	it("dashboard_set works on a brand-new dashboard (HA answers config_not_found)", async () => {
		const { call, mock } = await setup();
		const res = await call("ha_config", { action: "dashboard_set", target_id: "fresh", config: { views: [] } });
		expect(res.isError).toBeUndefined();
		expect(mock.commands.find((c) => c.type === "lovelace/config/save")).toMatchObject({ url_path: "fresh" });
	});

	it("ha_camera_snapshot returns the image, and GET /api/ha/camera enforces areas", async () => {
		const { call, ha, undo, mock } = await setup();
		const shot = await call("ha_camera_snapshot", { entity_id: "camera.porch" }, 2);
		expect(shot.output.find((o) => o.type === "image")?.data).toBe(Buffer.from([0xff, 0xd8, 0xff]).toString("base64"));
		expect(shot.details?.info?.ha).toMatchObject({ kind: "camera", cameraEntityId: "camera.porch", cameraUrl: expect.stringMatching(/^\/api\/ha\/camera\/camera\.porch\?snap=[0-9a-f]{16}$/) });
		expect((await call("ha_camera_snapshot", { entity_id: "camera.bedroom_cam" }, 2)).isError).toBe(true);
		let userId = 2;
		const { request } = serveHa(ha, undo, () => ACTORS.get(userId)!);
		const ok = await request(`/api/ha/camera/camera.porch`);
		expect(ok.status).toBe(200);
		expect(ok.headers.get("content-type")).toBe("image/jpeg");
		expect(ok.headers.get("cache-control")).toBe("private, no-store");
		mock.cameraType = "image/png";
		expect((await request(`/api/ha/camera/camera.porch`)).headers.get("content-type")).toBe("image/png");
		mock.cameraType = "text/html";
		expect((await request(`/api/ha/camera/camera.porch`)).headers.get("content-type")).toBe("image/jpeg");
		expect((await request(`/api/ha/camera/camera.bedroom_cam`)).status).toBe(403);
		expect((await request(`/api/ha/camera/..%2Fx`)).status).toBe(404);
		userId = 1;
		expect((await request(`/api/ha/camera/camera.bedroom_cam`)).status).toBe(200);
	});

	it("ha_config records a snapshot and diff, and POST /api/ha/undo restores it exactly once", async () => {
		const { call, ha, undo, mock } = await setup();
		const original = structuredClone(mock.configs.get("automation/hallway"));
		const set = await call("ha_config", { action: "automation_set", target_id: "hallway", config: { alias: "Hallway", trigger: [], action: [] } }, 6);
		expect(set.details?.diff).toContain('-      "service": "light.turn_on"');
		const undoId = String(set.details?.info?.ha?.undoId);
		expect(undoId).toMatch(/^ha-undo-[0-9a-f]{12}$/);
		expect(mock.configs.get("automation/hallway")).toEqual({ id: "hallway", alias: "Hallway", trigger: [], action: [] });
		expect(mock.commands.some((c) => c.type === "call_service" && c.domain === "automation" && c.service === "reload")).toBe(true);
		const created = await call("ha_config", { action: "scene_set", target_id: "movie", config: { name: "Movie" } });
		const patch = await call("ha_config", { action: "entity_update", target_id: "light.kitchen", entity_patch: { name: "Cosy" } });
		const dash = await call("ha_config", { action: "dashboard_set", target_id: "default", config: { views: [{ title: "New" }] } });
		expect(mock.commands.find((c) => c.type === "lovelace/config/save")).toMatchObject({ url_path: null, config: { views: [{ title: "New" }] } });
		expect((await call("ha_config", { action: "get", target_id: "automation.hallway" })).text).toContain('"alias": "Hallway"');
		expect((await call("ha_config", { action: "config_check" })).text).toContain("valid");

		let userId = 2;
		const { request } = serveHa(ha, undo, () => ACTORS.get(userId)!);
		const post = (id: string, headers: Record<string, string> = {}) => request(`/api/ha/undo/${id}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
		expect((await post(undoId)).status).toBe(403); // member 2 may not undo user 6's change
		expect((await post(undoId, { origin: "https://evil.example" })).status).toBe(403);
		userId = 6;
		expect((await request(`/api/ha/undo/${undoId}`, { method: "POST", headers: { "content-type": "text/plain" }, body: "x" })).status).toBe(415);
		const done = await post(undoId);
		expect(done.status).toBe(200);
		expect(await done.json()).toMatchObject({ ok: true, id: undoId, summary: "Changed automation hallway" });
		expect(mock.configs.get("automation/hallway")).toEqual(original);
		const again = await post(undoId);
		expect(again.status).toBe(409);
		expect(await again.json()).toMatchObject({ undone: true });
		userId = 1;
		expect((await post(String(created.details?.info?.ha?.undoId))).status).toBe(200);
		expect(mock.configs.has("scene/movie")).toBe(false);
		expect((await post(String(patch.details?.info?.ha?.undoId))).status).toBe(200);
		// Only the patched key goes back, with its raw registry value: no area, aliases or disabled/hidden flags.
		const restored = mock.commands.filter((c) => c.type === "config/entity_registry/update").at(-1)!;
		expect(restored).toMatchObject({ entity_id: "light.kitchen", name: null });
		expect(Object.keys(restored).sort()).toEqual(["entity_id", "id", "name", "type"]);
		expect((await post(String(dash.details?.info?.ha?.undoId))).status).toBe(200);
		expect(mock.commands.filter((c) => c.type === "lovelace/config/save").at(-1)).toMatchObject({ url_path: null, config: { views: [{ title: "Old" }] } });
	});
});

/**
 * The two Home Assistant HTTP routes, called in memory as whoever `who()` names: a request object and a response that
 * records what the handler wrote, so no socket is opened.
 */
function serveHa(ha: HaClient, undo: HaUndoStore, who: () => ActorView) {
	const origins = new OriginPolicy(undefined, undefined, () => undefined);
	const request = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> => {
		const headers = Object.fromEntries(Object.entries({ host: "x", ...init.headers }).map(([k, v]) => [k.toLowerCase(), v]));
		const req = Object.assign(Readable.from(init.body === undefined ? [] : [init.body]), { method: init.method ?? "GET", headers, url: path, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage;
		let status = 200;
		let sent: Record<string, string | number> = {};
		const body: Buffer[] = [];
		let finish!: () => void;
		const finished = new Promise<void>((resolve) => (finish = resolve));
		const res = {
			writeHead(code: number, head: Record<string, string | number> = {}) {
				status = code;
				sent = head;
				return res;
			},
			end(data?: string | Buffer) {
				if (data !== undefined) body.push(Buffer.from(data));
				finish();
			},
		} as unknown as ServerResponse;
		const handled = await handleHaHttp({ runtime: { ha, haUndo: undo } as never, origins, ingress: undefined }, req, res, new URL(path, "http://x"), who());
		if (!handled) res.writeHead(404).end();
		await finished;
		return new Response(Buffer.concat(body), { status, headers: Object.fromEntries(Object.entries(sent).map(([k, v]) => [k, String(v)])) });
	};
	const undoPost = (id: string) => request(`/api/ha/undo/${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
	return { request, undoPost };
}

const fenceStart = (text: string) => text.indexOf("<untrusted");

describe("ha_history and the view helpers stay linear (P0-1)", () => {
	it("summarizes 200k numeric rows in one pass without spreading them into Math.min/max", () => {
		const points = Array.from({ length: 200_000 }, (_, i) => ({ state: i % 1000 === 0 ? "unavailable" : String(i % 50), last_changed: `2026-01-01T00:00:${i}` }));
		const started = performance.now();
		const s = summarizeSeries(points, 30);
		expect(performance.now() - started).toBeLessThan(150);
		expect(s).toMatchObject({ count: 200_000, numeric: true, min: 0, max: 49, sampled: true });
		expect(s.mean).toBeCloseTo(24.5, 0);
		expect(s.timeline.length).toBeLessThanOrEqual(31);
		expect(s.timeline.at(-1)).toBe(points.at(-1));
	});

	it("keeps only the latest changes of a text series and counts every transition", () => {
		const points = Array.from({ length: 100_000 }, (_, i) => ({ state: i % 2 === 0 ? "on" : "off" }));
		const s = summarizeSeries(points, 30);
		expect(s).toMatchObject({ count: 100_000, numeric: false, transitions: 99_999, sampled: true });
		expect(s.min).toBeUndefined();
		expect(s.timeline).toHaveLength(30);
		expect(s.timeline.at(-1)).toBe(points.at(-1));
		expect(summarizeSeries([{ state: "on" }, { state: "on" }, { state: "off" }])).toMatchObject({ transitions: 1, sampled: false, timeline: [{ state: "on" }, { state: "off" }] });
		expect(summarizeSeries([{ state: "12" }, { state: "x" }]).numeric).toBe(false);
		expect(summarizeSeries([])).toMatchObject({ count: 0, numeric: false, transitions: 0, timeline: [] });
	});

	it("ha_history answers a 20k-row sensor with stats and a sampled, fenced timeline", async () => {
		const { call, mock } = await setup();
		mock.history = [Array.from({ length: 20_000 }, (_, i) => ({ entity_id: "sensor.temp", state: String(10 + (i % 11)), last_changed: "2026-01-01T10:00:00Z" }))];
		const res = await call("ha_history", { entity_id: "sensor.temp", hours: 168 });
		expect(res.text).toContain("sensor.temp: 20000 states");
		expect(res.text).toContain("min 10, max 20, mean 15.00");
		expect(res.text.indexOf("min 10")).toBeLessThan(fenceStart(res.text));
		expect(res.text).toContain("evenly sampled points");
		expect(res.text.split("\n").length).toBeLessThan(45);
	});
});

describe("ha_config undo is recorded before the write, exact and stale-safe (P0-2, P0-3)", () => {
	it("bounds jsonDiff on huge documents and keeps small diffs exact", () => {
		const big = (tag: string) => ({ views: Array.from({ length: 4000 }, (_, i) => ({ title: `${tag}${i}` })) });
		const started = performance.now();
		const diff = jsonDiff(big("a"), big("b"));
		expect(performance.now() - started).toBeLessThan(300);
		expect(diff).toContain("large change");
		expect(diff.split("\n").length).toBeLessThanOrEqual(122);
		const small = jsonDiff({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 }, { a: 1, b: 2, c: 30, d: 4, e: 5, f: 6 });
		expect(small).toContain('-  "c": 3,');
		expect(small).toContain('+  "c": 30,');
		expect(small).not.toContain("large change");
		expect(jsonDiff(null, { a: 1 })).toContain('+  "a": 1');
	});

	it("reserves a pending, not-undoable row before Home Assistant writes, and deletes it when the write fails", async () => {
		const { call, mock, undo, ha } = await setup();
		const reserve = undo.reserve.bind(undo);
		let reserved = "";
		undo.reserve = (input) => (reserved = reserve(input));
		let seenDuringWrite: ReturnType<HaUndoStore["get"]> = undefined;
		mock.onWrite = () => void (seenDuringWrite = undo.get(reserved));
		const ok = await call("ha_config", { action: "automation_set", target_id: "hallway", config: { alias: "New", trigger: [], action: [] } });
		expect(seenDuringWrite).toMatchObject({ pending: true, before: { alias: "Hallway" }, after: { alias: "New" } });
		expect(undo.get(reserved)).toMatchObject({ pending: false, undoneAt: null });
		expect(ok.details?.info?.ha?.undoId).toBe(reserved);
		mock.failWrites = true;
		const failed = await call("ha_config", { action: "automation_set", target_id: "hallway", config: { alias: "Broken" } });
		expect(failed.isError).toBe(true);
		expect(undo.get(reserved)).toBeUndefined();
		const pendingId = undo.reserve({ kind: "script", targetId: "x", summary: "s", before: null, after: {}, actorUserId: 1, conversationId: "7" });
		await expect(undo.undo(pendingId, ha, { userId: 1, role: "admin", canAutomations: true })).rejects.toMatchObject({ status: 409, undone: false });
	});

	it("prunes the oldest undo rows beyond the cap", async () => {
		const dir = await tempDir("jeffi-ha-undo-");
		let clock = 0;
		const store = new HaUndoStore(dir, () => ++clock, 3);
		cleanups.push(() => store.close(), () => removeDir(dir));
		const ids = Array.from({ length: 5 }, (_, i) => store.reserve({ kind: "script", targetId: `s${i}`, summary: "s", before: null, after: {}, actorUserId: 1, conversationId: "7" }));
		expect(ids.map((id) => store.get(id) !== undefined)).toEqual([false, false, true, true, true]);
	});

	it("records only the patched keys with raw registry values, never a device-inherited area", async () => {
		const { call, undo, mock, ha } = await setup();
		expect(ha.resolveEntityArea("climate.hall")).toBe("kitchen"); // inherited from dev-hall
		const res = await call("ha_config", { action: "entity_update", target_id: "climate.hall", entity_patch: { area_id: "bedroom" } });
		const id = String(res.details?.info?.ha?.undoId);
		expect(undo.get(id)).toMatchObject({ before: { area_id: null }, after: { area_id: "bedroom" } });
		const { undoPost } = serveHa(ha, undo, () => ACTORS.get(1)!);
		expect((await undoPost(id)).status).toBe(200);
		expect(mock.commands.filter((c) => c.type === "config/entity_registry/update").at(-1)).toMatchObject({ entity_id: "climate.hall", area_id: null });
		expect(mock.registry.find((e) => e.entity_id === "climate.hall")?.area_id).toBeNull();
	});

	it("undoes an area that Home Assistant put on the device by moving the device back", async () => {
		const { call, undo, mock, ha } = await setup();
		mock.refuseEntityArea = true;
		const res = await call("ha_config", { action: "entity_update", target_id: "climate.hall", entity_patch: { area_id: "bedroom", name: "Hall" } });
		expect(res.isError).toBeUndefined();
		expect(res.text).toContain("took the area from the device");
		expect(mock.devices[0]).toMatchObject({ id: "dev-hall", area_id: "bedroom" });
		const id = String(res.details?.info?.ha?.undoId);
		expect(undo.get(id)).toMatchObject({ before: { name: null, device: { device_id: "dev-hall", area_id: "kitchen" } }, after: { name: "Hall", device: { device_id: "dev-hall", area_id: "bedroom" } } });
		const { undoPost } = serveHa(ha, undo, () => ACTORS.get(1)!);
		expect((await undoPost(id)).status).toBe(200);
		expect(mock.devices[0]).toMatchObject({ id: "dev-hall", area_id: "kitchen" });
		const entityRestore = mock.commands.filter((c) => c.type === "config/entity_registry/update").at(-1)!;
		expect(entityRestore).toMatchObject({ entity_id: "climate.hall", name: null });
		expect(entityRestore).not.toHaveProperty("area_id");
	});

	it("refuses (409) to undo over a later edit made in Home Assistant, without marking the change undone", async () => {
		const { call, undo, mock, ha } = await setup();
		const set = await call("ha_config", { action: "automation_set", target_id: "hallway", config: { alias: "Mine", trigger: [], action: [] } });
		const setId = String(set.details?.info?.ha?.undoId);
		const named = await call("ha_config", { action: "entity_update", target_id: "light.kitchen", entity_patch: { name: "Cosy" } });
		const nameId = String(named.details?.info?.ha?.undoId);
		const { undoPost } = serveHa(ha, undo, () => ACTORS.get(1)!);
		mock.configs.set("automation/hallway", { id: "hallway", alias: "Someone else's edit", trigger: [], action: [] });
		const stale = await undoPost(setId);
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ undone: false, error: expect.stringContaining("changed again") });
		expect(undo.get(setId)?.undoneAt).toBeNull();
		mock.registry.find((e) => e.entity_id === "light.kitchen")!.name = "Renamed by hand";
		expect((await undoPost(nameId)).status).toBe(409);
		mock.configs.set("automation/hallway", { id: "hallway", alias: "Mine", trigger: [], action: [] });
		expect((await undoPost(setId)).status).toBe(200);
		expect(mock.configs.get("automation/hallway")).toMatchObject({ alias: "Hallway" });
	});
});

describe("ha tools: signal for the model (P1-10, P1-11, P1-13, P1-17, P1-18)", () => {
	it("keeps refusals, counts and hints outside the untrusted fence and fences Home Assistant's own text", async () => {
		const { call, mock } = await setup();
		const refused = await call("ha_control", { service: "light.turn_on" });
		expect(refused.text).toBe("Failed: name an entity_id or an area_id");
		const listed = await call("ha_entities", { query: "kitchen light" });
		expect(listed.text.indexOf("entities match")).toBeLessThan(fenceStart(listed.text));
		expect(listed.text.indexOf("Kitchen light")).toBeGreaterThan(fenceStart(listed.text));
		mock.registry = mock.registry.filter((e) => e.entity_id !== "sensor.temp");
		const remote = await call("ha_config", { action: "entity_update", target_id: "sensor.temp", entity_patch: { name: "x" } });
		expect(remote.text.startsWith("Failed: Home Assistant refused the request:\n<untrusted")).toBe(true);
		expect(remote.text).toContain("Entity not found");
	});

	it("ha_entities matches plural, multi-word queries and lists actionable domains first", async () => {
		const { call } = await setup();
		const living = await call("ha_entities", { query: "living room lights" });
		expect(living.text).toContain("light.living_ceiling | Ceiling | off | Living room [living_room]");
		expect(living.text).not.toContain("switch.living_fan");
		expect((await call("ha_entities", { query: "thermostats" })).text).toContain("climate.hall");
		expect((await call("ha_entities", { query: "switches" })).text).toContain("switch.living_fan");
		const partial = await call("ha_entities", { query: "kitchen banana" });
		expect(partial.text).toContain("No entity matched every word");
		const everything = (await call("ha_entities", {})).text;
		expect(everything.indexOf("light.")).toBeLessThan(everything.indexOf("automation."));
		expect(queryTokens("Living room lights")).toEqual([["living"], ["room"], ["lights", "light"]]);
		expect(["lights", "switches", "batteries", "covers", "class"].map(singular)).toEqual(["light", "switch", "battery", "cover", "class"]);
	});

	it("ha_control reports before -> after with key attributes, and says when a device has not reported yet", async () => {
		const { call, mock } = await setup();
		const on = await call("ha_control", { service: "light.turn_on", entity_id: "light.kitchen", data: { brightness: 128 } });
		expect(on.text).toContain("1 of 1 entities reported a new state.");
		expect(on.text).toContain("light.kitchen | Kitchen light | off -> on, brightness - -> 128");
		mock.silent.add("light.bedroom");
		const slow = await call("ha_control", { service: "light.turn_off", entity_id: "light.bedroom" });
		const head = slow.text.slice(0, fenceStart(slow.text));
		expect(head).toContain("0 of 1 entities reported a new state.");
		expect(head).toContain("do not re-toggle");
		expect(slow.text).toContain("command sent; state still on (device may report asynchronously — do not re-toggle)");
		const before = { state: "on", attrs: { brightness: "10" } };
		expect(sameReading(before, { state: "on", attrs: { brightness: "200" } })).toBe(false);
		expect(describeChange(before, { state: "on", attrs: { brightness: "200" } })).toBe("still on, brightness 10 -> 200");
	});

	it("a room speaker neither lists nor controls an entity hidden from Assist, and sees only its room", async () => {
		const { call } = await setup();
		expect((await call("ha_entities", { query: "lamp" })).text).toContain("light.hidden");
		expect((await call("ha_entities", { query: "lamp" }, 1, { satelliteAreaId: "kitchen" })).text).not.toContain("light.hidden");
		const refused = await call("ha_control", { service: "light.turn_on", entity_id: "light.hidden" }, 1, { satelliteAreaId: "kitchen" });
		expect(refused.text).toContain("not exposed to Assist");
		const satellite = await call("ha_entities", { domain: "light" }, null, { satelliteAreaId: "kitchen" });
		expect(satellite.text).toContain("light.kitchen");
		expect(satellite.text).not.toContain("light.bedroom");
		expect(satellite.text).not.toContain("light.hidden");
	});

	it("a room speaker gets no picture, history, trace or trigger name of what is hidden from Assist", async () => {
		const { call, mock } = await setup((m) => {
			for (const id of ["camera.porch", "automation.kitchen_motion"]) Object.assign(m.registry.find((e) => e.entity_id === id)!, { options: { conversation: { should_expose: false } } });
			m.logbook = [{ when: "2026-01-01T10:00:00Z", message: "turned on", context_entity_id: "light.hidden", context_entity_id_name: "Hidden lamp" }];
		});
		const voice = { satelliteAreaId: "kitchen" };
		for (const [tool, args, id] of [
			["ha_camera_snapshot", { entity_id: "camera.porch" }, "camera.porch"],
			["ha_history", { entity_id: ["light.kitchen", "light.hidden"] }, "light.hidden"],
			["ha_trace", { item_id: "automation.kitchen_motion" }, "automation.kitchen_motion"],
		] as const) {
			const refused = await call(tool, args, null, voice);
			expect(refused.text).toBe(`Failed: \`${id}\` is not exposed to Assist, so voice cannot use it.`);
			expect(refused.output).toHaveLength(1);
			expect((await call(tool, args, 1)).isError).toBeUndefined();
		}
		expect((await call("ha_camera_snapshot", { entity_id: "camera.bedroom_cam" }, null, voice)).text).toContain("not available to this account");
		const logbook = { entity_id: "light.kitchen", mode: "logbook" };
		expect((await call("ha_history", logbook, null, voice)).text).not.toContain("Hidden lamp");
		expect((await call("ha_history", logbook, 1)).text).toContain("triggered by Hidden lamp");
		expect(mock.commands.filter((c) => c.type === "trace/get")).toHaveLength(0);
	});

	it("ha_control looks its targets up one by one, never copying the whole home per entity or per poll", async () => {
		const { call, ha, mock } = await setup();
		const snapshot = vi.spyOn(ha, "snapshot");
		mock.silent.add("light.bedroom");
		await call("ha_control", { service: "light.turn_off", entity_id: ["light.kitchen", "light.bedroom"] }, 1, { satelliteAreaId: "kitchen" });
		expect(snapshot).not.toHaveBeenCalled();
	});

	it("subsetOf is the narrowed snapshot: only the named entities and their states, no devices or notify services", async () => {
		const { ha } = await setup();
		const subset = ha.subsetOf(["light.kitchen", "light.missing"]);
		expect(subset.entities.map((e) => e.entity_id)).toEqual(["light.kitchen"]);
		expect(subset.states.map((s) => s.entity_id)).toEqual(["light.kitchen"]);
		expect(subset.devices).toEqual([]);
		expect(subset.mobileNotifyServices).toEqual([]);
	});

	it("a room speaker naming an area only reaches the room's entities exposed to Assist; allowed domains hold when only an area is named", async () => {
		const { call, mock } = await setup();
		const sent = () => mock.commands.filter((c) => c.type === "call_service");
		const ok = await call("ha_control", { service: "light.turn_on", area_id: "kitchen" }, 1, { satelliteAreaId: "kitchen" });
		expect(ok.isError).toBeUndefined();
		expect(sent()[0]).toMatchObject({ target: { entity_id: ["light.kitchen"] } });
		expect(sent()[0]?.target).not.toHaveProperty("area_id");
		const none = await call("ha_control", { service: "switch.turn_on", area_id: "kitchen" }, 1, { satelliteAreaId: "kitchen" });
		expect(none.text).toContain("exposed to Assist");
		expect(sent()).toHaveLength(1);
		// Without voice the room goes to Core as named.
		await call("ha_control", { service: "light.turn_on", area_id: "kitchen" }, 1);
		expect(sent()[1]).toMatchObject({ target: { area_id: ["kitchen"] } });
		const domain = await call("ha_control", { service: "light.turn_on", area_id: "kitchen" }, 7);
		expect(domain.isError).toBe(true);
		expect(domain.text).toContain("domain");
		expect(sent()).toHaveLength(2);
	});

	it("keeps automation ids verbatim (upper case, hyphens) and refuses path tricks", async () => {
		const { call, mock } = await setup();
		const set = await call("ha_config", { action: "automation_set", target_id: "Morning-Lights", config: { alias: "Morning", trigger: [], action: [] } });
		expect(set.isError).toBeUndefined();
		expect(mock.configs.get("automation/Morning-Lights")).toMatchObject({ alias: "Morning" });
		expect((await call("ha_config", { action: "get", target_id: "automation.morning_lights" })).text).toContain('"alias": "Morning"');
		expect((await call("ha_config", { action: "get", target_id: "Morning-Lights", kind: "automation" })).text).toContain('"alias": "Morning"');
		expect((await call("ha_config", { action: "get", target_id: "../secrets", kind: "automation" })).isError).toBe(true);
	});

	it("a camera card serves the exact frame the model saw, only for that camera and within the person's scope", async () => {
		const { call, ha, undo, mock } = await setup();
		const shot = await call("ha_camera_snapshot", { entity_id: "camera.porch" });
		const url = String(shot.details?.info?.ha?.cameraUrl);
		const snap = new URL(url, "http://x").searchParams.get("snap")!;
		mock.jpeg = Buffer.from([0xff, 0xd8, 0x01]);
		let who = 1;
		const { request } = serveHa(ha, undo, () => ACTORS.get(who)!);
		const bytes = async (path: string) => [...new Uint8Array(await (await request(path)).arrayBuffer())];
		expect(await bytes(url)).toEqual([0xff, 0xd8, 0xff]);
		expect(await bytes("/api/ha/camera/camera.porch")).toEqual([0xff, 0xd8, 0x01]);
		expect(await bytes(`/api/ha/camera/camera.bedroom_cam?snap=${snap}`)).toEqual([0xff, 0xd8, 0x01]); // another camera never gets this frame
		expect(await bytes("/api/ha/camera/camera.porch?snap=ffffffffffffffff")).toEqual([0xff, 0xd8, 0x01]); // evicted or unknown: live
		who = 2;
		expect((await request(`/api/ha/camera/camera.bedroom_cam?snap=${snap}`)).status).toBe(403);
		expect(await bytes(url)).toEqual([0xff, 0xd8, 0xff]);
	});
});
