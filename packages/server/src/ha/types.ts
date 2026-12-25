/** The shapes of Home Assistant Core's data and of the client's options and results. */
import type { ConnectionChange } from "../diagnostics/events.ts";
import type { SettingsStore } from "../store/settings.ts";
import type { HaEndpointUrls } from "./settings.ts";

export interface HaArea { area_id: string; name: string; floor_id?: string | null; icon?: string | null }
export interface HaDevice { id: string; name?: string | null; area_id?: string | null }
export interface HaEntityReg {
	entity_id: string;
	unique_id?: string | null;
	name?: string | null;
	original_name?: string | null;
	area_id?: string | null;
	device_id?: string | null;
	platform?: string;
	disabled_by?: string | null;
	hidden_by?: string | null;
	aliases?: string[];
	options?: { conversation?: { should_expose?: boolean } };
}
export interface HaEntityState {
	entity_id: string;
	state: string;
	attributes: Record<string, unknown>;
	last_changed?: string;
	last_updated?: string;
}
export interface HaNetworkUrls { internal?: string | null; external?: string | null; cloud?: string | null }
export interface HaConfigInfo { location_name?: string; version?: string; time_zone?: string; language?: string; unit_system?: Record<string, string> }
export interface HaUserRecord {
	id: string;
	name: string;
	username?: string | null;
	is_owner: boolean;
	is_active: boolean;
	system_generated: boolean;
	local_only?: boolean;
	group_ids: string[];
}
export interface HaSnapshot {
	connected: boolean;
	config: HaConfigInfo;
	areas: HaArea[];
	devices: HaDevice[];
	entities: HaEntityReg[];
	states: HaEntityState[];
	mobileNotifyServices: string[];
	networkUrls: HaNetworkUrls;
}
export interface HaServiceTarget { entity_id?: string | string[]; area_id?: string | string[]; device_id?: string | string[] }
/** The part of a `ws` WebSocket the client uses, so tests can stand in an in-memory Home Assistant. */
export interface HaSocket {
	readonly readyState: number;
	on(event: "message", listener: (data: unknown) => void): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
	on(event: "close", listener: () => void): unknown;
	once(event: "close", listener: () => void): unknown;
	send(data: string, callback?: (error?: Error) => void): void;
	close(): void;
	terminate(): void;
}

/** How the client reaches Home Assistant: a WebSocket for the protocol and `fetch` for the REST routes (default: the real ones). */
export interface HaTransport {
	socket(url: string): HaSocket;
	fetch: typeof fetch;
}

export type HaConnectionStatus = "off" | "connecting" | "connected" | "disconnected" | "rejected";

export interface HaClientOptions {
	settings: SettingsStore;
	transport?: HaTransport;
	/** $SUPERVISOR_TOKEN; without it `auto` has nothing to connect to. */
	supervisorToken?: string;
	/** Replaces the Supervisor proxy endpoints (tests). */
	supervisorEndpoint?: HaEndpointUrls;
	minBackoffMs?: number;
	maxBackoffMs?: number;
	/** Keepalive period, pong deadline, and how long connecting and authenticating may take (default 30 s / 10 s / 15 s). */
	pingIntervalMs?: number;
	pongTimeoutMs?: number;
	handshakeMs?: number;
	/** How long registry events coalesce before one reload (default 100 ms); how long a service call may take (25 s). */
	registryDebounceMs?: number;
	serviceTimeoutMs?: number;
	/** Status changes (the diagnostic logs). */
	report?: ((change: ConnectionChange) => void) | undefined;
}
/** What `updateEntityRegistry` did: Core's answer, and the device whose area moved when Core refused an entity area. */
export interface HaRegistryUpdate {
	result: unknown;
	device?: { deviceId: string; before: string | null; after: string | null };
}
export interface HaCameraStill { bytes: Buffer; contentType: string }

export interface Endpoint extends HaEndpointUrls { source: "supervisor" | "external"; token: string }

/** A message of Core's WebSocket protocol, as far as the client reads it. */
export interface HaMessage {
	type: string;
	id?: number;
	success?: boolean;
	result?: unknown;
	error?: { code?: string; message?: string };
	message?: string;
	ha_version?: string;
	event?: { event_type?: string; data?: Record<string, unknown> & { entity_id?: string; new_state?: HaEntityState | null } };
}
