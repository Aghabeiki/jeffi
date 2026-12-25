/** Pure parts of Settings → Home Assistant and Household: drafts, the values a save sends, dirtiness and the last-admin rule. */
import type { HaSettingsMeta, HaSettingsValues, HouseholdMeta, HouseholdUserRecord, HouseholdValues, SettingsView, UserRole } from "@jeffi/shared/protocol";

export type HaView = SettingsView<HaSettingsValues> & { meta?: HaSettingsMeta };
export type HouseholdView = SettingsView<HouseholdValues> & { meta?: HouseholdMeta };

export interface HaDraft extends HaSettingsValues {
	token: string;
}

export const haDraft = (view: HaView): HaDraft => ({ ...view.values, token: "" });

export const haDirty = (view: HaView, d: HaDraft): boolean => {
	const v = haDraft(view);
	return v.mode !== d.mode || v.url !== d.url || d.token !== "";
};

export function haProblem(view: HaView, d: HaDraft): string | undefined {
	if (d.mode !== "external") return undefined;
	if (d.url.trim() === "") return "External mode needs the Home Assistant URL.";
	if (!/^https?:\/\/\S+$/i.test(d.url.trim())) return "The URL must start with http:// or https://.";
	if (d.token.trim() === "" && view.meta?.hasToken !== true) return "External mode needs a long-lived access token.";
	return undefined;
}

export const haValues = (d: HaDraft): HaSettingsValues => ({ mode: d.mode, url: d.mode === "external" ? d.url.trim() : "" });

/** Only a typed secret is sent; absent keeps the saved one. */
export function haSecrets(d: HaDraft): Record<string, string> {
	return d.mode === "external" && d.token.trim() !== "" ? { token: d.token.trim() } : {};
}

export interface UserDraft {
	role: UserRole;
	allowedAreas: string[];
	allowedDomains: string[];
	canLocks: boolean;
	canAutomations: boolean;
	notifyTarget: string;
	disabled: boolean;
}

export interface HouseholdDraft {
	defaultMemberAreas: string[];
	users: Record<number, UserDraft>;
}

const userDraft = (u: HouseholdUserRecord): UserDraft => ({ role: u.role, allowedAreas: [...u.allowedAreas], allowedDomains: [...u.allowedDomains], canLocks: u.canLocks, canAutomations: u.canAutomations, notifyTarget: u.notifyTarget ?? "", disabled: u.disabled });

export const householdDraft = (view: HouseholdView): HouseholdDraft => ({ defaultMemberAreas: [...view.values.defaultMemberAreas], users: Object.fromEntries((view.meta?.users ?? []).map((u) => [u.userId, userDraft(u)])) });

/** A person's row in the draft; someone who first signed in after the draft was taken starts from their saved record. */
export function userOf(view: HouseholdView, d: HouseholdDraft, userId: number): UserDraft | undefined {
	const saved = d.users[userId];
	if (saved !== undefined) return saved;
	const u = (view.meta?.users ?? []).find((x) => x.userId === userId);
	return u === undefined ? undefined : userDraft(u);
}

/** Change one person's row; a row missing from a (dirty) draft is filled from the view first, never left partial. */
export function patchUserDraft(view: HouseholdView, d: HouseholdDraft, userId: number, p: Partial<UserDraft>): HouseholdDraft {
	const base = userOf(view, d, userId);
	return base === undefined ? d : { ...d, users: { ...d.users, [userId]: { ...base, ...p } } };
}

const sameList = (a: readonly string[] | undefined, b: readonly string[] | undefined) => {
	const [x, y] = [a ?? [], b ?? []];
	return x.length === y.length && x.every((v) => y.includes(v));
};

function userChanged(u: HouseholdUserRecord, d: UserDraft): boolean {
	const o = userDraft(u);
	return o.role !== d.role || !sameList(o.allowedAreas, d.allowedAreas) || !sameList(o.allowedDomains, d.allowedDomains) || o.canLocks !== d.canLocks || o.canAutomations !== d.canAutomations || o.notifyTarget !== d.notifyTarget || o.disabled !== d.disabled;
}

export const householdDirty = (view: HouseholdView, d: HouseholdDraft): boolean => !sameList(view.values.defaultMemberAreas, d.defaultMemberAreas) || (view.meta?.users ?? []).some((u) => d.users[u.userId] !== undefined && userChanged(u, d.users[u.userId]!));

/** Only the people whose row changed are sent. */
export function householdValues(view: HouseholdView, d: HouseholdDraft): HouseholdValues {
	const users = (view.meta?.users ?? []).filter((u) => d.users[u.userId] !== undefined && userChanged(u, d.users[u.userId]!)).map((u) => {
		const x = d.users[u.userId]!;
		return { userId: u.userId, role: x.role, allowedAreas: x.role === "admin" ? [] : x.allowedAreas, allowedDomains: x.role === "admin" ? [] : x.allowedDomains, canLocks: x.role === "admin" ? u.canLocks : x.canLocks, canAutomations: x.role === "admin" ? u.canAutomations : x.canAutomations, notifyTarget: x.notifyTarget, disabled: x.disabled };
	});
	return { defaultMemberAreas: d.defaultMemberAreas, ...(users.length > 0 ? { users } : {}) };
}

/** Whether this person is the only active admin (so cannot be disabled or demoted), judged on the draft. */
export function isSoleAdmin(view: HouseholdView, d: HouseholdDraft, userId: number): boolean {
	const active = activeAdmins(view, d);
	return active.length === 1 && active[0] === userId;
}

function activeAdmins(view: HouseholdView, d: HouseholdDraft): number[] {
	return (view.meta?.users ?? []).filter((u) => {
		const x = userOf(view, d, u.userId);
		return x?.role === "admin" && !x.disabled;
	}).map((u) => u.userId);
}

export function householdProblem(view: HouseholdView, d: HouseholdDraft): string | undefined {
	if ((view.meta?.users ?? []).length > 0 && activeAdmins(view, d).length === 0) return "There must stay at least one active admin.";
	return undefined;
}

/** What an empty room list means for this role (the Guard's rule: restricted people get no rooms by default, members all). */
export function roomsHint(role: UserRole): string {
	return role === "restricted" ? "Pick at least one room — empty means no rooms." : "No rooms picked means all rooms; pick some to limit this person to them.";
}

/** Domains a member can be limited to; none selected means every non-security domain. */
export const HOUSEHOLD_DOMAINS = ["light", "switch", "climate", "fan", "media_player", "scene", "sensor", "camera", "cover", "todo"] as const;

export const toggleIn = (list: string[], id: string): string[] => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
