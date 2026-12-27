/** An in-memory Home Assistant and the Home Assistant tools run against it, for the unit tests of the tools. */
import { EventEmitter } from "node:events";
import type { ActorView } from "@jeffi/shared/protocol";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { afterEach } from "vitest";
import type { RunRef } from "../src/harness/docs.ts";
import { HaClient } from "../src/ha/client.ts";
import type { HaSocket } from "../src/ha/types.ts";
import { createHaTools } from "../src/ha/tools.ts";
import { HaUndoStore } from "../src/ha/undo.ts";
import { HA_SECTION, HA_TOKEN_SECRET } from "../src/ha/settings.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { removeDir, tempDir } from "./helpers.ts";

/** The key of `revision` and `seen` that an install would keep. */
export const TEST_KEY = "test-item-key";

export const TOKEN = "tok";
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
export class MockHa {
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
	/** What `get_services` answers. */
	services: Record<string, Record<string, unknown>> = {};
	/** How a `call_service` of `notify` ends instead of succeeding: never answered, or refused. */
	notifyFails: "silent" | "refused" | undefined;
	/** Entities whose service calls change nothing visible (a device that reports late). */
	silent = new Set<string>();
	onWrite: ((key: string) => void) | undefined;
	configs = new Map<string, unknown>([["automation/hallway", { id: "hallway", alias: "Hallway", trigger: [], action: [{ service: "light.turn_on" }] }]]);
	dashboards = new Map<string, unknown>([["default", { views: [{ title: "Old" }] }]]);
	entries: Record<string, unknown>[] = [{ id: "kiosk_yaml", url_path: "kiosk-yaml", title: "Kiosk", mode: "yaml" }];
	/** Takes a dashboard save and never answers it. */
	holdSaves: ((msg: Record<string, unknown>) => void) | undefined;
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
			case "get_services": return reply(this.services);
			case "call_service": {
				if (msg.domain === "notify" && this.notifyFails !== undefined) return this.notifyFails === "silent" ? undefined : this.#fail(ws, msg.id, "invalid_format", "bad data");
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
			case "lovelace/dashboards/list": return reply(this.entries);
			case "lovelace/dashboards/create": {
				const { id: _id, type: _type, ...entry } = msg;
				this.entries.push({ ...entry, id: String(msg.url_path).replace(/-/g, "_"), mode: "storage" });
				return reply(null);
			}
			case "lovelace/dashboards/delete": {
				this.entries = this.entries.filter((e) => e.id !== msg.dashboard_id);
				return reply(null);
			}
			case "lovelace/config/save": {
				if (this.holdSaves !== undefined) return void this.holdSaves(msg);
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

export const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const actorOf = (userId: number, over: Partial<ActorView> = {}): ActorView => ({ userId, username: `u${userId}`, displayName: `u${userId}`, hasPassword: false, role: "member", allowedAreas: [], allowedDomains: [], canLocks: false, canAutomations: false, ...over });
export const ACTORS = new Map<number, ActorView>([
	[1, actorOf(1, { role: "admin" })],
	[2, actorOf(2, { allowedAreas: ["kitchen"] })],
	[3, actorOf(3, { role: "restricted", allowedAreas: [] })],
	[4, actorOf(4, { allowedAreas: ["kitchen"], canAutomations: true })],
	[6, actorOf(6, { canAutomations: true })],
	[5, actorOf(5, { role: "restricted", allowedAreas: ["kitchen"], canAutomations: true })],
	[7, actorOf(7, { allowedDomains: ["switch"] })],
]);

export async function setup(prepare?: (mock: MockHa) => void, options: { redact?: (text: string) => string; serviceTimeoutMs?: number } = {}) {
	const mock = new MockHa();
	prepare?.(mock);
	const dir = await tempDir("jeffi-ha-tools-");
	const settings = SettingsStore.open(dir);
	settings.secrets.set(HA_TOKEN_SECRET, TOKEN);
	settings.save(HA_SECTION, { mode: "external", url: "http://ha.test:8123" });
	const ha = new HaClient({ settings, transport: { socket: (url) => mock.socket(url), fetch: mock.fetch }, minBackoffMs: 10, ...(options.serviceTimeoutMs === undefined ? {} : { serviceTimeoutMs: options.serviceTimeoutMs }) });
	const undo = new HaUndoStore(dir);
	cleanups.push(() => undo.close(), () => ha.stop(), () => settings.close(), () => mock.sockets.forEach((ws) => ws.terminate()), () => removeDir(dir));
	await ha.reconfigure();
	const tools = new Map((createHaTools({ ha: () => ha, undo: () => undo, actor: (id) => ACTORS.get(id), settleMs: 5, key: TEST_KEY, ...(options.redact === undefined ? {} : { redact: options.redact }) }) as unknown as (ToolRegistration & { name: string })[]).map((t) => [t.name, t]));
	/** The conversation the calls come from: an admin's own chat unless a test says otherwise. */
	const meta: Record<string, unknown> = { kind: "chat", origin: "interactive" };
	/** Run one tool as `userId` (the run memo carries the user, as the gate writes it; `run` adds voice / satellite). */
	const call = async (name: string, args: Record<string, unknown>, userId: number | null = 1, run: Partial<RunRef> = {}) => {
		const api = { conversationId: 7, memo: async () => ({ entry: 1, ...(userId === null ? {} : { userId }), ...run }), snapshot: async () => meta };
		const out = await (tools.get(name) as unknown as { execute: (a: unknown, b: unknown, c: unknown) => Promise<{ output: { type: string; text?: string; data?: string }[]; details?: { info?: { ha?: Record<string, unknown> }; diff?: string }; isError?: boolean }> }).execute(args, api, {});
		return { ...out, text: out.output.map((o) => o.text ?? "").join("\n") };
	};
	return { mock, ha, undo, call, meta };
}

