/** Mock Settings → Home Assistant and Household: the in-browser agent's seeded home, people and save handlers. */
import type { AgentHaSummary, ClientFrame, HaAreaSummary, HaSettingsMeta, HaSettingsValues, HouseholdMeta, HouseholdUserRecord, HouseholdValues, Json, MqttSettingsMeta, MqttSettingsValues, SettingsView, VoiceSettingsMeta, VoiceSettingsValues } from "@jeffi/shared/protocol";

type SaveFrame = Extract<ClientFrame, { type: "settings_save" }>;

const AREAS: HaAreaSummary[] = [
	{ id: "living_room", name: "Living room" },
	{ id: "kitchen", name: "Kitchen" },
	{ id: "bedroom", name: "Bedroom" },
	{ id: "office", name: "Office" },
	{ id: "garage", name: "Garage" },
	{ id: "garden", name: "Garden" },
];

/** The `ha` summary on the mock `hello`. */
export const MOCK_AGENT_HA: AgentHaSummary = { connected: true, locationName: "Maple Home", entityCount: 148, areaCount: AREAS.length };

const MOCK_HA_VALUES: HaSettingsValues = { mode: "auto", url: "" };

function haMeta(values: HaSettingsValues, hasToken: boolean): HaSettingsMeta {
	const off = values.mode === "off";
	return {
		connected: !off,
		source: off ? "none" : values.mode === "external" ? "external" : "supervisor",
		...(off ? {} : { haVersion: "2026.12.1", locationName: "Maple Home" }),
		entityCount: off ? 0 : 148,
		areaCount: off ? 0 : AREAS.length,
		areas: off ? [] : AREAS,
		mobileNotifyServices: off ? [] : ["mobile_app_alex_phone", "mobile_app_robin_iphone"],
		hasToken,
	};
}

export function mockHaView(): SettingsView {
	return { section: "ha", revision: 0, values: { ...MOCK_HA_VALUES } as unknown as Json, defaults: { ...MOCK_HA_VALUES } as unknown as Json, secrets: { token: { set: false } }, meta: haMeta(MOCK_HA_VALUES, false) as unknown as Json };
}

/** The next `ha` view for a save, or the reason it is refused. */
export function saveHaMock(view: SettingsView, frame: SaveFrame): SettingsView | string {
	const v = (frame.values ?? {}) as Partial<HaSettingsValues>;
	const mode = v.mode ?? "auto";
	if (mode !== "auto" && mode !== "external" && mode !== "off") return "the Home Assistant connection is auto, external or off";
	const url = (v.url ?? "").trim();
	if (url !== "" && !/^https?:\/\/\S+$/i.test(url)) return "the Home Assistant URL is not a valid URL";
	if (mode === "external" && url === "") return "external mode needs the Home Assistant URL";
	const secrets = { ...(view.secrets as Record<string, { set: boolean; last4?: string }>) };
	for (const [key, value] of Object.entries(frame.secrets ?? {})) {
		if (key !== "token") return `unknown secret ${key}`;
		if (value === null) secrets[key] = { set: false };
		else if (value !== "") secrets[key] = { set: true, last4: value.slice(-4) };
	}
	if (mode === "external" && !secrets.token?.set) return "external mode needs a long-lived access token";
	const values: HaSettingsValues = { mode, url };
	return { ...view, revision: view.revision + 1, values: values as unknown as Json, secrets, meta: haMeta(values, secrets.token?.set === true) as unknown as Json };
}

function user(userId: number, username: string, displayName: string, patch: Partial<HouseholdUserRecord>): HouseholdUserRecord {
	return { userId, username, displayName, hasPassword: false, role: "member", allowedAreas: [], allowedDomains: [], canLocks: false, canAutomations: false, disabled: false, createdAt: 1_765_000_000_000, updatedAt: 1_765_000_000_000, activeSessions: 0, ...patch };
}

export function mockHouseholdView(): SettingsView {
	const meta: HouseholdMeta = {
		areas: AREAS,
		users: [
			user(1, "admin", "Admin", { role: "admin", hasPassword: true, haUserId: "ha-admin", canLocks: true, canAutomations: true, notifyTarget: "mobile_app_alex_phone", activeSessions: 1 }),
			user(2, "robin", "Robin", { role: "member", haUserId: "ha-robin", allowedAreas: ["living_room", "kitchen", "bedroom"], notifyTarget: "mobile_app_robin_iphone" }),
			user(3, "guest-tablet", "Guest Tablet", { role: "restricted", haUserId: "ha-guest", allowedAreas: ["living_room"] }),
		],
	};
	const values: HouseholdValues = { defaultMemberAreas: ["living_room", "kitchen"] };
	return { section: "household", revision: 0, values: values as unknown as Json, defaults: { defaultMemberAreas: [] } as unknown as Json, meta: meta as unknown as Json };
}

/** `voice`: off until the owner turns it on; `meta` is how far Home Assistant is. */
export function mockVoiceView(values: VoiceSettingsValues = { enabled: false }, meta: VoiceSettingsMeta = { added: false }): SettingsView {
	return { section: "voice", revision: 0, values: values as unknown as Json, defaults: { enabled: false } as unknown as Json, meta: meta as unknown as Json };
}

export function saveVoiceMock(view: SettingsView, frame: SaveFrame): SettingsView | string {
	const { enabled } = (frame.values ?? {}) as Partial<VoiceSettingsValues>;
	if (typeof enabled !== "boolean") return "voice is on or off";
	return { ...view, revision: view.revision + 1, values: { enabled } as unknown as Json };
}

/** `mqtt`: off until the owner turns it on. */
export function mockMqttView(values: MqttSettingsValues = { enabled: false }, meta: MqttSettingsMeta = { topic: "jeffi/3f9a1c0b7d24", held: [], controls: 3, calls: 1 }): SettingsView {
	return { section: "mqtt", revision: 0, values: values as unknown as Json, defaults: { enabled: false } as unknown as Json, meta: meta as unknown as Json };
}

export function saveMqttMock(view: SettingsView, frame: SaveFrame): SettingsView | string {
	const { enabled } = (frame.values ?? {}) as Partial<MqttSettingsValues>;
	if (typeof enabled !== "boolean") return "applets in Home Assistant is on or off";
	return { ...view, revision: view.revision + 1, values: { enabled } as unknown as Json };
}

/** The next `household` view for a save (per-person patches are applied to the users), or the reason it is refused. */
export function saveHouseholdMock(view: SettingsView, frame: SaveFrame): SettingsView | string {
	const v = (frame.values ?? {}) as Partial<HouseholdValues>;
	const defaults = v.defaultMemberAreas ?? [];
	if (!Array.isArray(defaults) || defaults.some((a) => typeof a !== "string" || !/^[a-z0-9_]{1,100}$/.test(a))) return "the default areas must be a list of area ids";
	const meta = view.meta as unknown as HouseholdMeta;
	const users = meta.users.map((u) => ({ ...u }));
	for (const patch of v.users ?? []) {
		const target = users.find((u) => u.userId === patch.userId);
		if (!target) return `no user ${String(patch.userId)}`;
		Object.assign(target, Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)));
		target.updatedAt = Date.now();
	}
	if (!users.some((u) => u.role === "admin" && !u.disabled)) return "there must stay at least one active admin";
	const values: HouseholdValues = { defaultMemberAreas: [...new Set(defaults)] };
	const next: HouseholdMeta = { areas: meta.areas, users };
	return { ...view, revision: view.revision + 1, values: values as unknown as Json, meta: next as unknown as Json };
}
