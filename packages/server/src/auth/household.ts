/**
 * Settings → Household: the one value kept in the `settings` table is the areas a new Home Assistant person starts with
 * (`defaultMemberAreas`). Everything about a person (role, areas, locks, …) lives in `users` (src/auth/store.ts); a save
 * of this section may carry `users` patches, which `prepare` takes off before the row is stored; `planUserPatches`
 * checks the whole batch before anything changes and `onCommit` applies it through `AuthStore.updateUserPolicy`.
 */
import type { HouseholdUserRecord, UserRole, HouseholdValues } from "@jeffi/shared/protocol";
import { defineSection, SettingsError } from "../store/settings.ts";
import { AuthError, checkUserPolicyPatch, RANK, type UserPolicyPatch } from "./store.ts";

export type HouseholdSettings = Omit<HouseholdValues, "users">;

const AREA_ID = /^[a-z0-9_]{1,100}$/;
const MAX_PATCHES = 500;

/**
 * Whether a person sees what the whole home shares: an admin or a whole-home member, never a `restricted` or
 * room-limited account. They may list, read, subscribe to and write in chats shared with the household (such a
 * transcript holds what everyone else's tools read), and they see the sensors of applets.
 */
export function seesWholeHome(actor: { role: UserRole; allowedAreas?: readonly string[] } | undefined): boolean {
	if (actor === undefined) return false;
	return actor.role === "admin" || (actor.role === "member" && actor.allowedAreas !== undefined && actor.allowedAreas.length === 0);
}

/** What a deleted account is called where its past messages show. */
export const FORMER_MEMBER = "former member";

/** The name a household chat shows (and the model hears) for a sender: the account's display name (it falls back to the username), or "former member" when the account is gone. */
export function speakerName(actor: { displayName?: string; username?: string } | undefined): string {
	return actor === undefined ? FORMER_MEMBER : actor.displayName || actor.username || FORMER_MEMBER;
}

/** Every field of one person's patch has its exact type and form: the account store's own check, named for the person. */
function checkPatch(userId: number, patch: UserPolicyPatch): void {
	try {
		checkUserPolicyPatch(patch);
	} catch (error) {
		throw error instanceof AuthError ? new SettingsError(`user ${userId}: ${error.message}`) : error;
	}
}

/**
 * The `users` patches of one Household save, checked as a whole before any is applied (so a batch never half-applies):
 * a list of objects, each naming a different existing person, every field well-formed, and at least one active admin
 * once all of them apply. Ordered so no single step passes through "no admin" or ends sessions before a step that
 * could still fail: promotions and re-enables first, demotions and disables last.
 */
export function planUserPatches(users: readonly HouseholdUserRecord[], raw: unknown): ({ userId: number } & UserPolicyPatch)[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw) || raw.length > MAX_PATCHES) throw new SettingsError("users must be a list");
	const byId = new Map(users.map((u) => [u.userId, u]));
	const patches = new Map<number, { userId: number } & UserPolicyPatch>();
	for (const item of raw as unknown[]) {
		if (item === null || typeof item !== "object" || Array.isArray(item)) throw new SettingsError("every user change must be an object");
		const { userId, ...patch } = item as Record<string, unknown>;
		if (typeof userId !== "number" || !Number.isSafeInteger(userId)) throw new SettingsError("every user change names its userId");
		if (!byId.has(userId)) throw new SettingsError(`user ${userId}: there is no such account`);
		if (patches.has(userId)) throw new SettingsError(`user ${userId} is changed twice in one save`);
		checkPatch(userId, patch as UserPolicyPatch);
		patches.set(userId, { userId, ...(patch as UserPolicyPatch) });
	}
	const activeAdmin = (u: { role: UserRole; disabled: boolean }) => u.role === "admin" && !u.disabled;
	const after = (u: HouseholdUserRecord) => ({ role: patches.get(u.userId)?.role ?? u.role, disabled: patches.get(u.userId)?.disabled ?? u.disabled });
	if (users.some(activeAdmin) && !users.some((u) => activeAdmin(after(u)))) throw new SettingsError("the last active admin cannot be disabled or demoted");
	// A lower role or a disable ends sessions at once: those go last, after every step that could still be refused.
	const lowers = (p: { userId: number }) => {
		const before = byId.get(p.userId)!;
		const next = after(before);
		return (next.disabled && !before.disabled) || RANK[next.role] < RANK[before.role];
	};
	return [...patches.values()].sort((a, b) => Number(lowers(a)) - Number(lowers(b)));
}

export const HOUSEHOLD_SECTION = defineSection<HouseholdSettings>({
	id: "household",
	defaults: () => ({ defaultMemberAreas: [] }),
	parse(raw) {
		const r = (raw ?? {}) as { defaultMemberAreas?: unknown };
		const list = r.defaultMemberAreas ?? [];
		if (!Array.isArray(list) || list.length > 500) throw new SettingsError("the default areas must be a list");
		const areas: string[] = [];
		for (const id of list) {
			if (typeof id !== "string" || !AREA_ID.test(id)) throw new SettingsError(`the default areas: "${String(id).slice(0, 40)}" is not a valid area id`);
			if (!areas.includes(id)) areas.push(id);
		}
		return { defaultMemberAreas: areas };
	},
});
