/** Settings → Home Assistant: the `ha` section's values and the live connection facts its `meta` carries. */

/** auto: the Supervisor proxy inside the add-on; external: `url` + a long-lived token; off: no connection. */
export type HaConnectionMode = "auto" | "external" | "off";

export interface HaSettingsValues {
	mode: HaConnectionMode;
	/** External mode only: the Home Assistant base URL. */
	url: string;
}

/** Settings → Home Assistant: whether applets are shown there, over MQTT. */
export interface MqttSettingsValues {
	enabled: boolean;
}

export interface MqttSettingsMeta {
	/** Jeffi is not connected to Home Assistant, or that Home Assistant has no MQTT. */
	blocker?: "not-connected" | "no-mqtt";
	/** A publish failed and none got through since. */
	failing?: boolean;
	/** This install's topic, above all of its topics. */
	topic: string;
	/** Entities of others that have an id of an applet; the switch cannot be turned on while there is one. */
	held: string[];
	/** The buttons and inputs that everyone on the broker can use, and the applets they can call. */
	controls: number;
	calls: number;
}

/** Settings → Voice: whether room speakers are answered. */
export interface VoiceSettingsValues {
	enabled: boolean;
}

/** Why voice cannot be set up here: not the Home Assistant app, no connection through it yet, or a Home Assistant before 2026.6. */
export type VoiceBlocker = "no-app" | "not-connected" | "old-home-assistant";

export interface VoiceSettingsMeta {
	blocker?: VoiceBlocker;
	/** Home Assistant has added Jeffi (Wyoming Protocol). */
	added: boolean;
	/** The last try to tell Home Assistant where Jeffi listens failed, and it has not added Jeffi. */
	announceFailed?: boolean;
	/** The last sentence a room speaker said, since Jeffi started. */
	last?: { text: string; room: string; at: number };
}

export interface HaAreaSummary {
	id: string;
	name: string;
	floorId?: string | null;
	icon?: string | null;
}

export interface HaSettingsMeta {
	connected: boolean;
	source: "supervisor" | "external" | "none";
	haVersion?: string;
	locationName?: string;
	internalUrl?: string | null;
	externalUrl?: string | null;
	entityCount: number;
	areaCount: number;
	areas: HaAreaSummary[];
	mobileNotifyServices: string[];
	hasToken: boolean;
	error?: string;
}

/** What a person may do: `admin` everything, `member` the home within their areas, `restricted` only what an admin granted. */
export type UserRole = "admin" | "member" | "restricted";

/** The signed-in person as the server sees them on one request or socket. */
export interface ActorView {
	userId: number;
	username: string;
	displayName: string;
	haUserId?: string;
	hasPassword: boolean;
	role: UserRole;
	allowedAreas: string[];
	allowedDomains: string[];
	canLocks: boolean;
	canAutomations: boolean;
	notifyTarget?: string;
}

/** One row of Settings → Household. */
export interface HouseholdUserRecord extends ActorView {
	disabled: boolean;
	createdAt: number;
	updatedAt: number;
	activeSessions: number;
}

/** The `household` section: only `defaultMemberAreas` is stored; `users` is accepted on save and applied to the accounts. */
export interface HouseholdValues {
	defaultMemberAreas: string[];
	users?: Partial<Pick<HouseholdUserRecord, "userId" | "role" | "allowedAreas" | "allowedDomains" | "canLocks" | "canAutomations" | "notifyTarget" | "disabled">>[];
}

export interface HouseholdMeta {
	users: HouseholdUserRecord[];
	areas: HaAreaSummary[];
}

/** Home Assistant at a glance on `hello`; a member's counts cover only the areas and entities they may use. */
export interface AgentHaSummary {
	connected: boolean;
	locationName?: string;
	entityCount: number;
	areaCount: number;
}

/** Who may open a chat: only its owner (and admins), or everyone in the household. */
export type ConversationVisibility = "private" | "household";

/** One entity as a pill in a Home Assistant tool card. */
export interface HaEntityPill {
	entityId: string;
	name: string;
	state: string;
	domain: string;
	areaName?: string;
	unit?: string;
}

/** Display facts of a Home Assistant tool call (src/ha/tools.ts). Names and states come from Home Assistant: untrusted. */
export interface HaToolInfo {
	kind: "entities" | "history" | "trace" | "control" | "camera" | "config";
	pills?: HaEntityPill[];
	cameraEntityId?: string;
	/** camera: `GET` this with the session; the live JPEG of the camera. */
	cameraUrl?: string;
	/** config: `POST /api/ha/undo/<undoId>` restores the state before the change. */
	undoId?: string;
	targetId?: string;
	summary?: string;
	undone?: boolean;
}
