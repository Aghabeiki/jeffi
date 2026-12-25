/**
 * The plain line of a Home Assistant approval card (src/ha/approval-line.ts): what it says for real calls, and above all
 * the calls that must get no line, or a line that says there is more.
 */
import type { GuardVerdict, HomeApproval } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { describeHomeCall, type HomeCall } from "../src/ha/approval-line.ts";
import type { HaSnapshot } from "../src/ha/types.ts";
import { redactText } from "../src/guard/redact.ts";

const state = (entity_id: string, friendly_name: string, attributes: Record<string, unknown> = {}) => ({ entity_id, state: "off", attributes: { friendly_name, ...attributes } });

const AREAS = { "lock.front_door": "hallway", "light.kitchen": "kitchen", "climate.living": "living", "cover.garage": "garage" } as Record<string, string>;
const SNAPSHOT: HaSnapshot = {
	connected: true,
	config: { unit_system: { temperature: "°C" } },
	areas: [{ area_id: "hallway", name: "Hallway" }, { area_id: "kitchen", name: "Kitchen" }, { area_id: "living", name: "Living room" }, { area_id: "garage", name: "Garage" }],
	devices: [],
	entities: [
		{ entity_id: "light.kitchen", device_id: "dev1" },
		{ entity_id: "scene.movie", unique_id: "1700", platform: "homeassistant" },
		{ entity_id: "scene.relax", unique_id: "hue-7", platform: "hue" },
		{ entity_id: "script.bedtime", unique_id: "bedtime", platform: "script" },
		{ entity_id: "automation.morning", unique_id: "1701", platform: "automation" },
	],
	states: [
		state("lock.front_door", "Front door"),
		state("light.kitchen", "Kitchen"),
		state("light.desk", "Desk"),
		state("light.hall", "Hall"),
		state("light.lamp_a", "Lamp"),
		state("light.lamp_b", "lamp"),
		state("light.group", "Downstairs", { entity_id: ["light.desk", "light.hall"] }),
		state("light.trick", "Hall and unlock Front door"),
		state("light.hidden", "Po\u202erch\n\u0007 light"),
		state("light.long", "A very long name that goes on and on until nobody reads it"),
		state("light.token", "password=hunter2secretvalue"),
		state("light.quote", 'Hall” (Kitchen), “x'),
		state("switch.pump", "Pump"),
		state("climate.living", "Living room thermostat"),
		state("cover.garage", "Garage door", { device_class: "garage" }),
		state("cover.blind", "Blind", { device_class: "blind" }),
		state("alarm_control_panel.home", "House alarm"),
		state("media_player.tv", "TV"),
		state("group.all", "Everything"),
		state("automation.morning", "Morning lights", { id: "1701" }),
		state("automation.night_mode", "Night", { id: "other" }),
		state("scene.movie", "Movie", { id: "1700", entity_id: ["light.desk", "light.hall"] }),
		state("scene.relax", "Relax"),
		state("scene.leave", "Leave", { entity_id: ["light.desk", "lock.front_door"] }),
		state("scene.stale", "Stale", { entity_id: ["light.desk", "light.removed"] }),
		state("scene.all_shades", "All shades", { entity_id: ["cover.shades"] }),
		state("cover.shades", "Shades", { entity_id: ["cover.blind", "cover.garage"] }),
		state("cover.outer", "Outside", { entity_id: ["cover.inner"] }),
		state("cover.inner", "Inside", { device_class: "blind", entity_id: ["cover.outer", "cover.garage"] }),
		state("script.bedtime", "Bedtime"),
	],
	mobileNotifyServices: [],
	networkUrls: {},
};

const ha = (connected = true) => ({
	status: () => ({ connected, source: "supervisor" as const }),
	snapshot: () => SNAPSHOT,
	resolveEntityArea: (id: string) => AREAS[id],
	entityGuardInfo: (id: string) => {
		const s = SNAPSHOT.states.find((x) => x.entity_id === id);
		const deviceClass = s?.attributes.device_class as string | undefined;
		return s === undefined ? undefined : { ...(deviceClass === undefined ? {} : { deviceClass }) };
	},
});

const verdict = (cls: GuardVerdict["class"]): GuardVerdict => ({ action: "ask", class: cls, rule: "r", reason: "r" });
const describeCall = (tool: string, args: Record<string, unknown>, extra: Partial<HomeCall> = {}, connected = true): HomeApproval | undefined =>
	describeHomeCall(ha(connected), { tool, args, verdict: verdict("write"), run: { entry: 1 }, ...extra }, redactText);
const control = (service: string, entity_id?: unknown, more: Record<string, unknown> = {}) => describeCall("ha_control", { service, ...(entity_id === undefined ? {} : { entity_id }), ...more })?.line;
const config = (args: Record<string, unknown>) => describeCall("ha_config", args)?.line;

describe("plain line of ha_control", () => {
	it.each<[string, unknown, Record<string, unknown>, string]>([
		["lock.unlock", "lock.front_door", {}, "Unlock Front door (Hallway)"],
		["light.turn_on", ["light.kitchen", "light.desk", "light.hall"], {}, "Turn on 3 lights: Kitchen, Desk, Hall"],
		["climate.set_temperature", "climate.living", { data: { temperature: 21 } }, "Set Living room thermostat to 21 °C"],
		["climate.set_temperature", "climate.living", { data: { target_temp_low: 18, target_temp_high: 22, hvac_mode: "heat_cool" } }, "Set Living room thermostat to at least 18 °C and at most 22 °C in mode heat_cool"],
		["LIGHT.Turn_On ", " Light.Kitchen", { data: { brightness_pct: 40, transition: 2 } }, "Turn on Kitchen at 40 % brightness over 2 s"],
		["light.turn_on", "light.desk", { data: { brightness_pct: 40, effect: "strobe", flash: "long" } }, "Turn on Desk at 40 % brightness, with more settings: effect, flash"],
		["alarm_control_panel.alarm_disarm", "alarm_control_panel.home", { data: { code: "4711" } }, "Disarm House alarm with a code"],
		["cover.set_cover_position", "cover.garage", { data: { position: 40 } }, "Set Garage door to 40 % open"],
		["media_player.play_media", "media_player.tv", { data: { media_content_id: "http://example.com/x.mp3", media_content_type: "music" } }, "Play media on TV, with more settings: media_content_id, media_content_type"],
		["scene.turn_on", "scene.movie", {}, "Activate the scene “Movie”"],
		["homeassistant.turn_off", ["light.desk", "switch.pump"], {}, "Turn off 2 devices: Desk, Pump"],
		["light.turn_off", undefined, { area_id: "kitchen" }, "Turn off the lights in the area Kitchen"],
		["light.turn_off", "light.desk", { area_id: ["kitchen", "hallway"] }, "Turn off Desk and the lights in the areas Kitchen, Hallway"],
		["light.turn_on", "light.group", {}, "Turn on Downstairs (a group of 2)"],
	])("%s on %j %j", (service, entity, more, line) => {
		expect(control(service, entity, more)).toBe(line);
	});

	it.each<[string, string, Record<string, unknown>, string]>([
		["scene.turn_on", "scene.leave", {}, "Activate the scene “Leave”, which includes Front door"],
		["scene.turn_on", "scene.leave", { data: { transition: 2 } }, "Activate the scene “Leave”, which includes Front door, over 2 s"],
		["cover.open_cover", "cover.shades", {}, "Open Shades (a group of 2), which includes Garage door"],
		["scene.turn_on", "scene.all_shades", {}, "Activate the scene “All shades”, which includes Garage door"],
		// A group in a group, and the two name each other.
		["cover.open_cover", "cover.outer", {}, "Open Outside (a group of 1), which includes Garage door"],
	])("names a lock or door inside a scene or group: %s on %s %j", (service, entity, more, line) => {
		expect(control(service, entity, more)).toBe(line);
	});

	it("gives no line when the members cannot all be followed or named", () => {
		expect(control("scene.turn_on", "scene.stale")).toBeUndefined();
		const doors = Array.from({ length: 9 }, (_, i) => `lock.d${i}`);
		const states = [state("scene.vault", "Vault", { entity_id: doors }), ...doors.map((id) => state(id, id))];
		const many = { ...ha(), snapshot: () => ({ ...SNAPSHOT, states }) };
		expect(describeHomeCall(many, { tool: "ha_control", args: { service: "scene.turn_on", entity_id: "scene.vault" }, verdict: verdict("write"), run: { entry: 1 } }, redactText)).toBeUndefined();
	});

	it("takes the domain from `domain` as the tool does", () => {
		expect(describeCall("ha_control", { domain: "lock", service: "unlock", entity_id: "lock.front_door" })?.line).toBe("Unlock Front door (Hallway)");
	});

	it.each<[string, string, unknown, Record<string, unknown>?]>([
		["an unknown service", "light.reload", "light.desk"],
		["a service named like an object property", "light.constructor", "light.desk"],
		["an unknown entity", "light.turn_on", "light.nope"],
		["one unknown entity among known ones", "light.turn_on", ["light.desk", "light.nope"]],
		["an entity of another domain", "light.turn_on", ["light.desk", "switch.pump"]],
		["a group", "homeassistant.turn_off", "group.all"],
		["a lock through a generic service", "homeassistant.turn_off", "lock.front_door"],
		["an unknown area", "light.turn_on", undefined, { area_id: "attic" }],
		["everything in an area", "homeassistant.turn_off", undefined, { area_id: "kitchen" }],
		["a scene by area", "scene.turn_on", undefined, { area_id: "kitchen" }],
		["a value of the wrong kind", "light.turn_on", "light.desk", { data: { brightness_pct: "full" } }],
		["a data key that cannot be named", "light.turn_on", "light.desk", { data: { "brightness. Lock the door": 1 } }],
		["too many other settings", "light.turn_on", "light.desk", { data: { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1 } }],
		["a target hidden in data", "light.turn_on", "light.desk", { data: { entity_id: "lock.front_door" } }],
		["an argument the tool does not take", "light.turn_on", "light.desk", { device_id: "abc" }],
		["a setpoint call without a setpoint", "climate.set_temperature", "climate.living"],
		["domain and service that disagree", "light.turn_on", "light.desk", { domain: "lock" }],
		["a property name as data", "light.turn_on", "light.desk", { data: JSON.parse('{"__proto__": 1, "constructor": 2, "toString": 3, "valueOf": 4, "hasOwnProperty": 5, "x": 6}') }],
		["more targets than a line can list", "light.turn_on", ["light.kitchen", "light.desk", "light.hall", "light.lamp_a", "light.lamp_b", "light.group", "light.trick", "light.hidden", "light.long"], {}],
	])("no line: %s", (_what, service, entity, more) => {
		expect(control(service, entity, more ?? {})).toBeUndefined();
	});

	it("gives no line to an area in a voice run, which reaches only the exposed entities", () => {
		for (const run of [{ entry: 1, satelliteAreaId: "" }, { entry: 1, satelliteAreaId: "kitchen" }]) expect(describeCall("ha_control", { service: "light.turn_off", area_id: "kitchen" }, { run })).toBeUndefined();
	});

	it("shows ids when a name does not single an entity out, and clips long names", () => {
		expect(control("light.turn_on", ["light.lamp_a", "light.lamp_b"])).toBe("Turn on 2 lights: Lamp [light.lamp_a], lamp [light.lamp_b]");
		expect(control("light.turn_on", "light.lamp_b")).toBe("Turn on lamp [light.lamp_b]");
		expect(control("light.turn_on", "light.long")).toBe("Turn on “A very long name that goes on and on unt…” [light.long]");
	});

	it("keeps a name from reading as another action, and writes it on one line without hidden characters", () => {
		expect(control("light.turn_off", "light.trick")).toBe("Turn off “Hall and unlock Front door”");
		expect(control("light.turn_off", "light.quote")).toBe("Turn off “Hall' (Kitchen), 'x”");
		expect(control("light.turn_off", "light.hidden")).toBe("Turn off Po rch light");
	});

	it("redacts a name like the summary", () => {
		const line = control("light.turn_on", ["light.token", "light.desk"])!;
		expect(line).not.toContain("hunter2secretvalue");
		expect(line).toContain("Desk");
	});

	it("says why a lock, an alarm or a door is always asked about, with or without a line", () => {
		const destructive = { verdict: verdict("destructive") };
		expect(describeCall("ha_control", { service: "lock.unlock", entity_id: "lock.front_door" }, destructive)).toEqual({ line: "Unlock Front door (Hallway)", always: "security" });
		expect(describeCall("ha_control", { service: "lock.unlock", entity_id: "lock.back" }, destructive)).toEqual({ always: "security" });
		expect(describeCall("ha_control", { service: "lock.unlock", entity_id: "lock.front_door" }, destructive, false)).toEqual({ always: "security" });
		// Asked every time for another reason (a member running a script): not this sentence.
		expect(describeCall("ha_control", { service: "script.turn_on", entity_id: "script.bedtime" }, destructive)).toEqual({ line: "Run the script “Bedtime”" });
		expect(describeCall("ha_control", { service: "cover.open_cover", entity_id: "cover.blind" })).toEqual({ line: "Open Blind" });
	});

	it("says nothing for other tools or while Home Assistant is away", () => {
		expect(describeCall("bash", { command: "ls" })).toBeUndefined();
		expect(describeCall("ha_control", { service: "light.turn_on", entity_id: "light.desk" }, {}, false)).toBeUndefined();
	});
});

describe("plain line of ha_config", () => {
	it.each<[Record<string, unknown>, string]>([
		[{ action: "automation_set", target_id: "1701", config: { alias: "x" } }, "Change the automation “Morning lights” (new contents below)"],
		[{ action: "automation_set", target_id: "automation.morning", config: {}, kind: "automation" }, "Change the automation “Morning lights” (new contents below)"],
		[{ action: "scene_delete", target_id: "1700" }, "Delete the scene “Movie”"],
		[{ action: "script_delete", target_id: "bedtime" }, "Delete the script “Bedtime”"],
		[{ action: "automation_set", target_id: "brand_new", config: {} }, "Create or replace the automation with id brand_new (contents below)"],
		[{ action: "entity_update", target_id: "light.kitchen", entity_patch: { disabled_by: "user", name: "Cooker" } }, "Change Kitchen: disable it, rename it to “Cooker”"],
		[{ action: "entity_update", target_id: "light.kitchen", entity_patch: { area_id: "hallway" } }, "Change Kitchen: move it to the area Hallway (this may move its whole device)"],
		[{ action: "dashboard_set", target_id: "default", config: {} }, "Replace the default dashboard (new contents below)"],
	])("%j", (args, line) => {
		expect(config(args)).toBe(line);
	});

	it.each<[string, Record<string, unknown>]>([
		["a read", { action: "get", target_id: "1700" }],
		["deleting what Home Assistant shows none of", { action: "scene_delete", target_id: "nope" }],
		["writing over another integration's scene", { action: "scene_set", target_id: "hue-7", config: {} }],
		["deleting another integration's scene by its entity id", { action: "scene_delete", target_id: "scene.relax" }],
		["an entity whose config id is another", { action: "automation_delete", target_id: "night_mode" }],
		["writing over such an entity", { action: "automation_set", target_id: "night_mode", config: {} }],
		["a kind that disagrees with the action", { action: "scene_delete", target_id: "1700", kind: "script" }],
		["a delete that carries contents", { action: "scene_delete", target_id: "1700", config: {} }],
		["a set without contents", { action: "scene_set", target_id: "1700" }],
		["an unknown field of a registry change", { action: "entity_update", target_id: "light.kitchen", entity_patch: { icon: "mdi:x" } }],
		["an unknown area in a registry change", { action: "entity_update", target_id: "light.kitchen", entity_patch: { area_id: "attic" } }],
		["a dashboard path that reads like text", { action: "dashboard_set", target_id: "default and unlock", config: {} }],
	])("no line: %s", (_what, args) => {
		expect(config(args)).toBeUndefined();
	});

	it("marks a deletion, with or without a line", () => {
		const destructive = { verdict: verdict("destructive") };
		expect(describeCall("ha_config", { action: "scene_delete", target_id: "1700" }, destructive)).toEqual({ line: "Delete the scene “Movie”", always: "delete" });
		expect(describeCall("ha_config", { action: "scene_delete", target_id: "nope" }, destructive)).toEqual({ always: "delete" });
	});
});
