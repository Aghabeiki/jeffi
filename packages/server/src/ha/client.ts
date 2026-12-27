/**
 * The one connection to Home Assistant Core (the add-on's Supervisor proxy, or an external instance). A persistent
 * WebSocket speaks HA's protocol (auth_required → auth → auth_ok), loads config, states and the area, device and
 * entity registries, and stays live from `state_changed` and registry events. It reconnects with a capped backoff,
 * except after `auth_invalid` (a wrong token is not retried until the settings change). A `ping` every 30 s with a 10 s
 * pong deadline ends half-open sockets (the close then reconnects); bursts of registry events coalesce into one reload.
 * REST (history, logbook, camera) rides the same token; recent camera stills are kept so a card shows the frame the
 * model saw. Endpoints and timer periods are injectable so unit tests run against a local mock.
 */
import { randomBytes } from "node:crypto";
import type { HaAreaSummary, HaSettingsMeta } from "@jeffi/shared/protocol";
import WebSocket from "ws";
import { HaEvents } from "./events.ts";
import { readCapped, REST_BYTES_MAX_BYTES, REST_JSON_MAX_BYTES, REST_TIMEOUT_MS } from "./rest.ts";
import { CORE_PORT, coreServerPort, HA_SECTION, HA_TOKEN_SECRET, normalizeHaUrl, SUPERVISOR_ENDPOINT } from "./settings.ts";
import type { Endpoint, HaArea, HaCameraStill, HaClientOptions, HaConfigInfo, HaConnectionStatus, HaDevice, HaEntityReg, HaEntityState, HaMessage, HaNetworkUrls, HaRegistryUpdate, HaServiceTarget, HaSnapshot, HaSocket, HaUserRecord } from "./types.ts";

interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
const COMMAND_TIMEOUT_MS = 10_000;
/** Scripts with delays, TTS and update installs answer slowly; a timeout does not mean the call failed. */
const SERVICE_TIMEOUT_MS = 25_000;
const PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;
const REGISTRY_DEBOUNCE_MS = 100;
const CAMERA_CACHE_MAX = 32;
const CAMERA_CACHE_BYTES = 32 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const ENTITY_ID = /^[a-z0-9_]+\.[a-z0-9_]+$/;
const REGISTRY_EVENTS = {
	area_registry_updated: "config/area_registry/list",
	device_registry_updated: "config/device_registry/list",
	entity_registry_updated: "config/entity_registry/list",
} as const;
type RegistryEvent = keyof typeof REGISTRY_EVENTS;

/** Core refused an area on the entity itself (its area comes from the device): both words, any wording. */
const refusesEntityArea = (error: unknown): boolean => /\barea\b[\s\S]*\bdevice\b|\bdevice\b[\s\S]*\barea\b/i.test((error as Error).message ?? "");

const configItemPath = (kind: string, id: string): string => `/config/${kind}/config/${encodeURIComponent(id)}`;
const dashboardUrlPath = (urlPath: string): string | null => (urlPath === "default" ? null : urlPath);

export class HaClient {
	/** State changes, named events and "connected" (events.ts). */
	readonly events = new HaEvents((command) => ({ id: this.#nextId, done: this.wsCommand(command) }));
	readonly #opts: HaClientOptions;
	#endpoint: Endpoint | undefined;
	#ws: HaSocket | undefined;
	/** Bumped on every (re)configure and stop: callbacks of an older socket see a different value and do nothing. */
	#generation = 0;
	/** Ticket counter: only the newest of concurrent reconfigure() calls goes on to connect. */
	#reconfigures = 0;
	/** `state_changed` events received while the initial get_states is in flight; replayed after it. */
	#stateBuffer: HaMessage[] | undefined;
	#nextId = 1;
	#pending = new Map<number, Pending>();
	#authed = false;
	#status: HaConnectionStatus = "off";
	#cause: unknown;
	#error: string | undefined;
	#fatal = false;
	#haVersion: string | undefined;
	#retry: NodeJS.Timeout | undefined;
	#backoff: number;
	#config: HaConfigInfo = {};
	#states = new Map<string, HaEntityState>();
	#areas = new Map<string, HaArea>();
	#devices = new Map<string, HaDevice>();
	#entities = new Map<string, HaEntityReg>();
	/** Every service Home Assistant listed at connect, as `domain.service`. */
	#services: ReadonlySet<string> = new Set();
	#networkUrls: HaNetworkUrls = {};
	#serverPort = CORE_PORT;
	#keepalive: NodeJS.Timeout | undefined;
	#registryTimers = new Map<RegistryEvent, NodeJS.Timeout>();
	/** Recent camera stills by snapshot id, oldest first (bounded by count and bytes). */
	#stills = new Map<string, HaCameraStill & { entityId: string }>();
	#stillBytes = 0;

	constructor(opts: HaClientOptions) {
		this.#opts = opts;
		this.#backoff = opts.minBackoffMs ?? 500;
	}

	get #connected(): boolean { return this.#status === "connected"; }
	/** The one place the status changes; `#cause` is the error behind it. */
	#setStatus(to: HaConnectionStatus): void {
		const from = this.#status;
		this.#status = to;
		if (from !== to) this.#opts.report?.({ kind: "home_assistant", ...(this.#endpoint && { name: this.#endpoint.source }), from, to, error: this.#cause });
		this.#cause = undefined;
	}

	/**
	 * (Re)read the settings and connect; resolves once the first attempt has loaded or failed (a retry may follow),
	 * or after `waitMs` if given (the attempt then carries on in the background).
	 */
	async reconfigure(waitMs?: number): Promise<void> {
		const ticket = ++this.#reconfigures;
		await this.stop();
		if (ticket !== this.#reconfigures) return;
		const generation = this.#generation;
		this.#error = undefined;
		this.#fatal = false;
		this.#backoff = this.#opts.minBackoffMs ?? 500;
		const { settings } = this.#opts;
		const values = settings.value(HA_SECTION);
		if (values.mode === "off") return;
		if (values.mode === "auto") {
			if (this.#opts.supervisorToken === undefined) {
				this.#error = "automatic mode needs the Home Assistant add-on (no Supervisor token); use an external URL instead";
				return;
			}
			this.#endpoint = { ...(this.#opts.supervisorEndpoint ?? SUPERVISOR_ENDPOINT), source: "supervisor", token: this.#opts.supervisorToken };
		} else {
			const token = settings.secrets.get(HA_TOKEN_SECRET);
			if (token === undefined) {
				this.#error = "external mode needs a long-lived access token";
				return;
			}
			this.#endpoint = { ...normalizeHaUrl(values.url), source: "external", token };
		}
		this.#setStatus("connecting");
		const attempt = this.#attempt(generation);
		if (waitMs === undefined) return attempt;
		let timer: NodeJS.Timeout | undefined;
		const waited = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, waitMs);
			timer.unref();
		});
		try {
			await Promise.race([attempt, waited]);
		} finally {
			clearTimeout(timer);
		}
	}

	async stop(): Promise<void> {
		this.#generation++;
		if (this.#retry !== undefined) clearTimeout(this.#retry);
		this.#retry = undefined;
		this.#stopKeepalive();
		for (const timer of this.#registryTimers.values()) clearTimeout(timer);
		this.#registryTimers.clear();
		const ws = this.#ws;
		this.#ws = undefined;
		this.#setStatus("off");
		this.#endpoint = undefined;
		this.#authed = false;
		this.#haVersion = undefined;
		this.#config = {};
		this.#states = new Map();
		this.#areas = new Map();
		this.#devices = new Map();
		this.#entities = new Map();
		this.#services = new Set();
		this.#networkUrls = {};
		this.#serverPort = CORE_PORT;
		this.#stateBuffer = undefined;
		this.events.disconnected();
		this.#rejectAll(new Error("the Home Assistant connection was stopped"));
		if (ws !== undefined && ws.readyState !== WebSocket.CLOSED) {
			const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
			ws.terminate();
			await closed;
		}
	}

	status(): { connected: boolean; source: "supervisor" | "external" | "none"; error?: string } {
		return { connected: this.#connected, source: this.#endpoint?.source ?? "none", ...(this.#error === undefined ? {} : { error: this.#error }) };
	}

	meta(hasToken: boolean): HaSettingsMeta {
		const status = this.status();
		const areas: HaAreaSummary[] = [...this.#areas.values()].map((a) => ({ id: a.area_id, name: a.name, floorId: a.floor_id ?? null, icon: a.icon ?? null }));
		return {
			...status,
			...(this.#haVersion === undefined ? {} : { haVersion: this.#haVersion }),
			...(this.#config.location_name === undefined ? {} : { locationName: this.#config.location_name }),
			internalUrl: this.#networkUrls.internal ?? null,
			externalUrl: this.#networkUrls.external ?? this.#networkUrls.cloud ?? null,
			entityCount: this.#states.size,
			areaCount: areas.length,
			areas,
			mobileNotifyServices: this.notifyServices().filter((s) => s.startsWith("mobile_app_")),
			hasToken,
		};
	}

	/** The services of the `notify` domain, by name; empty until connected. */
	notifyServices(): string[] {
		return [...this.#services].flatMap((name) => (name.startsWith("notify.") ? [name.slice("notify.".length)] : []));
	}

	/** Every `domain.service` Home Assistant listed when they were last read. */
	serviceNames(): string[] {
		return [...this.#services];
	}

	/** Read the services again: a phone's can appear after the connection was made. */
	async loadServices(): Promise<void> {
		const services = await this.wsCommand<Record<string, Record<string, unknown>> | null>({ type: "get_services" });
		this.#services = new Set(Object.entries(services ?? {}).flatMap(([domain, of]) => Object.keys(of ?? {}).map((name) => `${domain}.${name}`)));
	}

	/** Home Assistant's own configuration (time zone, language, ...); empty until connected. */
	homeConfig(): HaConfigInfo {
		return this.#config;
	}

	/** The port Core's own HTTP server listens on, as of the last connection. */
	serverPort(): number {
		return this.#serverPort;
	}

	snapshot(): HaSnapshot {
		return {
			connected: this.#connected,
			config: this.#config,
			areas: [...this.#areas.values()],
			devices: [...this.#devices.values()],
			entities: [...this.#entities.values()],
			states: [...this.#states.values()],
			mobileNotifyServices: this.notifyServices().filter((s) => s.startsWith("mobile_app_")),
			networkUrls: this.#networkUrls,
		};
	}

	/** The snapshot narrowed to these entities by point lookups: what a tool polls while it waits for a device. */
	subsetOf(entityIds: Iterable<string>): HaSnapshot {
		const ids = [...entityIds];
		const entities = ids.flatMap((id) => this.#entities.get(id) ?? []);
		const states = ids.flatMap((id) => this.#states.get(id) ?? []);
		return { connected: this.#connected, config: this.#config, areas: [...this.#areas.values()], devices: [], entities, states, mobileNotifyServices: [], networkUrls: this.#networkUrls };
	}

	/** The owner hid the entity from Assist (Core's `should_expose: false`); a voice run neither lists nor controls it. */
	isUnexposed(entityId: string): boolean {
		return this.#entities.get(entityId)?.options?.conversation?.should_expose === false;
	}

	/** The entity's area: its own, else the area of its device (most entities only inherit it). */
	resolveEntityArea(entityId: string): string | undefined {
		const reg = this.#entities.get(entityId);
		if (reg === undefined) return undefined;
		return reg.area_id ?? (reg.device_id == null ? undefined : this.#devices.get(reg.device_id)?.area_id) ?? undefined;
	}

	/** What the guard needs about an entity: its area (own or its device's) and device class; undefined when Core does not know it. */
	entityGuardInfo(entityId: string): { areaId?: string; deviceClass?: string } | undefined {
		const state = this.#states.get(entityId);
		if (state === undefined && !this.#entities.has(entityId)) return undefined;
		const areaId = this.resolveEntityArea(entityId);
		const deviceClass = state?.attributes.device_class;
		return { ...(areaId === undefined ? {} : { areaId }), ...(typeof deviceClass === "string" ? { deviceClass } : {}) };
	}

	wsCommand<T>(payload: Record<string, unknown>, timeoutMs = COMMAND_TIMEOUT_MS): Promise<T> {
		const ws = this.#ws;
		if (ws === undefined || !this.#authed || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(this.#error ?? "Home Assistant is not connected"));
		const id = this.#nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(Object.assign(new Error(`Home Assistant did not answer ${String(payload.type)} in time`), { code: "timeout" }));
			}, timeoutMs);
			timer.unref();
			this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
			ws.send(JSON.stringify({ ...payload, id }), (error) => {
				if (!error) return;
				clearTimeout(timer);
				this.#pending.delete(id);
				reject(error);
			});
		});
	}

	// ---- stored configuration (automations, scripts, scenes, dashboards): the one place that knows the paths and the not-found shapes

	/** The stored config of an automation, script or scene; null when Home Assistant has none (a new id). */
	readConfigItem(kind: "automation" | "script" | "scene", id: string): Promise<unknown> {
		return this.restJson("GET", configItemPath(kind, id)).catch((error: Error) => {
			if (error.message.includes("answered 404")) return null;
			throw error;
		});
	}

	saveConfigItem(kind: "automation" | "script" | "scene", id: string, config: unknown): Promise<unknown> {
		return this.restJson("POST", configItemPath(kind, id), config);
	}

	deleteConfigItem(kind: "automation" | "script" | "scene", id: string): Promise<unknown> {
		return this.restJson("DELETE", configItemPath(kind, id));
	}

	/** A storage-mode dashboard (`default` is the main one); null when it has no stored config. */
	readDashboard(urlPath: string): Promise<unknown> {
		return this.wsCommand({ type: "lovelace/config", url_path: dashboardUrlPath(urlPath), force: true }).catch((error: Error) => {
			if ((error as { code?: string }).code === "config_not_found") return null;
			throw error;
		});
	}

	saveDashboard(urlPath: string, config: unknown): Promise<unknown> {
		return this.wsCommand({ type: "lovelace/config/save", url_path: dashboardUrlPath(urlPath), config });
	}

	deleteDashboard(urlPath: string): Promise<unknown> {
		return this.wsCommand({ type: "lovelace/config/delete", url_path: dashboardUrlPath(urlPath) });
	}

	listHaUsers(): Promise<HaUserRecord[]> {
		return this.wsCommand({ type: "config/auth/list" });
	}

	listTraces(domain: "automation" | "script", itemId?: string): Promise<unknown> {
		return this.wsCommand({ type: "trace/list", domain, ...(itemId === undefined ? {} : { item_id: itemId }) });
	}

	getTrace(domain: "automation" | "script", itemId: string, runId: string): Promise<unknown> {
		return this.wsCommand({ type: "trace/get", domain, item_id: itemId, run_id: runId });
	}

	/** The raw registry entry, fresh from Core (the cached snapshot may lag a registry event). */
	getEntityRegistry(entityId: string): Promise<Record<string, unknown> | null> {
		if (!ENTITY_ID.test(entityId)) return Promise.reject(new Error(`invalid entity id: ${entityId}`));
		return this.wsCommand({ type: "config/entity_registry/get", entity_id: entityId });
	}

	/**
	 * Patch an entity's registry entry. When Core refuses an area on the entity itself (it takes the area from its
	 * device), the area goes on the device instead and the result says so, with the device's prior area, so an undo
	 * puts the device back rather than pinning an override on the entity. `deviceFallback: false` never moves a device.
	 */
	async updateEntityRegistry(entityId: string, patch: Record<string, unknown>, opts: { deviceFallback?: boolean } = {}): Promise<HaRegistryUpdate> {
		if (!ENTITY_ID.test(entityId)) throw new Error(`invalid entity id: ${entityId}`);
		const update = (fields: Record<string, unknown>) => this.wsCommand({ type: "config/entity_registry/update", entity_id: entityId, ...fields });
		try {
			return { result: await update(patch) };
		} catch (error) {
			const deviceId = this.#entities.get(entityId)?.device_id;
			if (opts.deviceFallback === false || !deviceId || patch.area_id === undefined || !refusesEntityArea(error)) throw error;
			const device = this.#devices.get(deviceId);
			const before = device?.area_id ?? null;
			const after = typeof patch.area_id === "string" ? patch.area_id : null;
			await this.wsCommand({ type: "config/device_registry/update", device_id: deviceId, area_id: after });
			if (device !== undefined) this.#devices.set(deviceId, { ...device, area_id: after });
			const { area_id: _area, ...rest } = patch;
			const result = Object.keys(rest).length > 0 ? await update(rest) : { entity_id: entityId, device_id: deviceId, area_id: after };
			return { result, device: { deviceId, before, after } };
		}
	}

	/** A service call; slow services get 25 s, and a timeout says the call may still be running. */
	async callService(domain: string, service: string, data?: Record<string, unknown>, target?: HaServiceTarget, returnResponse = false): Promise<unknown> {
		const payload = {
			type: "call_service",
			domain,
			service,
			...(data === undefined ? {} : { service_data: data }),
			...(target === undefined ? {} : { target }),
			...(returnResponse ? { return_response: true } : {}),
		};
		const timeoutMs = this.#opts.serviceTimeoutMs ?? SERVICE_TIMEOUT_MS;
		try {
			return await this.wsCommand(payload, timeoutMs);
		} catch (error) {
			if ((error as { code?: string }).code !== "timeout") throw error;
			const message = `${domain}.${service} did not answer within ${timeoutMs / 1000} s; it may still be running in Home Assistant — check state before retrying`;
			throw Object.assign(new Error(message), { code: "timeout" });
		}
	}

	async restJson<T>(method: string, path: string, body?: unknown): Promise<T> {
		if (!path.startsWith("/") || path.split("?")[0]!.split("/").includes("..")) throw new Error(`invalid Home Assistant REST path: ${path}`);
		const res = await this.#rest(method, path, body);
		return JSON.parse((await readCapped(res, REST_JSON_MAX_BYTES)).toString("utf8")) as T;
	}

	async restBytes(path: string): Promise<{ bytes: Buffer; contentType: string }> {
		const res = await this.#rest("GET", path);
		return { bytes: await readCapped(res, REST_BYTES_MAX_BYTES), contentType: res.headers.get("content-type") ?? "application/octet-stream" };
	}

	fetchHistory(entityIds: string[], startIso: string, endIso?: string): Promise<unknown> {
		const q = new URLSearchParams({ filter_entity_id: entityIds.join(","), minimal_response: "", no_attributes: "" });
		if (endIso !== undefined) q.set("end_time", endIso);
		return this.restJson("GET", `/history/period/${encodeURIComponent(startIso)}?${q}`);
	}

	fetchLogbook(startIso: string, entityId?: string, endIso?: string): Promise<unknown> {
		const q = new URLSearchParams();
		if (entityId !== undefined) q.set("entity", entityId);
		if (endIso !== undefined) q.set("end_time", endIso);
		return this.restJson("GET", `/logbook/${encodeURIComponent(startIso)}?${q}`);
	}

	fetchCameraJpeg(entityId: string): Promise<HaCameraStill> {
		if (!ENTITY_ID.test(entityId)) return Promise.reject(new Error(`invalid entity id: ${entityId}`));
		return this.restBytes(`/camera_proxy/${encodeURIComponent(entityId)}`);
	}

	/** A live still, kept under a random snapshot id (the newest 32, at most 32 MB) so its card can show this exact frame. */
	async captureCamera(entityId: string): Promise<HaCameraStill & { snapId: string }> {
		const still = await this.fetchCameraJpeg(entityId);
		const snapId = randomBytes(8).toString("hex");
		this.#stills.set(snapId, { ...still, entityId });
		this.#stillBytes += still.bytes.length;
		for (const [id, old] of this.#stills) {
			if (this.#stills.size <= CAMERA_CACHE_MAX && this.#stillBytes <= CAMERA_CACHE_BYTES) break;
			this.#stills.delete(id);
			this.#stillBytes -= old.bytes.length;
		}
		return { ...still, snapId };
	}

	/** A kept still of exactly this camera; undefined once evicted (the caller falls back to a live one). */
	cachedCamera(entityId: string, snapId: string): HaCameraStill | undefined {
		const still = this.#stills.get(snapId);
		return still?.entityId === entityId ? { bytes: still.bytes, contentType: still.contentType } : undefined;
	}

	async #rest(method: string, path: string, body?: unknown): Promise<Response> {
		const endpoint = this.#endpoint;
		if (endpoint === undefined) throw new Error(this.#error ?? "Home Assistant is not configured");
		const res = await (this.#opts.transport?.fetch ?? fetch)(`${endpoint.httpBase}${path}`, {
			method,
			headers: { authorization: `Bearer ${endpoint.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			signal: AbortSignal.timeout(REST_TIMEOUT_MS),
		});
		if (!res.ok) throw new Error(`Home Assistant answered ${res.status} for ${method} ${path.split("?")[0]}`);
		return res;
	}

	#rejectAll(error: Error): void {
		for (const p of this.#pending.values()) {
			clearTimeout(p.timer);
			p.reject(error);
		}
		this.#pending.clear();
	}

	/** One connection attempt; resolves when it has loaded, failed or closed. */
	#attempt(generation: number): Promise<void> {
		const endpoint = this.#endpoint;
		if (endpoint === undefined) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const ws = this.#opts.transport?.socket(endpoint.wsUrl) ?? new WebSocket(endpoint.wsUrl);
			this.#ws = ws;
			this.#authed = false;
			let settled = false;
			const settle = () => {
				if (settled) return;
				settled = true;
				clearTimeout(guard);
				resolve();
			};
			const guard = setTimeout(() => {
				if (generation === this.#generation && !this.#connected) this.#error = "Home Assistant did not finish the handshake in time";
				ws.terminate();
			}, this.#opts.handshakeMs ?? HANDSHAKE_TIMEOUT_MS);
			guard.unref();
			ws.on("message", (data) => {
				if (generation !== this.#generation) return;
				let msg: HaMessage;
				try {
					msg = JSON.parse(String(data)) as HaMessage;
				} catch {
					return; // Not JSON: ignore the frame, HA only sends JSON.
				}
				if (msg.type === "auth_ok") clearTimeout(guard); // The snapshot that follows has per-command timeouts.
				this.#onMessage(ws, generation, msg, settle);
			});
			ws.on("error", (error) => {
				if (generation === this.#generation) this.#cause = error;
				if (generation === this.#generation && !this.#connected) this.#error = `could not reach Home Assistant: ${error.message}`;
			});
			ws.on("close", () => {
				settle();
				if (generation !== this.#generation) return;
				this.#stopKeepalive();
				this.#authed = false;
				this.#setStatus(this.#fatal ? "rejected" : "disconnected");
				this.events.disconnected();
				this.#rejectAll(new Error("the Home Assistant connection closed"));
				if (!this.#fatal) this.#scheduleRetry(generation);
			});
		});
	}

	#scheduleRetry(generation: number): void {
		const delay = this.#backoff;
		this.#backoff = Math.min(delay * 2, this.#opts.maxBackoffMs ?? 15_000);
		this.#retry = setTimeout(() => {
			this.#retry = undefined;
			if (generation === this.#generation) void this.#attempt(generation);
		}, delay);
		this.#retry.unref();
	}

	/** Ping on a period; a missed pong means a half-open socket: terminate it, and the close handler reconnects. */
	#startKeepalive(ws: HaSocket, generation: number): void {
		this.#stopKeepalive();
		this.#keepalive = setInterval(() => {
			if (generation !== this.#generation || this.#ws !== ws || ws.readyState !== WebSocket.OPEN) return;
			this.wsCommand({ type: "ping" }, this.#opts.pongTimeoutMs ?? PONG_TIMEOUT_MS).catch((error: unknown) => {
				if ((error as { code?: string }).code !== "timeout" || generation !== this.#generation || this.#ws !== ws) return;
				[this.#cause, this.#error] = [error, "Home Assistant stopped answering pings; reconnecting"];
				ws.terminate();
			});
		}, this.#opts.pingIntervalMs ?? PING_INTERVAL_MS);
		this.#keepalive.unref();
	}

	#stopKeepalive(): void {
		clearInterval(this.#keepalive);
		this.#keepalive = undefined;
	}

	#onMessage(ws: HaSocket, generation: number, msg: HaMessage, settle: () => void): void {
		const endpoint = this.#endpoint;
		switch (msg.type) {
			case "auth_required":
				if (endpoint !== undefined) ws.send(JSON.stringify({ type: "auth", access_token: endpoint.token }));
				return;
			case "auth_ok":
				this.#authed = true;
				this.#haVersion = msg.ha_version;
				this.#load(generation).then(
					() => {
						if (generation !== this.#generation) return;
						this.#setStatus("connected");
						this.#error = undefined;
						this.#backoff = this.#opts.minBackoffMs ?? 500;
						this.#startKeepalive(ws, generation);
						this.events.connected();
						settle();
					},
					(error: Error) => {
						if (generation === this.#generation) [this.#cause, this.#error] = [error, `could not load Home Assistant: ${error.message}`];
						ws.terminate();
					},
				);
				return;
			case "auth_invalid":
				this.#fatal = true;
				this.#error = `Home Assistant rejected the access token (${msg.message ?? "auth_invalid"})`;
				ws.close();
				return;
			case "pong": // Core answers a ping with `pong`, not `result`.
			case "result": {
				const pending = msg.id === undefined ? undefined : this.#pending.get(msg.id);
				if (pending === undefined || msg.id === undefined) return;
				this.#pending.delete(msg.id);
				clearTimeout(pending.timer);
				// `remote`: the message is Home Assistant's own text (the tools fence it as untrusted data).
				if (msg.success === false) pending.reject(Object.assign(new Error(msg.error?.message ?? msg.error?.code ?? "Home Assistant refused the command"), { remote: true }, msg.error?.code === undefined ? {} : { code: msg.error.code }));
				else pending.resolve(msg.result);
				return;
			}
			case "event":
				this.#onEvent(msg);
				return;
			default:
		}
	}

	#onEvent(msg: HaMessage): void {
		if (msg.id !== undefined && this.events.deliver(msg.id, msg.event)) return;
		const type = msg.event?.event_type;
		if (type === "state_changed") {
			const entityId = msg.event?.data?.entity_id;
			if (this.#stateBuffer !== undefined) this.#stateBuffer.push(msg);
			else if (entityId !== undefined) {
				// Only a live change is reported: a replayed one belongs to the snapshot.
				const old = this.#states.get(entityId);
				this.#applyStateChange(msg);
				this.events.stateChanged(entityId, old, this.#states.get(entityId));
			}
		} else if (type !== undefined && type in REGISTRY_EVENTS) {
			this.#queueRegistryReload(type as RegistryEvent);
		}
	}

	/** One reload per registry per debounce window, however many events an integration reload fires. */
	#queueRegistryReload(event: RegistryEvent): void {
		if (this.#registryTimers.has(event)) return;
		const timer = setTimeout(() => {
			this.#registryTimers.delete(event);
			void this.#loadRegistry(event).catch(() => undefined); // The next event or reconnect refreshes it again.
		}, this.#opts.registryDebounceMs ?? REGISTRY_DEBOUNCE_MS);
		timer.unref();
		this.#registryTimers.set(event, timer);
	}

	#applyStateChange(msg: HaMessage): void {
		const entityId = msg.event?.data?.entity_id;
		const next = msg.event?.data?.new_state;
		if (entityId === undefined) return;
		if (next === null || next === undefined) this.#states.delete(entityId);
		else this.#states.set(entityId, next);
	}

	async #loadRegistry(event: RegistryEvent): Promise<void> {
		const raw = await this.wsCommand<Record<string, unknown>[] | null>({ type: REGISTRY_EVENTS[event] });
		const list = Array.isArray(raw) ? raw : [];
		if (event === "area_registry_updated") this.#areas = new Map((list as unknown as HaArea[]).map((a) => [a.area_id, a]));
		else if (event === "device_registry_updated") this.#devices = new Map((list as unknown as HaDevice[]).map((d) => [d.id, d]));
		else this.#entities = new Map((list as unknown as HaEntityReg[]).map((e) => [e.entity_id, e]));
	}

	async #load(generation: number): Promise<void> {
		// Subscribe first and buffer, so no state_changed between get_states and the subscription is lost.
		const buffer: HaMessage[] = [];
		this.#stateBuffer = buffer;
		try {
			await this.#loadSnapshot(generation, buffer);
		} finally {
			if (this.#stateBuffer === buffer) this.#stateBuffer = undefined;
		}
	}

	async #loadSnapshot(generation: number, buffer: HaMessage[]): Promise<void> {
		await this.wsCommand({ type: "subscribe_events", event_type: "state_changed" });
		const [config, states, areas, devices, entities] = await Promise.all([
			this.wsCommand<HaConfigInfo>({ type: "get_config" }),
			this.wsCommand<HaEntityState[]>({ type: "get_states" }),
			this.wsCommand<HaArea[]>({ type: "config/area_registry/list" }),
			this.wsCommand<HaDevice[]>({ type: "config/device_registry/list" }),
			this.wsCommand<HaEntityReg[]>({ type: "config/entity_registry/list" }),
			this.loadServices(),
		]);
		// Best effort: a token without the scope for it still works for everything else.
		const [urls, http] = await Promise.all([
			this.wsCommand<HaNetworkUrls | null>({ type: "network/url" }).catch(() => null),
			this.wsCommand({ type: "http/config" }).catch(() => null),
		]);
		if (generation !== this.#generation) return;
		this.#config = config && typeof config === "object" ? config : {};
		this.#states = new Map((Array.isArray(states) ? states : []).map((s) => [s.entity_id, s]));
		for (const msg of buffer) this.#applyStateChange(msg);
		this.#stateBuffer = undefined;
		this.#areas = new Map((Array.isArray(areas) ? areas : []).map((a) => [a.area_id, a]));
		this.#devices = new Map((Array.isArray(devices) ? devices : []).map((d) => [d.id, d]));
		this.#entities = new Map((Array.isArray(entities) ? entities : []).map((e) => [e.entity_id, e]));
		this.#networkUrls = urls && typeof urls === "object" ? urls : {};
		this.#serverPort = coreServerPort(http);
		await Promise.all(Object.keys(REGISTRY_EVENTS).map((event_type) => this.wsCommand({ type: "subscribe_events", event_type })));
	}
}
