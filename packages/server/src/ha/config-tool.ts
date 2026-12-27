/**
 * `ha_config`: read or change Home Assistant configuration. A change is planned (read the live item, check the call
 * against it, work out what it writes), reserves its undo row (src/ha/undo.ts) before Home Assistant is touched, writes,
 * then records the diff the card turns into a 1-tap Undo. Read, check and write of one item run under one lock, and all
 * of it is checked again when the call runs after an approval; a change made in Home Assistant in the same instant is
 * very unlikely to slip in between. This file alone knows which items Home Assistant has but cannot be changed here.
 * A household member's reach is narrowed here again, whatever the guard decided.
 */
import { randomBytes } from "node:crypto";
import type { ActorView, ApprovalChange, Json } from "@jeffi/shared/protocol";
import type { SettingsStore } from "../store/settings.ts";
import type { HaClient } from "./client.ts";
import { viewPart } from "./config-view.ts";
import { createDashboard, DASHBOARD_PATH, findDashboard, listDashboards } from "./dashboards.ts";
import { applyEdits, cardChanges, type Change, changesBetween, type Edit, getAt, pointerTokens, refuseMarkers, revisionOf, seenOf, shownDocument, type Views } from "./document.ts";
import { isAreaScoped, mayUseArea, mayUseEntity } from "./scope.ts";
import { CONFIG_ID, type ConfigKind, ENTITY_ID, fence, infoOf, Refusal, type ResultFn, type ToolResult } from "./tool-support.ts";
import { comparable, DEVICE_KEY, type HaUndoKind, type HaUndoStore, isObject, jsonDiff, REGISTRY_FIELDS } from "./undo.ts";
import { oneLine } from "./view.ts";

export interface ConfigArgs {
	action: "get" | "config_check" | "edit" | "automation_set" | "automation_delete" | "script_set" | "script_delete" | "scene_set" | "scene_delete" | "entity_update" | "dashboard_list" | "dashboard_create" | "dashboard_set";
	kind?: ConfigKind | "entity" | "dashboard" | undefined;
	target_id?: string | undefined;
	path?: string | undefined;
	revision?: string | undefined;
	seen?: string | undefined;
	edits?: Edit[] | undefined;
	config?: Record<string, unknown> | undefined;
	entity_patch?: Record<string, unknown> | undefined;
	title?: string | undefined;
	icon?: string | undefined;
}

/** What one `ha_config` call runs with. */
export interface ConfigCall {
	ha: HaClient;
	actor: ActorView | undefined;
	userId: number | undefined;
	conversationId: string;
	undo: HaUndoStore | undefined;
	result: ResultFn;
	/** The redaction every result goes through. */
	redact: (text: string) => string;
	/** Refuses an entity the caller's account may not use. */
	may: (entityId: string) => void;
	/** The install's key for `revision` and `seen`. */
	key: string;
}

type Reader = Pick<ConfigCall, "ha" | "may" | "redact" | "key">;

/** Where the install keeps that key, so that a call that waits for approval still fits after a restart. */
export const ITEM_KEY_SECRET = "ha/item-key";

/** The key, created on first use. */
export function loadOrCreateItemKey(settings: SettingsStore): string {
	const stored = settings.secrets.get(ITEM_KEY_SECRET);
	if (stored !== undefined) return stored;
	const made = randomBytes(32).toString("base64url");
	settings.secrets.set(ITEM_KEY_SECRET, made);
	return made;
}

/** A change, ready to write: what it replaces, what it writes, and the write. */
interface Plan {
	kind: HaUndoKind;
	verb: "set" | "delete" | "update" | "create";
	id: string;
	before: Json;
	after: Json;
	/** The places an edit changes; for a whole replacement they are worked out from before and after. */
	changes?: Change[];
	/** What may be shown of the states those changes are between. */
	views?: Views;
	/** The device an area change may move instead of the entity, and its area before. */
	device?: { id: string; area: string | null };
	/** The write; returns what was actually done when it differs from the plan (an area moved to the device). */
	apply: () => Promise<{ before: Json; after: Json } | undefined>;
}

const SCOPED_REFUSAL = "automations, scripts, scenes and config checks run across every area in Home Assistant, so an account limited to some areas or domains may only update and read entities it may use";
/** The registry platform of what Home Assistant's own integration owns. */
const OWN_PLATFORM: Record<ConfigKind, string> = { automation: "automation", script: "script", scene: "homeassistant" };

/**
 * The entity and the config id of an automation, script or scene named by entity id (`automation.x`) or by config id.
 * A renamed UI automation keeps its numeric config id while its entity id changes, so a bare config id is looked up
 * in the states and the registry before it is assumed to be the entity's object id. Config ids stay verbatim.
 */
export function resolveConfigTarget(ha: Pick<HaClient, "snapshot">, domain: ConfigKind, raw: string): { entityId: string; configId: string } {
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

/**
 * What Home Assistant shows under a target: its own item (`own`), another integration's (`foreign`, a Hue scene), nothing
 * (`new`), or something that does not add up (`unclear`).
 */
export function configItem(ha: Pick<HaClient, "snapshot">, kind: ConfigKind, target: string): { entityId: string; configId: string; is: "own" | "foreign" | "unclear" | "new" } {
	const { entityId, configId } = resolveConfigTarget(ha, kind, target);
	const snapshot = ha.snapshot();
	const claimants = new Set([
		...snapshot.states.filter((s) => s.entity_id.startsWith(`${kind}.`) && String(s.attributes?.id ?? "") === configId).map((s) => s.entity_id),
		...snapshot.entities.filter((e) => e.entity_id.startsWith(`${kind}.`) && e.unique_id === configId).map((e) => e.entity_id),
	]);
	if (claimants.size === 1 && claimants.has(entityId)) {
		const own = snapshot.entities.find((e) => e.entity_id === entityId)?.platform === OWN_PLATFORM[kind];
		return { entityId, configId, is: own ? "own" : "foreign" };
	}
	const taken = snapshot.states.some((s) => s.entity_id === entityId) || snapshot.entities.some((e) => e.entity_id === entityId);
	return { entityId, configId, is: claimants.size === 0 && !taken ? "new" : "unclear" };
}

/** What a `get` or an `edit` is about when no kind is given: the domain of the target, a bare name being a dashboard. */
export function configKind(args: Pick<ConfigArgs, "kind">, target: string): ConfigKind | "entity" | "dashboard" {
	const domain = target.toLowerCase().split(".")[0];
	return args.kind ?? (!target.includes(".") ? "dashboard" : domain === "automation" || domain === "script" || domain === "scene" ? domain : "entity");
}

const storedElsewhere = (kind: ConfigKind, id: string) =>
	`${kind} ${id} is known to Home Assistant but has no stored configuration (it is defined in YAML, a package or another integration), so it cannot be changed here: saving would create a second one`;

/** The stored config of an automation, script or scene; null when there is none. */
async function readItem(reader: Reader, kind: ConfigKind, target: string): Promise<{ id: string; live: Json; known: boolean }> {
	const item = configItem(reader.ha, kind, target);
	reader.may(item.entityId);
	const live = (await reader.ha.readConfigItem(kind, item.configId)) as Json;
	return { id: item.configId, live, known: live === null && item.is !== "new" };
}

/** A dashboard that may be written: its contents, or null when it has none stored yet. */
async function readWritableDashboard(ha: HaClient, target: string): Promise<Json> {
	if ((await findDashboard(ha, target))?.mode === "yaml") throw new Refusal(`the dashboard ${target} is defined in YAML, so it cannot be written here: edit its YAML file`);
	return (await ha.readDashboard(target)) as Json;
}

const dashboardPlan = (ha: HaClient, id: string, before: Json, after: Json): Plan =>
	({ kind: "dashboard", verb: "set", id, before, after, apply: async () => void (await ha.saveDashboard(id, after)) });

const itemPlan = (ha: HaClient, kind: ConfigKind, id: string, before: Json, after: Json): Plan =>
	({ kind, verb: "set", id, before, after, apply: async () => void (await ha.saveConfigItem(kind, id, after)) });

const stale = (key: string, revision: string | undefined, live: Json) => {
	if (revision !== revisionOf(key, live)) throw new Refusal("the item has changed since you read it, or the revision is not its revision: get it again and redo the change on what is there now");
};

/** A whole replacement, or the creation of a new item. */
async function planSet(reader: Reader, args: ConfigArgs, kind: ConfigKind | "dashboard", target: string): Promise<Plan> {
	const { ha } = reader;
	const config = args.config;
	if (!isObject(config)) throw new Refusal(kind === "dashboard" ? "config (the dashboard) is required" : "config is required for a set");
	const read = kind === "dashboard" ? { id: target, live: await readWritableDashboard(ha, target), known: false } : await readItem(reader, kind, target);
	const { id, live } = read;
	if (kind !== "dashboard") {
		if (read.known) throw new Refusal(storedElsewhere(kind, id));
		if (config.id !== undefined && String(config.id) !== id) throw new Refusal(`config.id is \`${oneLine(config.id, 140)}\` but the target is ${id}; leave id out`);
	}
	if (live === null) {
		if (args.revision !== undefined || args.seen !== undefined) throw new Refusal(`${kind} ${id} has no stored configuration any more; leave revision and seen out to create it`);
	} else {
		if (args.revision === undefined || args.seen === undefined) throw new Refusal(`${kind} ${id} exists. To change parts of it use action edit. Replacing all of it needs the revision and seen that get returns for the whole item.`);
		stale(reader.key, args.revision, live);
		if (args.seen !== seenOf(reader.key, "", live)) throw new Refusal("seen is not that of the whole item as it is now: replacing everything needs a get that showed all of it; use action edit to change parts");
	}
	refuseMarkers(config, live ?? undefined);
	// Core keeps `id` in a stored automation or scene: leaving it out is no change.
	const kept = kind !== "dashboard" && isObject(live) && live.id !== undefined && config.id === undefined ? { id: live.id, ...config } : config;
	if (live !== null && comparable(kind, live) === comparable(kind, kept)) throw new Refusal(`this changes nothing: ${kind} ${id} already is as given`);
	return kind === "dashboard" ? dashboardPlan(ha, id, live, kept as Json) : itemPlan(ha, kind, id, live, kept as Json);
}

async function planEdit(reader: Reader, args: ConfigArgs, target: string): Promise<Plan> {
	const { ha } = reader;
	const kind = configKind(args, target);
	if (kind === "entity") throw new Refusal("edit changes automations, scripts, scenes and dashboards; use entity_update for an entity");
	if (args.revision === undefined || args.edits === undefined) throw new Refusal("edit needs the revision that get returned, and edits");
	const read = kind === "dashboard" ? { id: target, live: await readWritableDashboard(ha, target), known: false } : await readItem(reader, kind, target);
	const { id, live } = read;
	if (live === null) throw new Refusal(read.known ? storedElsewhere(kind as ConfigKind, id) : `${kind} ${id} has no stored configuration to edit; create it with ${kind}_set`);
	stale(reader.key, args.revision, live);
	const { item, changes, views } = applyEdits(live, args.edits, reader.redact, reader.key);
	if (!isObject(item)) throw new Refusal("the result of the edits is not an object");
	if (kind === "dashboard") return { ...dashboardPlan(ha, id, live, item as Json), changes, views };
	if (item.id !== (isObject(live) ? live.id : undefined)) throw new Refusal("the id of an item is not changed, added or removed");
	return { ...itemPlan(ha, kind, id, live, item as Json), changes, views };
}

async function planDelete(reader: Reader, kind: ConfigKind, target: string): Promise<Plan> {
	const { id, live, known } = await readItem(reader, kind, target);
	if (live === null) throw new Refusal(known ? storedElsewhere(kind, id) : `there is no ${kind} ${id} to delete`);
	return { kind, verb: "delete", id, before: live, after: null, apply: async () => void (await reader.ha.deleteConfigItem(kind, id)) };
}

async function planDashboardCreate(reader: Reader, args: ConfigArgs, target: string): Promise<Plan> {
	const { ha } = reader;
	const title = args.title?.trim() ?? "";
	if (!DASHBOARD_PATH.test(target)) throw new Refusal("the url path of a new dashboard is lower-case letters, digits and _, with at least one hyphen, like home-energy");
	if (title === "" || title.length > 100) throw new Refusal("title is required (at most 100 characters)");
	if (args.icon !== undefined && !/^[a-z0-9_-]+:[a-z0-9_-]+$/.test(args.icon)) throw new Refusal("icon looks like mdi:home");
	if ((await findDashboard(ha, target)) !== undefined) throw new Refusal(`there is already a dashboard ${target}`);
	const entry = { url_path: target, title, ...(args.icon === undefined ? {} : { icon: args.icon }) };
	refuseMarkers(entry, undefined);
	return { kind: "dashboard_entry", verb: "create", id: target, before: null, after: entry, apply: async () => void (await createDashboard(ha, entry)) };
}

/** Plans a change of stored configuration (not of the entity registry): every check, and no write. */
function planChange(reader: Reader, args: ConfigArgs, target: string): Promise<Plan> {
	if (args.action === "edit") return planEdit(reader, args, target);
	if (args.action === "dashboard_set") return planSet(reader, args, "dashboard", target);
	if (args.action === "dashboard_create") return planDashboardCreate(reader, args, target);
	const [kind, verb] = args.action.split("_") as [ConfigKind, "set" | "delete"];
	return verb === "delete" ? planDelete(reader, kind, target) : planSet(reader, args, kind, target);
}

const isMember = (actor: ActorView | undefined): actor is ActorView => actor !== undefined && actor.role !== "admin";
const isScopedMember = (actor: ActorView | undefined): boolean => isMember(actor) && (isAreaScoped(actor) || actor.allowedDomains.length > 0);

/** What a household member's account may not change at all, whatever the guard decided. */
function refuseForAccount(actor: ActorView | undefined, action: ConfigArgs["action"]): void {
	if (isMember(actor) && (action === "dashboard_set" || action === "dashboard_create")) throw new Refusal("dashboards require admin access");
	if (isMember(actor) && action === "edit") throw new Refusal("edit requires admin access");
	if (isScopedMember(actor) && action !== "entity_update") throw new Refusal(SCOPED_REFUSAL);
}

/**
 * What an approval card needs to know before it asks: the reason to refuse instead (also when the item cannot be read),
 * or the changes of an existing item. Empty for calls that read or change the registry, and for an account the tool
 * refuses: its card must show nothing of the item, not even why.
 */
export async function previewConfigChange(ha: HaClient, args: ConfigArgs, person: Pick<ConfigCall, "actor" | "may" | "redact" | "key">): Promise<{ refuse?: string; changes?: ApprovalChange[] }> {
	const target = args.target_id?.trim() ?? "";
	if (target === "" || ["get", "config_check", "dashboard_list", "entity_update"].includes(args.action)) return {};
	// True while the account is asked: a refusal then is about who asks, and the tool gives it.
	let asking = true;
	try {
		refuseForAccount(person.actor, args.action);
		asking = false;
		if (!ha.status().connected) throw new Error("it is not connected");
		const may = (entityId: string) => {
			asking = true;
			person.may(entityId);
			asking = false;
		};
		const plan = await planChange({ ha, may, redact: person.redact, key: person.key }, args, target);
		if (plan.verb !== "set" || plan.before === null) return {};
		return { changes: cardChanges(plan.changes ?? changesBetween(plan.before, plan.after), person.redact, plan.views) };
	} catch (error) {
		if (asking) return {};
		// Nothing is asked about an item that cannot be read: the card could not say what changes.
		return { refuse: error instanceof Refusal ? `Failed: ${error.message}` : `Failed: it could not be read from Home Assistant, so nothing was asked or changed (${oneLine((error as Error).message, 200)})` };
	}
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

async function dashboardList(c: ConfigCall): Promise<ToolResult> {
	const lines = (await listDashboards(c.ha)).map((d) => `${d.urlPath}${d.isDefault ? " (the default)" : ""} | ${oneLine(d.title, 80)} | ${d.mode === "yaml" ? "YAML (read only)" : "storage"}`);
	return c.result(`${lines.length} dashboards (url path | title | stored as):\n${fence("config", lines.join("\n"))}`, infoOf({ kind: "config", summary: "dashboards" }));
}

async function configGet(c: ConfigCall, args: ConfigArgs, target: string, member: boolean): Promise<ToolResult> {
	const { ha } = c;
	const lower = target.toLowerCase();
	const kind = configKind(args, target);
	if (member && kind === "dashboard") throw new Refusal("dashboards require admin access");
	if (member && kind === "entity") c.may(lower);
	let current: unknown;
	let note = "";
	if (kind === "entity") current = registryView(ha, lower);
	else if (kind === "dashboard") current = await ha.readDashboard(target);
	else {
		const read = await readItem(c, kind, target);
		current = read.live;
		if (read.known) note = `\n${storedElsewhere(kind, read.id)}.`;
	}
	const tokens = pointerTokens(args.path ?? "");
	if (getAt(current, tokens) === undefined) throw new Refusal("there is nothing at that path; get the item without a path, or a part above it");
	const view = viewPart({ title: `${kind} ${oneLine(target, 140)}`, revision: revisionOf(c.key, current), tokens, item: current, redact: c.redact, key: c.key });
	return c.result(`${view}${note}`, infoOf({ kind: "config", targetId: target }));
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
	refuseMarkers(patch, raw);
	const device = patch.area_id === undefined || !entry.device_id ? undefined : { id: entry.device_id, area: ha.snapshot().devices.find((d) => d.id === entry.device_id)?.area_id ?? null };
	const oldValues = Object.fromEntries(Object.keys(patch).map((k) => [k, raw[k] ?? (k === "aliases" ? [] : null)]));
	return {
		kind: "entity_registry",
		verb: "update",
		id,
		before: oldValues as Json,
		after: patch as Json,
		...(device === undefined ? {} : { device }),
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

/** Home Assistant said no: it refused the command, or answered the request with a client error. */
const refused = (error: unknown): boolean => (error as { remote?: boolean }).remote === true || /answered 4\d\d/.test((error as Error).message);

/**
 * The write. When it ends without a plain refusal (timeout, lost connection, a server error) the item is read again: as
 * wanted, the change stands; as before, it failed and leaves no undo row; otherwise the row stays and the result is unknown.
 */
async function write(c: ConfigCall, undo: HaUndoStore, undoId: string, plan: Plan): Promise<{ before: Json; after: Json }> {
	try {
		return (await plan.apply()) ?? plan;
	} catch (error) {
		// A refusal changes nothing, unless it is of the second of two writes: the device may have moved already.
		const outcome = refused(error) && plan.device === undefined ? "before" : await undo.outcome(undoId, c.ha, plan.device);
		if (outcome === "wanted") return plan;
		if (outcome === "before") {
			undo.discard(undoId);
			if (refused(error)) throw error;
			throw new Refusal(`the save failed and nothing changed: ${plan.id} is as it was before (${(error as Error).message})`);
		}
		throw new Refusal(`the result is UNKNOWN: the save of ${plan.id} got no clear answer (${(error as Error).message}), and it could not be read back as either the old or the new version. Do not repeat the change; get it and check what is there.`);
	}
}

/**
 * What the answer to a change says about the next one. The new revision is given only for an item that reads back as what
 * was written: anything else is a version nobody has read.
 */
async function nextRevision({ ha, key }: ConfigCall, { kind, verb, id }: Plan, written: Json): Promise<string> {
	if (verb === "delete" || (kind !== "automation" && kind !== "script" && kind !== "scene" && kind !== "dashboard")) return "";
	let live: unknown;
	try {
		live = kind === "dashboard" ? await ha.readDashboard(id) : await ha.readConfigItem(kind, id);
	} catch {
		return ""; // The change is saved; the next get gives the revision.
	}
	if (comparable(kind, live) === comparable(kind, written)) return ` New revision: ${revisionOf(key, live)}.`;
	return " The item in Home Assistant is now different from what was written: get it again before you change it.";
}

/** Reserve the undo row, write, record the diff. */
async function commit(c: ConfigCall, undo: HaUndoStore, plan: Plan): Promise<ToolResult> {
	const { ha } = c;
	const { kind, verb, id, before, after } = plan;
	const word = kind === "dashboard_entry" ? "dashboard" : kind;
	const summary = `${kind === "entity_registry" ? "Updated entity" : verb === "delete" ? `Deleted ${word}` : before === null ? `Created ${word}` : `Changed ${word}`} ${id}`;
	// The undo row exists before Home Assistant changes anything.
	const undoId = undo.reserve({ kind, targetId: id, summary, before, after, actorUserId: c.userId, conversationId: c.conversationId });
	const actual = await write(c, undo, undoId, plan);
	undo.finalize(undoId, actual.before, actual.after);
	// The diff is a view of the item too.
	const view = (item: Json) => (item === null ? null : (shownDocument(item, c.redact) as Json));
	const diff = jsonDiff(view(actual.before), view(actual.after));
	const next = await nextRevision(c, plan, actual.after);
	let reloadError: string | undefined;
	if (kind === "automation" || kind === "script" || kind === "scene") await ha.callService(kind, "reload").catch((e: Error) => void (reloadError = e.message));
	const moved = isObject(actual.after) && isObject(actual.after[DEVICE_KEY]) ? " Home Assistant took the area from the device, so the device (and its other entities) moved; Undo moves it back." : "";
	const head = `${summary}.${moved}${reloadError === undefined ? "" : ` The ${kind} reload failed; run config_check.`} Undo id: ${undoId}.${next} Run config_check to validate.`;
	const tail = `${reloadError === undefined ? "" : `\nReload error:\n${fence("config", reloadError)}`}\nDiff:\n${fence("config", diff)}`;
	return c.result(`${head}${tail}`, { diff, ...infoOf({ kind: "config", undoId, targetId: id, summary }) });
}

/** One `ha_config` call. */
export async function runConfig(c: ConfigCall, args: ConfigArgs): Promise<ToolResult> {
	const { actor, undo } = c;
	const member = isMember(actor);
	const scopedMember = isScopedMember(actor);
	if (args.action === "config_check") {
		if (scopedMember) throw new Refusal(SCOPED_REFUSAL);
		return configCheck(c);
	}
	if (member && args.action === "dashboard_list") throw new Refusal("dashboards require admin access");
	if (args.action === "dashboard_list") return dashboardList(c);
	const target = (args.target_id ?? "").trim();
	if (target === "") throw new Refusal("target_id is required");
	if (args.action === "get") return configGet(c, args, target, member);
	refuseForAccount(actor, args.action);
	if (undo === undefined) throw new Refusal("the undo log is not available");
	if (args.action === "entity_update") {
		const id = target.toLowerCase();
		return undo.locked("entity_registry", id, async () => commit(c, undo, await planEntityUpdate(c, args, id, member, scopedMember)));
	}
	const kind = args.action === "edit" ? configKind(args, target) : (args.action.split("_")[0] as ConfigKind | "dashboard");
	const id = kind === "dashboard" || kind === "entity" ? target : resolveConfigTarget(c.ha, kind, target).configId;
	return undo.locked(kind === "entity" ? "entity_registry" : kind, id, async () => commit(c, undo, await planChange(c, args, target)));
}
