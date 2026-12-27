/**
 * The plain line of a Home Assistant approval card ("Unlock Front door (Hallway)"), made from the arguments the guard
 * judged and Home Assistant's own names, never from the model's prose. The line must not say less than, or something
 * else than, what runs: a call with any part that is not understood gets no line, and data the line does not spell out
 * is announced ("with more settings: …", "new contents below").
 */
import type { ActorView, GuardVerdict, HomeApproval, Json } from "@jeffi/shared/protocol";
import { haCallClass, notifyService } from "../guard/actor.ts";
import type { ToolCard } from "../approvals/gate.ts";
import type { RunRef } from "../harness/docs.ts";
import type { HaClient } from "./client.ts";
import { type ConfigArgs, configItem, configKind, previewConfigChange } from "./config-tool.ts";
import { notificationCard } from "./notification.ts";
import { personOf, refuseEntity } from "./scope.ts";
import { type ConfigKind, type ControlArgs, parseControl } from "./tool-support.ts";
import { isObject } from "./undo.ts";
import type { HaSnapshot } from "./types.ts";

export interface HomeCall {
	tool: string;
	args: Record<string, unknown>;
	verdict: GuardVerdict;
	run: RunRef;
}

type Home = Pick<HaClient, "status" | "snapshot" | "resolveEntityArea" | "entityGuardInfo">;

const NAME_MAX = 40;
const TARGETS_MAX = 8;
const LINE_MAX = 300;
/** A name holding one of these could read as part of the sentence, so it is quoted. */
const LOOKS_LIKE_SENTENCE = /[,:;.()[\]"“”]|\b(and|or|not|all|in|to|with|lock|unlock|open|close|turn|arm|disarm|set|run|delete|change|stop|area)\b/i;

/** `domain.service` → the verb, and the data key without which the verb says nothing. */
const SERVICES: Record<string, { verb: string; needs?: readonly string[] }> = {
	...Object.fromEntries(
		["light", "switch", "fan", "input_boolean", "siren", "humidifier", "media_player", "climate", "homeassistant"].flatMap((d) => [
			[`${d}.turn_on`, { verb: "Turn on" }],
			[`${d}.turn_off`, { verb: "Turn off" }],
			[`${d}.toggle`, { verb: "Toggle" }],
		]),
	),
	"lock.lock": { verb: "Lock" },
	"lock.unlock": { verb: "Unlock" },
	"lock.open": { verb: "Unlatch and open" },
	"alarm_control_panel.alarm_disarm": { verb: "Disarm" },
	"alarm_control_panel.alarm_arm_home": { verb: "Arm (home mode)" },
	"alarm_control_panel.alarm_arm_away": { verb: "Arm (away mode)" },
	"alarm_control_panel.alarm_arm_night": { verb: "Arm (night mode)" },
	"alarm_control_panel.alarm_arm_vacation": { verb: "Arm (vacation mode)" },
	"alarm_control_panel.alarm_arm_custom_bypass": { verb: "Arm (custom bypass)" },
	"alarm_control_panel.alarm_trigger": { verb: "Set off" },
	"cover.open_cover": { verb: "Open" },
	"cover.close_cover": { verb: "Close" },
	"cover.stop_cover": { verb: "Stop" },
	"cover.toggle": { verb: "Toggle" },
	"cover.open_cover_tilt": { verb: "Tilt open" },
	"cover.close_cover_tilt": { verb: "Tilt closed" },
	"cover.set_cover_position": { verb: "Set", needs: ["position"] },
	"valve.open_valve": { verb: "Open" },
	"valve.close_valve": { verb: "Close" },
	"climate.set_temperature": { verb: "Set", needs: ["temperature", "target_temp_low"] },
	"climate.set_hvac_mode": { verb: "Set", needs: ["hvac_mode"] },
	"fan.set_percentage": { verb: "Set", needs: ["percentage"] },
	"media_player.media_play": { verb: "Play" },
	"media_player.media_pause": { verb: "Pause" },
	"media_player.media_stop": { verb: "Stop" },
	"media_player.volume_set": { verb: "Set", needs: ["volume_level"] },
	"media_player.play_media": { verb: "Play media on" },
	"scene.turn_on": { verb: "Activate" },
	"script.turn_on": { verb: "Run" },
	"script.turn_off": { verb: "Stop" },
	"automation.trigger": { verb: "Run" },
	"automation.turn_on": { verb: "Enable" },
	"automation.turn_off": { verb: "Disable" },
	"button.press": { verb: "Press" },
	"vacuum.start": { verb: "Start" },
	"vacuum.pause": { verb: "Pause" },
	"vacuum.return_to_base": { verb: "Send to the dock:" },
	"number.set_value": { verb: "Set", needs: ["value"] },
	"input_number.set_value": { verb: "Set", needs: ["value"] },
	"select.select_option": { verb: "Set", needs: ["option"] },
	"input_select.select_option": { verb: "Set", needs: ["option"] },
};
/** What `homeassistant.turn_on/off/toggle` means the same for. */
const GENERIC_DOMAINS: ReadonlySet<string> = new Set(["light", "switch", "fan", "input_boolean"]);
const PLURALS: Record<string, string> = {
	light: "lights", switch: "switches", fan: "fans", lock: "locks", cover: "covers", valve: "valves", siren: "sirens",
	media_player: "media players", climate: "thermostats", vacuum: "vacuums", button: "buttons",
};
/** Named as what they are, always quoted: `the scene “Movie”`. */
const KINDS: ReadonlySet<string> = new Set(["scene", "script", "automation"]);
/** One line without control or invisible formatting characters. */
const flat = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
const quoted = (text: string): string => `“${text.replace(/["“”]/g, "'")}”`;

/** How Home Assistant's names are written into one line. */
function namer(snapshot: HaSnapshot, redact: (text: string) => string) {
	const registry = new Map(snapshot.entities.map((e) => [e.entity_id, e]));
	const states = new Map(snapshot.states.map((s) => [s.entity_id, s]));
	const raw = new Map<string, string>();
	for (const id of new Set([...registry.keys(), ...states.keys()])) {
		const friendly = states.get(id)?.attributes.friendly_name;
		const entry = registry.get(id);
		raw.set(id, flat(typeof friendly === "string" ? friendly : (entry?.name ?? entry?.original_name ?? "")));
	}
	const uses = new Map<string, number>();
	for (const name of raw.values()) uses.set(name.toLowerCase(), (uses.get(name.toLowerCase()) ?? 0) + 1);
	/** Redacted, then clipped. */
	const clip = (text: string): { text: string; clipped: boolean } => {
		const chars = [...redact(flat(text))];
		return chars.length > NAME_MAX ? { text: `${chars.slice(0, NAME_MAX).join("")}…`, clipped: true } : { text: chars.join(""), clipped: false };
	};
	const word = (text: string, always = false): string => {
		const { text: short } = clip(text);
		return always || LOOKS_LIKE_SENTENCE.test(short) ? quoted(short) : short;
	};
	/** An entity's name; with its id when the name does not single it out. */
	const entity = (id: string, always = false): string => {
		const name = raw.get(id) ?? "";
		if (name === "") return id;
		const vague = (uses.get(name.toLowerCase()) ?? 0) > 1 || clip(name).clipped;
		return `${word(name, always)}${vague ? ` [${id}]` : ""}`;
	};
	const area = (areaId: string | undefined): string | undefined => {
		const name = snapshot.areas.find((a) => a.area_id === areaId)?.name;
		return name === undefined ? undefined : word(name);
	};
	return { entity, area, word };
}
type Namer = ReturnType<typeof namer>;

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const num = (say: (n: number) => string) => (v: unknown) => (isNumber(v) ? say(v) : undefined);
const token = (say: (s: string) => string) => (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_]{1,30}$/.test(v) ? say(v) : undefined);

/** The data the line spells out; `null` when a value is not what its key takes, or a key cannot even be named. */
function dataPhrases(data: Record<string, unknown>, unit: string, word: Namer["word"]): string | null {
	const known: Record<string, (v: unknown) => string | undefined> = {
		temperature: num((n) => ` to ${n}${unit}`),
		target_temp_low: num((n) => ` to at least ${n}${unit}`),
		target_temp_high: num((n) => ` and at most ${n}${unit}`),
		hvac_mode: token((s) => ` in mode ${s}`),
		brightness_pct: num((n) => ` at ${n} % brightness`),
		brightness: num((n) => ` at brightness ${n} of 255`),
		color_temp_kelvin: num((n) => ` at ${n} K`),
		color_name: token((s) => ` in colour ${s}`),
		rgb_color: (v) => (Array.isArray(v) && v.length === 3 && v.every(isNumber) ? ` in colour RGB ${v.join("/")}` : undefined),
		transition: num((n) => ` over ${n} s`),
		position: num((n) => ` to ${n} % open`),
		percentage: num((n) => ` to ${n} % speed`),
		volume_level: num((n) => ` to ${Number((n * 100).toFixed(2))} % volume`),
		value: num((n) => ` to ${n}`),
		option: (v) => (typeof v === "string" && [...v].length <= NAME_MAX ? ` to ${word(v, true)}` : undefined),
		code: (v) => (typeof v === "string" || isNumber(v) ? " with a code" : undefined),
	};
	let said = "";
	const more: string[] = [];
	for (const [key, value] of Object.entries(data)) {
		const say = Object.hasOwn(known, key) ? known[key] : undefined;
		if (say === undefined) {
			if (!/^[a-z0-9_]{1,30}$/.test(key)) return null;
			more.push(key);
			continue;
		}
		const phrase = say(value);
		if (phrase === undefined) return null;
		said += phrase;
	}
	if (more.length > 5) return null;
	return more.length === 0 ? said : `${said}, with more settings: ${more.join(", ")}`;
}

/** An entity's name with its room, unless the name already says it. */
function placed(id: string, label: string, ha: Home, names: Namer): string {
	const room = names.area(ha.resolveEntityArea(id));
	return room === undefined || label.toLowerCase().includes(room.toLowerCase()) ? label : `${label} (${room})`;
}

/**
 * The locks, alarms and doors inside a scene or group, members of members too, judged by the guard's own rule. Undefined
 * when a member cannot be followed: it has no state, or its members are not a list of ids.
 */
function guardedMembers(id: string, snapshot: HaSnapshot, ha: Home): string[] | undefined {
	const states = new Map(snapshot.states.map((s) => [s.entity_id, s]));
	const queue = [id];
	const seen = new Set(queue);
	// The queue grows while it is walked; `seen` ends a loop of groups.
	for (const next of queue) {
		const state = states.get(next);
		if (state === undefined) return undefined;
		const members = state.attributes.entity_id;
		if (members === undefined) continue;
		if (!Array.isArray(members) || !members.every((m) => typeof m === "string")) return undefined;
		for (const member of members as string[]) {
			if (!seen.has(member)) queue.push(member);
			seen.add(member);
		}
	}
	return queue.slice(1).filter((member) => haCallClass("ha_control", { entity_id: member }, (e) => ha.entityGuardInfo(e)) === "destructive");
}

/**
 * The named entities and areas, and the locks, alarms and doors the entities include; undefined when one of them is unknown
 * or they cannot all be listed.
 */
function targets(domain: string, entityIds: string[], areaIds: string[], snapshot: HaSnapshot, ha: Home, names: Namer): { what: string; includes: string[] } | undefined {
	const unique = [...new Set(entityIds)];
	const areas = [...new Set(areaIds)];
	if (unique.length + areas.length > TARGETS_MAX) return undefined;
	const kind = KINDS.has(domain);
	const listed: string[] = [];
	const includes = new Set<string>();
	for (const id of unique) {
		const state = snapshot.states.find((s) => s.entity_id === id);
		const own = id.split(".")[0]!;
		// A light service does nothing to a switch, and a group of anything reaches more than the line could tell.
		if (state === undefined || own === "group" || (domain === "homeassistant" ? !GENERIC_DOMAINS.has(own) : own !== domain)) return undefined;
		const inside = guardedMembers(id, snapshot, ha);
		if (inside === undefined) return undefined;
		for (const member of inside) includes.add(member);
		const members = state.attributes.entity_id;
		listed.push(`${names.entity(id, kind)}${own !== "scene" && Array.isArray(members) ? ` (a group of ${members.length})` : ""}`);
	}
	if (includes.size > TARGETS_MAX) return undefined;
	const inAreas: string[] = [];
	for (const id of areas) {
		const name = names.area(id);
		if (name === undefined || PLURALS[domain] === undefined) return undefined;
		inAreas.push(name);
	}
	const parts: string[] = [];
	if (listed.length === 1) {
		parts.push(`${kind ? `the ${domain} ` : ""}${placed(unique[0]!, listed[0]!, ha, names)}`);
	} else if (listed.length > 1) {
		const plural = kind ? `${domain}s` : (PLURALS[domain] ?? "devices");
		parts.push(`${listed.length} ${plural}: ${listed.join(", ")}`);
	}
	if (inAreas.length > 0) parts.push(`the ${PLURALS[domain]} in the area${inAreas.length > 1 ? "s" : ""} ${inAreas.join(", ")}`);
	return { what: parts.join(" and "), includes: [...includes].map((id) => names.entity(id)) };
}

function controlLine(call: HomeCall, ha: Home, snapshot: HaSnapshot, names: Namer): string | undefined {
	const { args, run } = call;
	const strings = (v: unknown) => v === undefined || typeof v === "string" || (Array.isArray(v) && v.every((s) => typeof s === "string"));
	if (Object.keys(args).some((k) => !["domain", "service", "entity_id", "area_id", "data"].includes(k))) return undefined;
	if (typeof args.service !== "string" || (args.domain !== undefined && typeof args.domain !== "string")) return undefined;
	if (!strings(args.entity_id) || !strings(args.area_id) || (args.data !== undefined && !isObject(args.data as Json))) return undefined;
	const { domain, name, entityIds, areaIds } = parseControl(args as never);
	// Voice narrows an area to the exposed entities when the call runs.
	if (areaIds.length > 0 && run.satelliteAreaId !== undefined) return undefined;
	const service = SERVICES[`${domain}.${name}`];
	const data = (args.data ?? {}) as Record<string, unknown>;
	if (service === undefined || (service.needs !== undefined && !service.needs.some((key) => Object.hasOwn(data, key)))) return undefined;
	const named = targets(domain, entityIds, areaIds, snapshot, ha, names);
	const unit = snapshot.config.unit_system?.temperature;
	const how = dataPhrases(data, unit === undefined ? "°" : ` ${unit}`, names.word);
	if (named === undefined || how === null) return undefined;
	if (named.includes.length === 0) return `${service.verb} ${named.what}${how}`;
	const rest = how === "" || how.startsWith(",") ? how : `,${how}`;
	return `${service.verb} ${named.what}, which includes ${named.includes.join(", ")}${rest}`;
}

/** The name of the automation, script or scene a config id stands for; `new` when Home Assistant shows none by it; undefined when unclear. */
function itemName(ha: Home, kind: ConfigKind, target: string, names: Namer): { name: string } | { new: string } | undefined {
	const item = configItem(ha, kind, target);
	if (item.is === "own") return { name: names.entity(item.entityId, true) };
	return item.is === "new" ? { new: item.configId } : undefined;
}

const dashboardName = (target: string): string | undefined => (/^[A-Za-z0-9_-]{1,64}$/.test(target) ? (target === "default" ? "default dashboard" : `dashboard ${quoted(target)}`) : undefined);

function registryLine(args: Record<string, unknown>, ha: Home, snapshot: HaSnapshot, id: string, names: Namer): string | undefined {
	const entry = snapshot.entities.find((e) => e.entity_id === id);
	if (entry === undefined || !isObject(args.entity_patch as Json)) return undefined;
	const changes: string[] = [];
	for (const [key, value] of Object.entries(args.entity_patch as Record<string, unknown>)) {
		if (key === "name" && value === null) changes.push("reset its name");
		else if (key === "name" && typeof value === "string") changes.push([...value].length > NAME_MAX ? "rename it (new name below)" : `rename it to ${names.word(value, true)}`);
		else if (key === "area_id" && (value === null || (typeof value === "string" && names.area(value) !== undefined))) {
			const move = value === null ? "remove it from its area" : `move it to the area ${names.area(value)}`;
			// Home Assistant refuses an area on some entities; the tool then moves their device (config-tool.ts).
			changes.push(`${move}${entry.device_id ? " (this may move its whole device)" : ""}`);
		} else if (key === "disabled_by" && (value === null || value === "user")) changes.push(value === null ? "enable it" : "disable it");
		else if (key === "hidden_by" && (value === null || value === "user")) changes.push(value === null ? "unhide it" : "hide it");
		else if (key === "aliases" && Array.isArray(value)) changes.push("replace its voice aliases (new ones below)");
		else return undefined;
	}
	if (changes.length === 0) return undefined;
	return `Change ${placed(id, names.entity(id), ha, names)}: ${changes.join(", ")}`;
}

function configLine(call: HomeCall, ha: Home, snapshot: HaSnapshot, names: Namer): string | undefined {
	const { args } = call;
	const action = args.action;
	if (typeof action !== "string" || typeof args.target_id !== "string") return undefined;
	const target = args.target_id.trim();
	const only = (...keys: string[]) => Object.keys(args).every((k) => k === "action" || k === "target_id" || keys.includes(k));
	if (action === "entity_update") return only("entity_patch") ? registryLine(args, ha, snapshot, target.toLowerCase(), names) : undefined;
	const board = dashboardName(target);
	if (action === "dashboard_set") {
		return only("config", "revision", "seen") && isObject(args.config as Json) && board !== undefined ? `Replace the ${board} (new contents below)` : undefined;
	}
	if (action === "dashboard_create") {
		return only("title", "icon") && typeof args.title === "string" && board !== undefined ? `Create the ${board} with the title ${names.word(args.title, true)}` : undefined;
	}
	if (action === "edit") {
		if (!only("kind", "revision", "edits") || !Array.isArray(args.edits)) return undefined;
		const kind = configKind(args as never, target);
		if (kind === "entity") return undefined;
		if (kind === "dashboard") return board === undefined ? undefined : `Change the ${board} (changes below)`;
		const item = itemName(ha, kind, target, names);
		return item !== undefined && "name" in item ? `Change the ${kind} ${item.name} (changes below)` : undefined;
	}
	const match = /^(automation|script|scene)_(set|delete)$/.exec(action);
	if (match === null) return undefined;
	const [, kind, verb] = match as unknown as [string, ConfigKind, "set" | "delete"];
	if (args.kind !== undefined && args.kind !== kind) return undefined;
	if (verb === "delete" ? !only("kind") : !only("kind", "config", "revision", "seen") || !isObject(args.config as Json)) return undefined;
	const item = itemName(ha, kind, target, names);
	if (item === undefined) return undefined;
	if (verb === "delete") return "name" in item ? `Delete the ${kind} ${item.name}` : undefined;
	return "name" in item ? `Change the ${kind} ${item.name} (new contents below)` : `Create or replace the ${kind} with id ${item.new} (contents below)`;
}

/**
 * What the gate needs for the card of a call: its words and, for a change of an existing item, what changes; or the
 * reason not to ask at all (the call would be refused when it ran). `account` gives the live account behind a user id.
 */
export async function homeCard(ha: HaClient, call: HomeCall, redact: (text: string) => string, account: (userId: number) => ActorView | undefined, key: string): Promise<ToolCard> {
	if (call.tool === "ha_control" && notifyService(call.args as Json) !== undefined) return notificationCard(ha, call.args as unknown as ControlArgs, redact);
	const preview = call.tool === "ha_config" ? await configPreview(ha, call, redact, account, key) : {};
	const home = describeHomeCall(ha, call, redact);
	return { ...preview, ...(home === undefined ? {} : { home }) };
}

/** The change as the person of the run may see it; nothing for an account that is gone (the tool then says so). */
async function configPreview(ha: HaClient, call: HomeCall, redact: (text: string) => string, account: (userId: number) => ActorView | undefined, key: string): Promise<ToolCard> {
	let person;
	try {
		person = personOf(call.run, account);
	} catch {
		return {}; // No account, so nothing of the item is shown.
	}
	return previewConfigChange(ha, call.args as unknown as ConfigArgs, { actor: person.actor, redact, key, may: (entityId) => refuseEntity(person, ha, entityId) });
}

/** What the card of an `ha_control` or `ha_config` call says; undefined for other tools and when there is nothing to add. */
export function describeHomeCall(ha: Home, call: HomeCall, redact: (text: string) => string): HomeApproval | undefined {
	if (call.tool !== "ha_control" && call.tool !== "ha_config") return undefined;
	const judged = call.verdict.class === "destructive" && haCallClass(call.tool, call.args as Json, (id) => ha.entityGuardInfo(id)) === "destructive";
	const always = judged ? (call.tool === "ha_config" ? "delete" : "security") : undefined;
	let line: string | undefined;
	if (ha.status().connected) {
		const snapshot = ha.snapshot();
		try {
			line = (call.tool === "ha_control" ? controlLine : configLine)(call, ha, snapshot, namer(snapshot, redact));
		} catch {
			// A call the tool itself would refuse (parseControl, resolveConfigTarget): no line, the card shows the call.
		}
	}
	if (line !== undefined && line.length > LINE_MAX) line = undefined;
	if (line === undefined && always === undefined) return undefined;
	return { ...(line === undefined ? {} : { line }), ...(always === undefined ? {} : { always }) };
}
