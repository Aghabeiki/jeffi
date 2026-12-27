import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { HaClient } from "../src/ha/client.ts";
import type { HaClientOptions } from "../src/ha/types.ts";
import { HA_SECTION, HA_TOKEN_SECRET } from "../src/ha/settings.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { removeDir, tempDir } from "./helpers.ts";

export const TOKEN = "supervisor-token-123";
export const STATE_LIGHT = { entity_id: "light.kitchen", state: "on", attributes: {} };

/** A local stand-in for HA Core: WebSocket protocol on /core/websocket and a few REST routes. */
export class MockHa {
	readonly http: Server = createServer((req, res) => {
		if (req.headers.authorization !== `Bearer ${TOKEN}`) return void res.writeHead(401).end();
		if (req.url?.endsWith("/api/camera_proxy/camera.door")) return void res.writeHead(200, { "content-type": "image/jpeg" }).end(Buffer.from([0xff, 0xd8, 0xff]));
		res.writeHead(404).end();
	});
	readonly wss = new WebSocketServer({ server: this.http });
	sockets: WebSocket[] = [];
	connections = 0;
	rejectAuth = false;
	nullNetworkUrl = false;
	/** How the mock answers `ping`: like Core (`pong`), like a generic result, or not at all (a half-open socket). */
	pings: "pong" | "result" | "drop" = "result";
	/** Delay the answer to get_states (a big installation). */
	statesDelayMs = 0;
	/** Never answer call_service (a slow script). */
	holdServices = false;
	/** Refuse an area on an entity, as Core does for one that takes its area from the device. */
	refuseEntityArea = false;
	commands: Record<string, unknown>[] = [];
	/** What `http/config` answers; undefined: the command is unknown, as before Core had it. */
	httpConfig: unknown;
	states: Record<string, unknown>[] = [STATE_LIGHT];
	timeZone = "UTC";
	/** Stored dashboards by url path (`default` for the default one). */
	dashboards = new Map<string, unknown>();
	/** What call_service answers for "domain.service": response data, or a refusal. Others get the context alone. */
	services: Record<string, { response?: unknown; error?: { code: string; message: string } }> = {};
	/** Event types whose subscription is refused, as for a token without the right. */
	refusedEvents = new Set<string>();
	/** What each socket subscribed: message id → event type. */
	subscriptions = new Map<WebSocket, Map<number, string>>();
	entities: Record<string, unknown>[] = [
		{ entity_id: "light.kitchen", area_id: "kitchen", device_id: null, platform: "hue" },
		{ entity_id: "sensor.temp", area_id: null, device_id: "dev1", platform: "zha" },
	];

	constructor() {
		this.wss.on("connection", (ws) => {
			this.connections++;
			this.sockets.push(ws);
			ws.send(JSON.stringify({ type: "auth_required", ha_version: "2026.1.0" }));
			ws.on("message", (raw) => this.#onMessage(ws, JSON.parse(String(raw)) as Record<string, unknown>));
		});
	}

	#onMessage(ws: WebSocket, msg: Record<string, unknown>): void {
		if (msg.type === "auth") {
			if (this.rejectAuth || msg.access_token !== TOKEN) return void ws.send(JSON.stringify({ type: "auth_invalid", message: "Invalid access token" }));
			return void ws.send(JSON.stringify({ type: "auth_ok", ha_version: "2026.1.0" }));
		}
		this.commands.push(msg);
		const reply = (result: unknown) => ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result }));
		if (msg.type === "ping" && this.pings === "drop") return;
		if (msg.type === "ping" && this.pings === "pong") return void ws.send(JSON.stringify({ id: msg.id, type: "pong" }));
		if (msg.type === "call_service" && this.holdServices) return;
		if (msg.type === "subscribe_events") {
			const type = String(msg.event_type);
			if (this.refusedEvents.has(type)) return void ws.send(JSON.stringify({ id: msg.id, type: "result", success: false, error: { code: "unauthorized", message: "Unauthorized" } }));
			this.subscriptions.set(ws, (this.subscriptions.get(ws) ?? new Map()).set(msg.id as number, type));
		}
		if (msg.type === "unsubscribe_events") this.subscriptions.get(ws)?.delete(msg.subscription as number);
		if (msg.type === "config/entity_registry/update" && this.refuseEntityArea && msg.area_id !== undefined) {
			return void ws.send(JSON.stringify({ id: msg.id, type: "result", success: false, error: { code: "invalid_info", message: "Cannot set an area on this entity; set the area on its device instead" } }));
		}
		switch (msg.type) {
			case "get_config": return reply({ location_name: "Home", version: "2026.1.0", time_zone: this.timeZone, unit_system: {} });
			case "get_states": return void setTimeout(() => reply(this.states), this.statesDelayMs);
			case "config/area_registry/list": return reply([{ area_id: "living", name: "Living room" }, { area_id: "kitchen", name: "Kitchen" }]);
			case "config/device_registry/list": return reply([{ id: "dev1", area_id: "living" }]);
			case "config/entity_registry/list": return reply(this.entities);
			case "lovelace/config": {
				const board = this.dashboards.get(String(msg.url_path ?? "default"));
				return board === undefined ? void ws.send(JSON.stringify({ id: msg.id, type: "result", success: false, error: { code: "config_not_found", message: "No config found." } })) : reply(board);
			}
			case "lovelace/config/save":
				this.dashboards.set(String(msg.url_path ?? "default"), msg.config);
				return reply(null);
			case "get_services": return reply({ notify: { mobile_app_pixel: {}, notify: {} } });
			case "network/url": return reply(this.nullNetworkUrl ? null : { internal: "http://ha.local:8123", external: null, cloud: null });
			case "http/config":
				if (this.httpConfig !== undefined) return reply(this.httpConfig);
				return void ws.send(JSON.stringify({ id: msg.id, type: "result", success: false, error: { code: "unknown_command", message: "Unknown command." } }));
			case "trace/list": return reply([{ run_id: "r1" }]);
			case "trace/get": return reply({ run_id: msg.run_id });
			case "call_service": {
				const { response, error } = this.services[`${String(msg.domain)}.${String(msg.service)}`] ?? {};
				if (error !== undefined) return void ws.send(JSON.stringify({ id: msg.id, type: "result", success: false, error }));
				return reply({ context: {}, ...(msg.return_response === true ? { response } : {}) });
			}
			default: return reply(null);
		}
	}

	async listen(): Promise<string> {
		await new Promise<void>((resolve) => this.http.listen(0, "127.0.0.1", resolve));
		return `127.0.0.1:${(this.http.address() as AddressInfo).port}`;
	}
	/** Send an event to whoever subscribed its type, once per subscription, as Core does. */
	emit(event: Record<string, unknown>): void {
		for (const ws of this.sockets) {
			for (const [id, type] of this.subscriptions.get(ws) ?? []) if (type === event.event_type) ws.send(JSON.stringify({ type: "event", id, event }));
		}
	}
	close(): void {
		for (const ws of this.sockets) ws.terminate();
		this.wss.close();
		this.http.close();
	}
}

const dirs: string[] = [];
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0)) await c();
	for (const d of dirs.splice(0)) await removeDir(d);
});

export async function setup(mode: "auto" | "external" = "auto", timing: Partial<Pick<HaClientOptions, "pingIntervalMs" | "pongTimeoutMs" | "registryDebounceMs" | "serviceTimeoutMs" | "handshakeMs" | "report">> = {}) {
	const mock = new MockHa();
	const host = await mock.listen();
	const dir = await tempDir("jeffi-ha-");
	dirs.push(dir);
	const settings = SettingsStore.open(dir);
	cleanups.push(() => settings.close());
	if (mode === "external") {
		settings.secrets.set(HA_TOKEN_SECRET, TOKEN);
		settings.save(HA_SECTION, { mode, url: `http://${host}/lovelace/0` });
	}
	const ha = new HaClient({ settings, supervisorToken: TOKEN, supervisorEndpoint: { httpBase: `http://${host}/core/api`, wsUrl: `ws://${host}/core/websocket` }, minBackoffMs: 10, maxBackoffMs: 20, ...timing });
	cleanups.push(() => ha.stop(), () => mock.close());
	return { mock, ha, settings, host };
}
