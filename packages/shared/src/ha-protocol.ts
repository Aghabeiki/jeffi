/** Settings → Home Assistant: the `ha` section's values and the live connection facts its `meta` carries. */

/** auto: the Supervisor proxy inside the add-on; external: `url` + a long-lived token; off: no connection. */
export type HaConnectionMode = "auto" | "external" | "off";

export interface HaSettingsValues {
	mode: HaConnectionMode;
	/** External mode only: the Home Assistant base URL. */
	url: string;
	/** Whether the Assist conversation endpoint (jeffi integration) is on. */
	assistEnabled: boolean;
	/** Physical voice satellites (no Home Assistant user): `room` runs them scoped to their own area; `off` refuses them. Default `room`. */
	satelliteMode?: "room" | "off";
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
	hasAssistToken: boolean;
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
