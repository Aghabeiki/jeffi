// The actor sandbox: what a signed-in household person's calls may touch. Pure: the live account and the Home Assistant
// registry arrive as lookups the runtime sets (guard/types.ts); nothing here imports auth or ha.
import type { GuardVerdict, Json } from "@jeffi/shared/protocol";
import type { ActorGuardPolicy, GuardInput, HaEntityGuardInfo } from "./types.ts";

export interface ActorLookups {
	actor: ((userId: number) => ActorGuardPolicy | undefined) | undefined;
	entity: ((entityId: string) => HaEntityGuardInfo | undefined) | undefined;
	/** Whether a tool belongs to an MCP server each person signs in to themselves (OAuth); undefined: none do. */
	oauthMcpTool?: ((tool: string) => boolean) | undefined;
	/** Whether a tool belongs to an MCP server an admin opened to household chats; undefined: none is. */
	householdMcpTool?: ((tool: string) => boolean) | undefined;
}

/** Tools every account that is not `restricted` may call besides the Home Assistant ones: reading a cut-off MCP result, and finding a deferred tool. */
const MEMBER_MCP_HELPERS: readonly string[] = ["mcp_output_read", "tool_search"];

/** The tools a non-admin may call; `ha_trace` and `ha_config` only with `canAutomations`. */
export const MEMBER_HA_TOOLS: readonly string[] = ["ha_entities", "ha_history", "ha_control", "ha_camera_snapshot"];
export const MEMBER_AUTOMATION_TOOLS: readonly string[] = ["ha_trace", "ha_config"];

const SECURITY_DOMAINS: ReadonlySet<string> = new Set(["lock", "alarm_control_panel"]);
const SECURITY_COVER_CLASSES: ReadonlySet<string> = new Set(["garage", "door", "gate", "damper"]);
/** Service domains only an admin may call: they run shell, Python, REST or MQTT commands, or touch the supervisor, recorder, backups, logs or updates. */
const ADMIN_SERVICE_DOMAINS: ReadonlySet<string> = new Set(["hassio", "shell_command", "python_script", "command_line", "rest_command", "recorder", "backup", "system_log", "persistent_notification", "mqtt", "update"]);
/** The `homeassistant.*` services a non-admin may call, on named entities only (never stop, restart, check_config, reload_*, …). */
const HOMEASSISTANT_ENTITY_SERVICES: ReadonlySet<string> = new Set(["turn_on", "turn_off", "toggle"]);
/** Services that switch automations on or off, or reload them: a non-admin needs `canAutomations`. */
const AUTOMATION_SWITCH_SERVICES: ReadonlySet<string> = new Set(["turn_on", "turn_off", "toggle", "reload"]);
/**
 * Services that run other actions (a script, a scene, an automation's actions, a button's press), the only ones a non-admin
 * may call in these domains: the effect is whatever the runner does, so `script.<name>`, `scene.apply` and the like are refused.
 */
const RUNNER_SERVICES: Readonly<Record<string, ReadonlySet<string>>> = {
	script: new Set(["turn_on", "turn_off", "toggle"]),
	scene: new Set(["turn_on"]),
	automation: new Set(["trigger"]),
	button: new Set(["press"]),
	input_button: new Set(["press"]),
};
const POWER_SERVICES = ["turn_on", "turn_off", "toggle"];
/**
 * The services a room speaker calls in its own room without being asked: each switches or sets the named device itself.
 * None takes an area, another entity, a file, an address or a raw command (`vacuum.clean_area`, `vacuum.send_command`,
 * `media_player.join`, `media_player.play_media`).
 */
const ROOM_SWITCH_SERVICES: Readonly<Record<string, ReadonlySet<string>>> = {
	light: new Set(POWER_SERVICES),
	switch: new Set(POWER_SERVICES),
	fan: new Set([...POWER_SERVICES, "set_percentage", "set_preset_mode", "set_direction", "oscillate", "increase_speed", "decrease_speed"]),
	climate: new Set([...POWER_SERVICES, "set_temperature", "set_humidity", "set_hvac_mode", "set_preset_mode", "set_fan_mode", "set_swing_mode", "set_swing_horizontal_mode"]),
	humidifier: new Set([...POWER_SERVICES, "set_humidity", "set_mode"]),
	media_player: new Set([...POWER_SERVICES, "volume_up", "volume_down", "volume_set", "volume_mute", "media_play", "media_pause", "media_play_pause", "media_stop", "media_next_track", "media_previous_track", "media_seek", "select_source", "select_sound_mode", "shuffle_set", "repeat_set"]),
	vacuum: new Set(["start", "stop", "pause", "return_to_base", "locate", "clean_spot", "set_fan_speed"]),
	cover: new Set(["open_cover", "close_cover", "stop_cover", "toggle", "set_cover_position", "open_cover_tilt", "close_cover_tilt", "stop_cover_tilt", "toggle_cover_tilt", "set_cover_tilt_position"]),
};
const UNSUPPORTED_KEYS: readonly string[] = ["device_id", "floor_id", "label_id"];
const DOMAIN_PATTERN = /^[a-z_][a-z0-9_]*$/;
const ENTITY_PATTERN = /^[a-z_][a-z0-9_]*\.[a-z0-9_]+$/;
const DELETE_WORDS: ReadonlySet<string> = new Set(["delete", "remove"]);
const DELETE_ACTION = /(^|_)(delete|remove)$/;
const READ_CONFIG_ACTIONS: ReadonlySet<string> = new Set(["config_check", "get", "dashboard_list"]);
/** The only `ha_config` actions a household member may use (dashboards are refused before this); a new one is refused. */
const MEMBER_CONFIG_ACTIONS: ReadonlySet<string> = new Set(["get", "config_check", "automation_set", "automation_delete", "script_set", "script_delete", "scene_set", "scene_delete", "entity_update"]);

/** The synthetic account of a physical voice satellite: restricted to its own area, no locks, no automations. userId 0 is no real account. */
export function satellitePolicy(areaId: string): ActorGuardPolicy {
	return { userId: 0, role: "restricted", allowedAreas: [areaId], allowedDomains: [], canLocks: false, canAutomations: false };
}

const deny = (rule: string, reason: string, hint?: string): GuardVerdict => ({ action: "deny", class: "unknown", rule, reason, ...(hint === undefined ? {} : { hint }) });

const norm = (value: string): string => value.trim().toLowerCase();

/** Strings in a value (a string may list several ids, comma-separated, as Home Assistant accepts), trimmed and lower-cased. */
function strings(value: Json | undefined): string[] {
	const raw = typeof value === "string" ? [value] : Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
	return raw.flatMap((v) => v.split(",")).map(norm).filter((v) => v !== "");
}

function objectOf(value: Json | undefined): { [key: string]: Json } | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

interface ReferencedTargets {
	entities: string[];
	areas: string[];
	/** The `domain` argument, or the domain of a dotted `service`; undefined when neither names one. */
	domain: string | undefined;
	/** The service name without its domain (`turn_on` of `light.turn_on`); undefined without `service`. */
	service: string | undefined;
	/** A domain or service that is malformed, or a `domain` and a dotted `service` that disagree. */
	domainConflict: boolean;
	/** `device_id`, `floor_id`, `label_id` anywhere, or a `target` key other than `entity_id` and `area_id`. */
	unsupportedTarget: boolean;
}

/** Every entity and area a call names, in its top-level arguments and in `target`, normalized. */
function referencedTargets(args: Json): ReferencedTargets {
	const top = objectOf(args) ?? {};
	const rawTarget = top.target;
	const target = objectOf(rawTarget) ?? {};
	const unsupportedTarget =
		UNSUPPORTED_KEYS.some((k) => k in top || k in target) ||
		(rawTarget !== undefined && rawTarget !== null && objectOf(rawTarget) === undefined) ||
		Object.keys(target).some((k) => k !== "entity_id" && k !== "area_id");
	const read = serviceOf(args);
	const { prefix } = read;
	const domain = read.domain || prefix || undefined;
	const domainConflict =
		(typeof top.domain === "string" && !DOMAIN_PATTERN.test(read.domain)) ||
		(prefix !== undefined && (!DOMAIN_PATTERN.test(prefix) || prefix !== read.domain));
	return {
		entities: [...strings(top.entity_id), ...strings(top.entity_ids), ...strings(target.entity_id)],
		areas: [...strings(top.area_id), ...strings(top.area_ids), ...strings(target.area_id), ...strings(top.area)],
		domain,
		service: typeof top.service === "string" ? read.name : undefined,
		domainConflict,
		unsupportedTarget,
	};
}

const domainOf = (entityId: string): string => entityId.split(".")[0] ?? "";

/**
 * A lock, an alarm, or a cover of class garage, door, gate or damper is a security target; so is a cover the registry does
 * not know (fail closed). A known cover with no class, or a blind, curtain, shade, shutter, awning or window, is not.
 */
function isSecurityTarget(entityId: string, lookup: ActorLookups["entity"]): boolean {
	const d = domainOf(entityId);
	if (SECURITY_DOMAINS.has(d)) return true;
	if (d !== "cover") return false;
	const info = lookup?.(entityId);
	if (info === undefined) return true;
	return info.deviceClass !== undefined && SECURITY_COVER_CLASSES.has(norm(info.deviceClass));
}

/**
 * Whether an `ha_control` call can reach a lock, an alarm or a garage/door/gate cover: by security domain, by any named
 * entity (a `homeassistant.*` call too), or by area through a service that can move covers (a blind named next to an
 * area is still an area call). A bare `cover` call with no entity names every cover.
 */
function isSecurityHaControl(targets: Pick<ReferencedTargets, "entities" | "areas" | "domain">, lookup: ActorLookups["entity"]): boolean {
	const { entities, areas, domain } = targets;
	if (domain !== undefined && SECURITY_DOMAINS.has(domain)) return true;
	if (entities.some((id) => isSecurityTarget(id, lookup))) return true;
	if (domain === "cover" && entities.length === 0) return true;
	return areas.length > 0 && (domain === "cover" || domain === "homeassistant" || domain === undefined);
}

/**
 * Whether an `ha_control` call that `checkActor` neither refused nor elevated only switches devices of the speaker's room:
 * a room speaker's, with a service listed above for the device's domain or `homeassistant.*`, a cover only with a device
 * class (one without may be a garage door). No listed service takes an entity in `data`, and the tool refuses targets there.
 */
export function isRoomSwitch(input: GuardInput, lookup: ActorLookups["entity"]): boolean {
	if (input.tool !== "ha_control" || input.satelliteAreaId === undefined) return false;
	const { entities, domain = "", service = "" } = referencedTargets(input.arguments);
	const listed = (kind: string) => ROOM_SWITCH_SERVICES[kind]?.has(service) === true;
	// An area call acts on the entities of its domain only (ha/tools.ts).
	if (entities.length === 0) return listed(domain);
	return entities.every((id) => {
		const kind = domainOf(id);
		const switches = domain === kind ? listed(kind) : domain === "homeassistant" && kind in ROOM_SWITCH_SERVICES && HOMEASSISTANT_ENTITY_SERVICES.has(service);
		return switches && (kind !== "cover" || Boolean(lookup?.(id)?.deviceClass));
	});
}

/**
 * The domain and service an `ha_control` call names (`service` may be dotted), trimmed and lower-cased: the one reading of
 * the two, for the guard and the tool. The name is all after the first dot, so a second dot is no service name. Dots
 * before it all are read over, so that such a call is judged by what it names; the tool refuses it.
 */
export function serviceOf(args: Json): { domain: string; name: string; prefix: string | undefined } {
	const top = objectOf(args) ?? {};
	const service = typeof top.service === "string" ? norm(top.service).replace(/^[.\s]+/, "") : "";
	const dot = service.indexOf(".");
	const prefix = dot < 0 ? undefined : norm(service.slice(0, dot));
	const name = norm(service.slice(dot + 1));
	return { domain: typeof top.domain === "string" ? norm(top.domain) : (prefix ?? ""), name, prefix };
}

/**
 * The `notify` service an `ha_control` call sends a notification with; undefined for any other call, `notify.send_message`
 * included (it goes to a notify entity like a device call). The guard and the tool both decide by this.
 */
export function notifyService(args: Json): string | undefined {
	const { domain, name, prefix } = serviceOf(args);
	// Either place may say `notify`: a call where they differ is refused as the notification it may be.
	return (domain === "notify" || prefix === "notify") && name !== "send_message" ? name : undefined;
}

/** A write to `ha_config` that deletes. */
function deletes(args: Json): boolean {
	const top = objectOf(args) ?? {};
	if (top.delete === true || top.remove === true) return true;
	if (Array.isArray(top.edits) && top.edits.some((e) => objectOf(e)?.op === "remove")) return true;
	return ["action", "operation", "method", "mode"].some((k) => typeof top[k] === "string" && (DELETE_WORDS.has(norm(top[k] as string)) || DELETE_ACTION.test(norm(top[k] as string))));
}

/**
 * The class of an `ha_control` or `ha_config` call, whatever the tool's label says; undefined for other tools or the
 * label's own class. Locks, alarms and garage/door/gate/damper covers (a cover named by area or unregistered too) and
 * config deletes are `destructive` for everyone, an admin included: asked per call, never on a standing grant.
 */
export function haCallClass(tool: string, args: Json, lookup: ActorLookups["entity"]): "read" | "destructive" | undefined {
	if (tool === "ha_config") {
		const top = objectOf(args) ?? {};
		const action = typeof top.action === "string" ? norm(top.action) : "";
		if (READ_CONFIG_ACTIONS.has(action)) return "read";
		return deletes(args) ? "destructive" : undefined;
	}
	if (tool !== "ha_control") return undefined;
	return isSecurityHaControl(referencedTargets(args), lookup) ? "destructive" : undefined;
}

const SCOPED_CONFIG_ACTIONS: ReadonlySet<string> = new Set(["automation_set", "automation_delete", "script_set", "script_delete", "scene_set", "scene_delete", "config_check"]);

/** Fields that hold a service, a service's domain, or a trigger/platform type (`platform: mqtt`, `trigger: mqtt`). */
const SERVICE_FIELDS: ReadonlySet<string> = new Set(["domain", "service", "service_template", "action", "platform", "trigger"]);
const SERVICE_REFERENCES = /\b([a-z0-9_]+)\.[a-z0-9_]+\b/g;

function holdsAdminReference(text: string): boolean {
	return [...norm(text).matchAll(SERVICE_REFERENCES)].some((m) => ADMIN_SERVICE_DOMAINS.has(m[1]!));
}

/**
 * Whether a config payload calls a service of an admin-only domain, judged by position. Every string and key is scanned
 * for a `domain.service` token (an `entity_id: "light.a, update.core"` list, a multi-line string), and a `domain`,
 * `service`, `service_template`, `action`, `platform` or `trigger` field may hold the bare domain. The words "update" or
 * "backup" in an automation's name or description are only text: a token needs its dot.
 */
function namesAdminService(args: Json): boolean {
	const walk = (node: Json, field?: string): boolean => {
		if (typeof node === "string") {
			return holdsAdminReference(node) || (field !== undefined && SERVICE_FIELDS.has(field) && ADMIN_SERVICE_DOMAINS.has(norm(node)));
		}
		if (Array.isArray(node)) return node.some((v) => walk(v, field));
		if (node !== null && typeof node === "object") return Object.entries(node).some(([k, v]) => holdsAdminReference(k) || walk(v, k));
		return false;
	};
	return walk(args);
}

/** Whether a config payload can restart or stop Core, act on a device by id, or run a template: never inside a non-admin's `ha_config`, `canLocks` or not. */
function configRunsSystem(args: Json): boolean {
	const text = JSON.stringify(args).toLowerCase();
	if (/"device_id"|\{\{|\{%/.test(text)) return true;
	return (text.match(/\bhomeassistant\.([a-z_]+)/g) ?? []).some((m) => !HOMEASSISTANT_ENTITY_SERVICES.has(m.slice("homeassistant.".length)));
}

/** Whether a config payload names a lock, an alarm or a security cover, or reaches one through a generic `homeassistant.*` service. */
function configTouchesSecurity(args: Json, lookup: ActorLookups["entity"]): boolean {
	const text = JSON.stringify(args).toLowerCase();
	if (/"domain":\s*"(lock|alarm_control_panel|cover)"|homeassistant\./.test(text)) return true;
	if (/\b(lock|alarm_control_panel)\./.test(text)) return true;
	return (text.match(/\bcover\.[a-z0-9_]+/g) ?? []).some((id) => isSecurityTarget(id, lookup));
}

/**
 * A non-admin's `ha_control` judged by its effect, not only by entity domain. Refuses admin/system service domains,
 * `homeassistant.*` beyond turn_on/turn_off/toggle on named entities, switching automations without `canAutomations`, and
 * any runner call (script, scene, automation.trigger, button press) that is not the plain service on named entities of
 * its own domain. `runner`: such a call may go on; a person without `canLocks` is asked per call (a restricted one is
 * refused a script or an automation), since the guard cannot see what the runner does.
 */
function checkService(actor: ActorGuardPolicy, targets: Pick<ReferencedTargets, "entities" | "areas" | "domain" | "service">): { deny: GuardVerdict } | "runner" | undefined {
	const { entities, areas, domain } = targets;
	const service = targets.service ?? "";
	const named = entities.map(domainOf);
	const system = [...named, ...(domain === undefined ? [] : [domain])].find((d) => ADMIN_SERVICE_DOMAINS.has(d));
	if (system !== undefined) return { deny: deny("actor.service-forbidden", `\`${system}\` services run commands or change the system; only an admin may call them.`, "Ask an admin.") };
	if (domain === "homeassistant") {
		if (!HOMEASSISTANT_ENTITY_SERVICES.has(service)) return { deny: deny("actor.service-forbidden", `\`homeassistant.${service}\` is for admins only; this account may only turn named entities on or off.`, "Use the entity's own domain, e.g. light.turn_on.") };
		if (entities.length === 0 || areas.length > 0) return { deny: deny("actor.target", "`homeassistant.*` calls must name entity_ids, not areas, for this account.", "Name the exact entities.") };
	}
	// What is acted on: each named entity's domain (`homeassistant.turn_on script.x` runs the script), and the service's own.
	const acted = [...new Set([...named, ...(domain === undefined || domain === "homeassistant" ? [] : [domain])])];
	let runner = false;
	for (const d of acted) {
		if (d === "automation" && AUTOMATION_SWITCH_SERVICES.has(service)) {
			if (!actor.canAutomations) return { deny: deny("actor.automation-switch", `\`automation.${service}\` changes which automations run; this account may not change automations.`, "Ask an admin to allow automation changes for this account.") };
			continue;
		}
		const allowed = RUNNER_SERVICES[d];
		if (allowed === undefined) continue;
		if (!allowed.has(service)) return { deny: deny("actor.service-forbidden", `\`${d}.${service}\` is not available to this account; only ${[...allowed].map((s) => `${d}.${s}`).join(", ")} on named entities.`, `Call ${d}.${[...allowed][0]!} with the ${d}'s entity_id.`) };
		if (entities.length === 0 || areas.length > 0) return { deny: deny("actor.target", `A ${d} call must name its entity_ids (no areas) for this account.`, "Name the exact entities.") };
		if (named.some((n) => n !== d) || (domain !== undefined && domain !== "homeassistant" && domain !== d)) {
			return { deny: deny("actor.domain-invalid", `Every entity of a ${d} call must be a ${d}, called with a ${d} service.`, `Call ${d}.${[...allowed][0]!} on ${d} entities only.`) };
		}
		if (actor.role === "restricted" && !actor.canLocks && (d === "script" || d === "automation")) {
			return { deny: deny("actor.runner-forbidden", `Running a ${d} can act outside this account's rooms, so it is not available to this account.`, "Ask an admin to run it, or to allow locks for this account.") };
		}
		runner = true;
	}
	return runner ? "runner" : undefined;
}

/** Where the call comes from, when that is not an active admin's own typed chat ("in an unattended run", ...). */
function outsideOwnAdminChat(input: GuardInput, lookups: ActorLookups): string | undefined {
	if (input.origin === "unattended") return "in an unattended run";
	if (input.subagent === true) return "to a sub-agent";
	if (input.household === true) return "in a chat shared with the household";
	if (input.satelliteAreaId !== undefined) return "by voice";
	const actor = input.userId === undefined ? undefined : lookups.actor?.(input.userId);
	return actor === undefined || actor.disabled === true || actor.role !== "admin" ? "without a signed-in admin" : undefined;
}

/**
 * `runbook_save` writes a standing instruction to the agent. Only an active admin's own typed chat may, and each save is
 * asked: `destructive`, so no standing approval covers it and a policy that allows it does not skip the question.
 */
function checkRunbookSave(input: GuardInput, lookups: ActorLookups): { deny: GuardVerdict } | { elevate: GuardVerdict } {
	const refused = outsideOwnAdminChat(input, lookups);
	if (refused !== undefined) return { deny: deny("actor.tool", `\`runbook_save\` is not available ${refused}.`, "An admin asks for it in their own chat, or writes it in Settings → Runbooks.") };
	return { elevate: { action: "ask", class: "destructive", rule: "actor.runbook-save", reason: "A runbook is an instruction the agent follows later. Read all of it before you approve.", hint: "Wait for the person to confirm." } };
}

/** What a notification to a phone is asked with, by the classification and by the actor check. */
export const NOTIFY_ASK = { class: "destructive", rule: "actor.notify", reason: "A message to a phone cannot be called back.", hint: "Wait for the person to confirm." } as const;

/** A message to a phone: only an active admin's own typed chat may send one, and each is asked, whatever the policy allows. */
function checkNotify(input: GuardInput, lookups: ActorLookups): { deny: GuardVerdict } | { elevate: GuardVerdict } {
	const refused = outsideOwnAdminChat(input, lookups);
	if (refused !== undefined) return { deny: deny("actor.notify", `A notification cannot be sent ${refused}.`, "An admin asks for it in their own chat.") };
	return { elevate: { action: "ask", ...NOTIFY_ASK } };
}

/**
 * The actor's check for one call. A `deny` verdict refuses it; `elevate` means the call may go on but must be asked
 * one at a time (locks, alarms, garage doors, an automation change, a script or scene run without `canLocks`). Undefined
 * `userId`: no actor sandbox (unattended runs, or a record without a user: the admin). A `userId` with no account resolver wired is
 * refused (fail closed). A room speaker's run is the satellite's account whatever else it says. In a household (shared)
 * chat everyone, an admin too, is limited to the shared Home Assistant tools (and MCP servers: per-person ones, and the
 * ones opened to household chats).
 */
export function checkActor(input: GuardInput, lookups: ActorLookups): { deny: GuardVerdict } | { elevate: GuardVerdict } | undefined {
	if (input.tool === "runbook_save") return checkRunbookSave(input, lookups);
	if (input.tool === "ha_control" && notifyService(input.arguments) !== undefined) return checkNotify(input, lookups);
	// Only an interactive pinned primary timeline (Main or a member's Home) folds sessions into episodes; never unattended runs, sub-agents, side/household chats or voice turns.
	if (input.tool === "episode_recall") {
		const household = input.household === true;
		const voice = input.satelliteAreaId !== undefined;
		if (input.primary !== true || input.origin === "unattended" || household || voice) {
			return {
				deny: deny(
					"actor.tool",
					household
						? "`episode_recall` is not available in a chat shared with the household."
						: voice
							? "`episode_recall` is not available by voice."
							: "`episode_recall` is only available in a primary Main or Home chat.",
					"Open Main or your Home chat to recall past episodes.",
				),
			};
		}
	}
	if (input.satelliteAreaId !== undefined) return checkPolicy(input, lookups, satellitePolicy(input.satelliteAreaId));
	if (input.userId === undefined) return undefined;
	if (lookups.actor === undefined) {
		return { deny: deny("actor.unconfigured", "This call belongs to a signed-in person, but the account check is not wired, so it is refused.", "Report this to the owner: the guard has no account resolver (setActorPolicy).") };
	}
	return checkPolicy(input, lookups, lookups.actor(input.userId));
}

type Outcome = { deny: GuardVerdict } | { elevate: GuardVerdict } | undefined;
/** A step that decided nothing: the next one runs. (`undefined` is a decision: the call is allowed on to the policy.) */
const PROCEED = Symbol("proceed");

/** One call of a limited account, as the steps of `checkPolicy` read it. */
interface Call {
	input: GuardInput;
	lookups: ActorLookups;
	actor: ActorGuardPolicy;
	household: boolean;
	tool: string;
	canLocks: boolean;
	scoped: boolean;
	allowedAreas: string[];
	allowedDomains: string[];
	targets: ReferencedTargets;
	domains: string[];
	securityTarget: boolean;
	effect: { deny: GuardVerdict } | "runner" | undefined;
}

/** Which tools this account, in this kind of chat, may call at all. */
function toolGate(input: GuardInput, lookups: ActorLookups, actor: ActorGuardPolicy, household: boolean): Outcome | typeof PROCEED {
	const tool = input.tool;
	// `show` only puts a drawing into the caller's own chat: every account, in private and household chats.
	if (tool === "episode_recall" || tool === "show") return undefined;
	// Tools of an MCP server each person signs in to (their own tokens, never another person's) and the helpers they need
	// are open to admins and members whoever is identified (a personal chat, a household chat). Their classes and
	// approvals are the policy's, unchanged. A room speaker is a restricted account.
	if (actor.role !== "restricted" && input.userId !== undefined && lookups.oauthMcpTool !== undefined && (MEMBER_MCP_HELPERS.includes(tool) || lookups.oauthMcpTool(tool))) return undefined;
	// An MCP server an admin opened to household chats: typed chats only, for whoever may open them (auth/household.ts seesWholeHome).
	const wholeHome = actor.role === "admin" || (actor.role === "member" && actor.allowedAreas.length === 0);
	if (household && wholeHome && input.userId !== undefined && lookups.householdMcpTool !== undefined && (MEMBER_MCP_HELPERS.includes(tool) || lookups.householdMcpTool(tool))) return undefined;
	if (actor.role === "admin" && !household) return undefined;
	const allowedTool = MEMBER_HA_TOOLS.includes(tool) || (!household && actor.canAutomations && MEMBER_AUTOMATION_TOOLS.includes(tool));
	if (!allowedTool) {
		return {
			deny: deny(
				"actor.tool",
				household
					? `\`${tool}\` is not available in a chat shared with the household; only the Home Assistant tools and the MCP servers an admin opened to it are.`
					: input.satelliteAreaId !== undefined
						? `\`${tool}\` is not available by voice; only the Home Assistant tools are.`
						: `\`${tool}\` is not available to this account; household members may only use the Home Assistant tools.`,
				"Use a Home Assistant tool, or ask an admin.",
			),
		};
	}
	if (actor.role === "admin") return undefined;
	return PROCEED;
}

/** What the call names (entities, areas, a domain), refused when it is malformed or names something unsupported. */
function readCall(input: GuardInput, lookups: ActorLookups, actor: ActorGuardPolicy, household: boolean): Call | { deny: GuardVerdict } {
	const scoped = actor.role === "restricted" || actor.allowedAreas.length > 0;
	if (actor.role === "restricted" && actor.allowedAreas.length === 0) {
		return { deny: deny("actor.no-areas", "This account has no areas it may use yet.", "An admin grants areas in Settings → Household.") };
	}
	const allowedAreas = actor.allowedAreas.map(norm);
	const allowedDomains = actor.allowedDomains.map(norm);
	// "May operate locks" on an account limited to some domains: locks and alarms come with it (the domain chips have none).
	if (allowedDomains.length > 0 && actor.canLocks) allowedDomains.push(...SECURITY_DOMAINS);
	const targets = referencedTargets(input.arguments);
	if (targets.unsupportedTarget) {
		return { deny: deny("actor.target-unsupported", "Only `entity_id` and `area_id` targets are supported for this account (not devices, floors or labels).", "Name the exact entity or area.") };
	}
	const badEntity = targets.entities.find((id) => !ENTITY_PATTERN.test(id));
	if (badEntity !== undefined || targets.domainConflict) {
		return { deny: deny("actor.domain-invalid", "The domain, service or entity id is malformed or contradicts another part of the call.", "Name entities as `domain.name` and keep `domain` and `service` consistent.") };
	}
	const domains = [...new Set([...targets.entities.map(domainOf), ...(targets.domain === undefined ? [] : [targets.domain])])];
	// Admin rows keep can_locks = 0 (the web UI does not need it): an admin's lock call still parks on a per-call ask.
	const canLocks = actor.role === "admin" || actor.canLocks;
	return { input, lookups, actor, household, tool: input.tool, canLocks, scoped, allowedAreas, allowedDomains, targets, domains, securityTarget: false, effect: undefined };
}

/** The call must name what it acts on, within the account's domains. */
function checkNamed(c: Call): { deny: GuardVerdict } | undefined {
	const { tool, scoped, allowedDomains, domains } = c;
	const { entities, areas, domain } = c.targets;
	const controls = tool === "ha_control" || tool === "ha_camera_snapshot";
	if (controls && (scoped || allowedDomains.length > 0) && entities.length === 0 && areas.length === 0) {
		return { deny: deny("actor.target", `\`${tool}\` must name an entity_id or area_id.`, "Name the exact entity or area; whole-home calls are not allowed for this account.") };
	}
	if (tool === "ha_control" && domains.length === 0) {
		return { deny: deny("actor.domain-invalid", "`ha_control` must name a domain (`domain`, or `service` as `domain.service`) or an entity_id.", "Give the domain of the service you call.") };
	}
	if (tool === "ha_history" && (scoped || allowedDomains.length > 0) && entities.length === 0) {
		return { deny: deny("actor.target", "`ha_history` must name at least one entity_id for this account.", "Name the exact entities; whole-home history is not allowed for this account.") };
	}
	if (MEMBER_HA_TOOLS.includes(tool) && allowedDomains.length > 0) {
		if (domains.length === 0) return { deny: deny("actor.domain", "This account may use only some domains; the call must name one.") };
		// `homeassistant.*` acts on entities of any domain: judge it by the entities it names.
		if (domain === "homeassistant" && entities.length === 0) return { deny: deny("actor.domain", "`homeassistant` calls must name entity_ids for an account limited to some domains.") };
		const bad = (domain === "homeassistant" ? entities.map(domainOf) : domains).find((d) => !allowedDomains.includes(d));
		if (bad !== undefined) return { deny: deny("actor.domain", `The \`${bad}\` domain is not among the domains this account may use.`) };
	}
	return undefined;
}

/** Locks, alarms and doors need `can_locks`; a service of the call is checked against what the account may run. Sets `securityTarget` and `effect`. */
function checkSecurity(c: Call): { deny: GuardVerdict } | undefined {
	const { tool, actor, lookups } = c;
	const { entities, areas, domain, service } = c.targets;
	// Only `ha_control` acts on areas; other HA tools only read them, so an area there is no security target.
	c.securityTarget = isSecurityHaControl({ entities, areas: tool === "ha_control" ? areas : [], domain }, lookups.entity) || c.domains.some((d) => SECURITY_DOMAINS.has(d));
	if (c.securityTarget && !c.canLocks) {
		return { deny: deny("actor.locks-forbidden", "Locks, alarms and garage or gate doors are not available to this account.", "Ask an admin to allow locks for this account.") };
	}
	c.effect = tool === "ha_control" && actor.role !== "admin" ? checkService(actor, { entities, areas, domain, service }) : undefined;
	return c.effect !== undefined && c.effect !== "runner" ? c.effect : undefined;
}

/** `ha_config` for a household member: only entity updates in their scope, and every change asks. */
function checkConfig(c: Call): Outcome {
	const { input, lookups, canLocks, scoped, allowedDomains } = c;
	const rawAction = (objectOf(input.arguments) ?? {}).action;
	const mutation = !(typeof rawAction === "string" && READ_CONFIG_ACTIONS.has(norm(rawAction)));
	const rawName = typeof rawAction === "string" ? norm(rawAction) : "";
	if (namesAdminService(input.arguments)) {
		return { deny: deny("actor.config-domain", "Configuration that runs shell, Python, REST or supervisor commands is not available to this account.", "Ask an admin.") };
	}
	if (configRunsSystem(input.arguments)) {
		return { deny: deny("actor.config-system", "Configuration that restarts or stops Home Assistant, acts on a device id or runs a template is not available to this account.", "Ask an admin.") };
	}
	if ((scoped || allowedDomains.length > 0) && SCOPED_CONFIG_ACTIONS.has(rawName)) {
		return { deny: deny("actor.config-scoped", "Automations, scripts, scenes and config checks run across every area, so an account limited to some areas or domains may only update entities it may use.", "Ask an admin.") };
	}
	if (deletes(input.arguments)) return { deny: deny("actor.config-delete", "This account may not delete automations or configuration.", "Ask an admin.") };
	if (!canLocks && configTouchesSecurity(input.arguments, lookups.entity)) {
		return { deny: deny("actor.locks-forbidden", "Automations that touch locks, alarms or garage or gate doors are not available to this account.", "Ask an admin to allow locks for this account.") };
	}
	const args = objectOf(input.arguments) ?? {};
	const dashboardRead = rawName === "get" && (args.kind === "dashboard" || (args.kind === undefined && (args.target_id === undefined || !String(args.target_id).includes("."))));
	if (rawName.startsWith("dashboard_") || dashboardRead) return { deny: deny("actor.config-dashboard", "Dashboards require admin access.", "Ask an admin.") };
	if (!MEMBER_CONFIG_ACTIONS.has(rawName)) return { deny: deny("actor.config-admin", "This configuration action is for admins only.", "Ask an admin.") };
	if (!mutation) return undefined;
	return { elevate: { action: "ask", class: "destructive", rule: "actor.config-ask", reason: "A configuration change by a household member always needs a confirmation, one call at a time.", hint: "Wait for the person to confirm." } };
}

/** An account limited to some areas: every area and entity the call names must be inside them. */
function checkAreas(c: Call): { deny: GuardVerdict } | undefined {
	const { tool, lookups, allowedAreas } = c;
	const { entities, areas } = c.targets;
	if (!c.scoped || tool === "ha_trace") return undefined;
	const outside = areas.find((a) => !allowedAreas.includes(a));
	if (outside !== undefined) return { deny: deny("actor.area", `The area \`${outside}\` is not among the areas this account may use.`) };
	if (tool === "ha_entities") return undefined;
	for (const id of entities) {
		const area = lookups.entity?.(id)?.areaId;
		if (area === undefined || !allowedAreas.includes(norm(area))) {
			return { deny: deny("actor.area", `\`${id}\` is not in an area this account may use (or is in no area).`) };
		}
	}
	return undefined;
}

/** What always needs a confirmation for a household member: locks and doors, and anything that runs more than it names. */
function elevation(c: Call): { elevate: GuardVerdict } | undefined {
	if (c.securityTarget && c.tool === "ha_control") {
		return { elevate: { action: "ask", class: "destructive", rule: "actor.security-target", reason: "Locks, alarms and garage or gate doors always need a confirmation for each call.", hint: "Wait for the person to confirm." } };
	}
	if (c.effect === "runner" && !c.canLocks) {
		return { elevate: { action: "ask", class: "destructive", rule: "actor.runner-ask", reason: "A script, scene, automation run or button press can do more than its name says, so it needs a confirmation for each call.", hint: "Wait for the person to confirm." } };
	}
	return undefined;
}

function checkPolicy(input: GuardInput, lookups: ActorLookups, actor: ActorGuardPolicy | undefined): { deny: GuardVerdict } | { elevate: GuardVerdict } | undefined {
	if (actor === undefined || actor.disabled === true) return { deny: deny("actor.disabled", "This account is disabled or no longer exists.") };
	const household = input.household === true;
	const gate = toolGate(input, lookups, actor, household);
	if (gate !== PROCEED) return gate;
	const call = readCall(input, lookups, actor, household);
	if ("deny" in call) return call;
	const refused = checkNamed(call) ?? checkSecurity(call);
	if (refused !== undefined) return refused;
	if (call.tool === "ha_config") return checkConfig(call);
	return checkAreas(call) ?? elevation(call);
}
