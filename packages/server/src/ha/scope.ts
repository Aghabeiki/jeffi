/** What a signed-in person may see or use in Home Assistant: the one place the tools and the camera route share. */
import type { ActorView } from "@jeffi/shared/protocol";
import type { HaClient } from "./client.ts";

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
