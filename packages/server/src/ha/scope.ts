/** Who a run acts for and what that person may see or use in Home Assistant: the one place the tools, the card and the camera route share. */
import type { ActorView } from "@jeffi/shared/protocol";
import type { HaClient } from "./client.ts";
import { Refusal } from "./tool-support.ts";

type Scope = Pick<ActorView, "role" | "allowedAreas" | "allowedDomains">;

const norm = (value: string): string => value.trim().toLowerCase();

/** A restricted person, or anyone an admin limited to areas, sees only entities in those areas. */
export function isAreaScoped(actor: Scope): boolean {
	return actor.role === "restricted" || actor.allowedAreas.length > 0;
}

/** Whether `areaId` is among the person's areas (always, for an unscoped person). */
export function mayUseArea(actor: Scope, areaId: string | undefined): boolean {
	return !isAreaScoped(actor) || (areaId !== undefined && actor.allowedAreas.map(norm).includes(norm(areaId)));
}

/** Whether a service domain is within the person's allowance (an admin, or a person with no domain limit, may use any). */
export function mayUseDomain(actor: Scope, domain: string): boolean {
	return actor.role === "admin" || actor.allowedDomains.length === 0 || actor.allowedDomains.map(norm).includes(norm(domain));
}

/** Whether the entity's domain and area are within the person's allowance. Admins may use everything. */
export function mayUseEntity(actor: Scope, ha: Pick<HaClient, "resolveEntityArea">, entityId: string): boolean {
	if (actor.role === "admin") return true;
	if (!mayUseDomain(actor, entityId.split(".")[0] ?? "")) return false;
	return mayUseArea(actor, ha.resolveEntityArea(entityId));
}

/** A physical voice satellite: confined to its own area like a restricted account, no locks or automations (guard/actor.ts satellitePolicy). */
function satelliteView(areaId: string): ActorView {
	return { userId: 0, username: "voice-satellite", displayName: "Voice satellite", hasPassword: false, role: "restricted", allowedAreas: [areaId], allowedDomains: [], canLocks: false, canAutomations: false };
}

/** Who a run acts for (no actor: the admin, no sandbox); `voice` for a room speaker's run. */
export interface Person {
	actor: ActorView | undefined;
	voice: boolean;
}

/** `account` gives the live account behind a user id. */
export function personOf(run: { userId?: number; satelliteAreaId?: string } | undefined, account: (userId: number) => ActorView | undefined): Person {
	if (run?.satelliteAreaId !== undefined) return { actor: satelliteView(run.satelliteAreaId), voice: true };
	const userId = run?.userId;
	const actor = userId === undefined ? undefined : account(userId);
	if (userId !== undefined && actor === undefined) throw new Refusal("this account no longer exists or is disabled");
	return { actor, voice: false };
}

/** Refuses an entity the person's account may not use, or, by voice, one the owner hid from Assist. */
export function refuseEntity({ actor, voice }: Person, ha: Pick<HaClient, "resolveEntityArea" | "isUnexposed">, entityId: string): void {
	if (actor !== undefined && !mayUseEntity(actor, ha, entityId)) throw new Refusal(`\`${entityId}\` is not available to this account (its area or domain is not allowed).`);
	if (voice && ha.isUnexposed(entityId)) throw new Refusal(`\`${entityId}\` is not exposed to Assist, so voice cannot use it.`);
}
