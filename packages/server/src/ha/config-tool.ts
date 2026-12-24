/**
 * `ha_config`: read or change Home Assistant configuration, one handler per kind of action. A change is planned (what it
 * would write, what it replaces), reserves its undo row (src/ha/undo.ts) before Home Assistant is touched, writes, then
 * records the diff the card turns into a 1-tap Undo. A household member's reach is narrowed here again, whatever the guard decided.
 */
import type { ActorView, Json } from "@jeffi/shared/protocol";
import { redactJson } from "../guard/redact.ts";
import type { HaClient } from "./client.ts";
import { isAreaScoped, mayUseArea, mayUseEntity } from "./scope.ts";
import { CONFIG_ID, type ConfigKind, ENTITY_ID, fence, infoOf, Refusal, type ResultFn, type ToolResult } from "./tool-support.ts";
import { DEVICE_KEY, type HaUndoStore, isObject, REGISTRY_FIELDS } from "./undo.ts";
import { oneLine } from "./view.ts";

export interface ConfigArgs {
	action: "get" | "config_check" | "automation_set" | "automation_delete" | "script_set" | "script_delete" | "scene_set" | "scene_delete" | "entity_update" | "dashboard_set";
	kind?: ConfigKind | "entity" | "dashboard" | undefined;
	target_id?: string | undefined;
	config?: Record<string, unknown> | undefined;
	entity_patch?: Record<string, unknown> | undefined;
}

/** What one `ha_config` call runs with. */
export interface ConfigCall {
	ha: HaClient;
	actor: ActorView | undefined;
	userId: number | undefined;
	conversationId: string;
	undo: HaUndoStore | undefined;
	result: ResultFn;
	/** Refuses an entity the caller's account may not use. */
	may: (entityId: string) => void;
}

/** A change, ready to write: what it replaces, what it writes, and the write. */
interface Plan {
	kind: ConfigKind | "entity_registry" | "dashboard";
	verb: "set" | "delete" | "update";
	id: string;
	before: Json;
	after: Json;
	/** The write; returns what was actually done when it differs from the plan (an area moved to the device). */
	apply: () => Promise<{ before: Json; after: Json } | undefined>;
}

const SCOPED_REFUSAL = "automations, scripts, scenes and config checks run across every area in Home Assistant, so an account limited to some areas or domains may only update and read entities it may use";

/**
 * The entity and the config id of an automation, script or scene named by entity id (`automation.x`) or by config id.
 * A renamed UI automation keeps its numeric config id while its entity id changes, so a bare config id is looked up
 * in the states and the registry before it is assumed to be the entity's object id. Config ids stay verbatim.
 */
export function resolveConfigTarget(ha: HaClient, domain: ConfigKind, raw: string): { entityId: string; configId: string } {
	const text = raw.trim();
	const snapshot = ha.snapshot();
	const prefix = `${domain}.`;
	let entityId: string;
	let configId: string;
	if (text.toLowerCase().startsWith(prefix)) {
		entityId = text.toLowerCase();
		const attributeId = snapshot.states.find((s) => s.entity_id === entityId)?.attributes?.id;
		const uniqueId = snapshot.entities.find((e) => e.entity_id === entityId)?.unique_id;
		configId = typeof attributeId === "string" && attributeId !== "" ? attributeId : typeof uniqueId === "string" && uniqueId !== "" ? uniqueId : entityId.slice(prefix.length);
	} else {
		const byState = snapshot.states.find((s) => s.entity_id.startsWith(prefix) && String(s.attributes?.id ?? "") === text)?.entity_id;
		const claimed = byState ?? snapshot.entities.find((e) => e.entity_id.startsWith(prefix) && String(e.unique_id ?? "") === text)?.entity_id;
		entityId = claimed ?? `${prefix}${text.toLowerCase().replace(/-/g, "_")}`;
		configId = text;
	}
	if (!CONFIG_ID.test(configId) || !ENTITY_ID.test(entityId)) throw new Refusal("target_id must be a config id like hallway_motion (letters, digits, _ or -) or an entity id like automation.hallway_motion");
	return { entityId, configId };
}

/** The stored config of an automation, script or scene; null when there is none (a new id). */
async function readConfig(ha: HaClient, kind: ConfigKind, id: string): Promise<unknown> {
	if (!CONFIG_ID.test(id)) throw new Refusal("target_id must be a config id like hallway_motion");
	return ha.readConfigItem(kind, id);
}

/** The registry fields `entity_update` may change, raw, plus the area the entity actually ends up in. */
function registryView(ha: HaClient, entityId: string): Record<string, unknown> | null {
	const reg = ha.snapshot().entities.find((e) => e.entity_id === entityId);
	if (reg === undefined) return null;
	const raw = Object.fromEntries(REGISTRY_FIELDS.map((field) => [field, reg[field] ?? (field === "aliases" ? [] : null)]));
	return { ...raw, effective_area_id: ha.resolveEntityArea(entityId) ?? null, device_id: reg.device_id ?? null };
}

async function configCheck(c: ConfigCall): Promise<ToolResult> {
	const check = await c.ha.restJson<{ result?: string; errors?: string | null }>("POST", "/config/core/check_config");
	const valid = check.result === "valid";
	const text = valid ? "Configuration is valid." : `Configuration is NOT valid:\n${fence("config", oneLine(check.errors, 1000))}`;
	return c.result(text, infoOf({ kind: "config", summary: `config check: ${valid ? "valid" : "invalid"}` }));
}

async function configGet(c: ConfigCall, args: ConfigArgs, target: string, member: boolean): Promise<ToolResult> {
	const { ha } = c;
	const lower = target.toLowerCase();
	const domain = lower.split(".")[0];
	const kind = args.kind ?? (!target.includes(".") ? "dashboard" : domain === "automation" || domain === "script" || domain === "scene" ? domain : "entity");
	if (member && kind === "dashboard") throw new Refusal("dashboards require admin access");
	if (member && kind === "entity") c.may(lower);
	let current: unknown;
	if (kind === "entity") current = registryView(ha, lower);
	else if (kind === "dashboard") current = await ha.readDashboard(target);
	else {
		const resolved = resolveConfigTarget(ha, kind, target);
		c.may(resolved.entityId);
		current = await readConfig(ha, kind, resolved.configId);
	}
	const body = JSON.stringify(redactJson(current as Json), null, 2);
	return c.result(`${kind} ${oneLine(target, 140)}:\n${fence("config", body)}`, infoOf({ kind: "config", targetId: target }));
}

/** Plan a change of an entity's registry entry. */
async function planEntityUpdate(c: ConfigCall, args: ConfigArgs, id: string, member: boolean, scopedMember: boolean): Promise<Plan> {
	const { ha, actor } = c;
	if (!ENTITY_ID.test(id)) throw new Refusal("target_id must be an entity id");
	if (member) c.may(id);
	const patch = Object.fromEntries(Object.entries(args.entity_patch ?? {}).filter(([, v]) => v !== undefined));
	if (Object.keys(patch).length === 0) throw new Refusal("entity_patch is empty");
	const newArea = patch.area_id;
	if (scopedMember && newArea !== undefined && !(typeof newArea === "string" && mayUseArea(actor!, newArea))) throw new Refusal("this account may only move an entity into an area it may use");
	const known = ha.snapshot().entities;
	const entry = known.find((e) => e.entity_id === id);
	if (entry === undefined) throw new Refusal(`${id} is not in the entity registry`);
	if (member && patch.area_id !== undefined && entry.device_id && known.some((e) => e.device_id === entry.device_id && !mayUseEntity(actor!, ha, e.entity_id))) {
		throw new Refusal(`${id} shares a device with entities this account may not move`);
	}
	// Only the patched keys, with their raw registry values (fresh from Core): never an area inherited from the device.
	const raw = (await ha.getEntityRegistry(id)) ?? {};
	const oldValues = Object.fromEntries(Object.keys(patch).map((k) => [k, raw[k] ?? (k === "aliases" ? [] : null)]));
	return {
		kind: "entity_registry",
		verb: "update",
		id,
		before: oldValues as Json,
		after: patch as Json,
		apply: async () => {
			const done = await ha.updateEntityRegistry(id, patch);
			if (done.device === undefined) return undefined;
			const { area_id: _b, ...entityBefore } = oldValues;
			const { area_id: _a, ...entityAfter } = patch;
			const { deviceId } = done.device;
			return {
				before: { ...entityBefore, [DEVICE_KEY]: { device_id: deviceId, area_id: done.device.before } } as Json,
				after: { ...entityAfter, [DEVICE_KEY]: { device_id: deviceId, area_id: done.device.after } } as Json,
			};
		},
	};
}

/** Plan a dashboard replacement. */
async function planDashboard(c: ConfigCall, args: ConfigArgs, target: string): Promise<Plan> {
	if (!isObject(args.config)) throw new Refusal("config (the dashboard) is required");
	const before = (await c.ha.readDashboard(target)) as Json;
	return { kind: "dashboard", verb: "set", id: target, before, after: args.config as Json, apply: async () => void (await c.ha.saveDashboard(target, args.config)) };
}

/** Plan a set or delete of an automation, script or scene. */
async function planItem(c: ConfigCall, args: ConfigArgs, kind: ConfigKind, verb: "set" | "delete", target: string): Promise<Plan> {
	const { ha } = c;
	const resolved = resolveConfigTarget(ha, kind, target);
	c.may(resolved.entityId);
	const id = resolved.configId;
	const before = (await readConfig(ha, kind, id)) as Json;
	if (verb === "delete") {
		if (before === null) throw new Refusal(`there is no ${kind} ${id} to delete`);
		return { kind, verb, id, before, after: null, apply: async () => void (await ha.deleteConfigItem(kind, id)) };
	}
	if (!isObject(args.config)) throw new Refusal("config is required for a set");
	return { kind, verb, id, before, after: args.config as Json, apply: async () => void (await ha.saveConfigItem(kind, id, args.config)) };
}

/** Reserve the undo row, write, record the diff; a failed write drops the row again. */
async function commit(c: ConfigCall, plan: Plan): Promise<ToolResult> {
	const { ha } = c;
	const { kind, verb, id, before, after } = plan;
	if (c.undo === undefined) throw new Refusal("the undo log is not available");
	const summary = `${kind === "entity_registry" ? "Updated entity" : verb === "delete" ? `Deleted ${kind}` : before === null ? `Created ${kind}` : `Changed ${kind}`} ${id}`;
	// The undo row exists before Home Assistant changes anything; a failed write deletes it again.
	const undoId = c.undo.reserve({ kind, targetId: id, summary, before, after, actorUserId: c.userId, conversationId: c.conversationId });
	let actual: { before: Json; after: Json };
	try {
		actual = (await plan.apply()) ?? { before, after };
	} catch (error) {
		c.undo.discard(undoId);
		throw error;
	}
	const diff = c.undo.finalize(undoId, actual.before, actual.after);
	let reloadError: string | undefined;
	if (kind !== "entity_registry" && kind !== "dashboard") await ha.callService(kind, "reload").catch((e: Error) => void (reloadError = e.message));
	const moved = isObject(actual.after) && isObject(actual.after[DEVICE_KEY]) ? " Home Assistant took the area from the device, so the device (and its other entities) moved; Undo moves it back." : "";
	const head = `${summary}.${moved}${reloadError === undefined ? "" : ` The ${kind} reload failed; run config_check.`} Undo id: ${undoId}. Run config_check to validate.`;
	const tail = `${reloadError === undefined ? "" : `\nReload error:\n${fence("config", reloadError)}`}\nDiff:\n${fence("config", diff)}`;
	return c.result(`${head}${tail}`, { diff, ...infoOf({ kind: "config", undoId, targetId: id, summary }) });
}

/** One `ha_config` call. */
export async function runConfig(c: ConfigCall, args: ConfigArgs): Promise<ToolResult> {
	const { actor } = c;
	const member = actor !== undefined && actor.role !== "admin";
	const scopedMember = member && (isAreaScoped(actor) || actor.allowedDomains.length > 0);
	if (args.action === "config_check") {
		if (scopedMember) throw new Refusal(SCOPED_REFUSAL);
		return configCheck(c);
	}
	const target = (args.target_id ?? "").trim();
	if (target === "") throw new Refusal("target_id is required");
	if (args.action === "get") return configGet(c, args, target, member);
	if (args.action === "entity_update") {
		return commit(c, await planEntityUpdate(c, args, target.toLowerCase(), member, scopedMember));
	}
	if (member && args.action === "dashboard_set") throw new Refusal("dashboards require admin access");
	if (scopedMember) throw new Refusal(SCOPED_REFUSAL);
	if (args.action === "dashboard_set") return commit(c, await planDashboard(c, args, target));
	const [kind, verb] = args.action.split("_") as [ConfigKind, "set" | "delete"];
	return commit(c, await planItem(c, args, kind, verb, target));
}
