/** A room speaker switches the devices of its own room without being asked; every other call is judged as before. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Json } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { compileOwnerPolicy, livePolicy } from "../../src/config/policy.ts";
import { createGuard } from "../../src/guard/index.ts";
import { defaultPolicyDoc, type Policy } from "../../src/guard/policy.ts";
import type { ActorGuardPolicy, GuardInput, HaEntityGuardInfo } from "../../src/guard/types.ts";
import type { SettingsStore } from "../../src/store/settings.ts";

/** Kitchen entities by id, with their device class. */
const entities = new Map<string, HaEntityGuardInfo>(
	["light.k", "switch.k", "fan.k", "climate.k", "humidifier.k", "media_player.k", "vacuum.k", "scene.k", "button.k", "script.k", "input_boolean.k", "lock.k", "alarm_control_panel.k", "cover.plain"].map((id) => [id, { areaId: "kitchen" }]),
);
entities.set("cover.blind", { areaId: "kitchen", deviceClass: "blind" });
entities.set("cover.empty", { areaId: "kitchen", deviceClass: "" });
for (const deviceClass of ["garage", "door", "gate", "damper"]) entities.set(`cover.${deviceClass}`, { areaId: "kitchen", deviceClass });
entities.set("light.bedroom", { areaId: "bedroom" });

const account = (userId: number, role: ActorGuardPolicy["role"], allowedAreas: string[] = []): ActorGuardPolicy => ({ userId, role, allowedAreas, allowedDomains: [], canLocks: false, canAutomations: false });
const accounts = [account(1, "admin"), account(2, "member", ["kitchen"]), account(3, "restricted", ["kitchen"])];

function guardOn(source: () => Policy) {
	const guard = createGuard({ source, auditDir: join(mkdtempSync(join(tmpdir(), "room-switch-")), "audit") });
	guard.setActorPolicy!((id) => accounts.find((a) => a.userId === id));
	guard.setHaEntityLookup!((id) => entities.get(id));
	return guard;
}

const compiled = (change: (doc: ReturnType<typeof defaultPolicyDoc>) => void = () => undefined): Policy => {
	const doc = defaultPolicyDoc();
	change(doc);
	return compileOwnerPolicy(doc);
};
const defaults = compiled();
const guard = guardOn(() => defaults);

const input = (args: Json, over: Partial<GuardInput> = {}): GuardInput => ({ tool: "ha_control", arguments: args, origin: "interactive", conversationId: "c", callId: "k", ...over });
const speaker: Partial<GuardInput> = { satelliteAreaId: "kitchen" };
const judged = (g: typeof guard, args: Json, over: Partial<GuardInput>) => {
	const { action, rule } = g.evaluate(input(args, over));
	return `${action} ${rule}`;
};

const SWITCH = "allow actor.room-switch";
const ASK = "ask tool.label.write";
const RUNNER = "ask actor.runner-ask";
const LOCKS = "deny actor.locks-forbidden";

const named = (service: string, ...ids: string[]): Json => ({ service, entity_id: ids });
const area = (service: string, id = "kitchen"): Json => ({ service, area_id: id });

/** What, the call naming entities, its speaker verdict, the same call by area, its speaker verdict. */
const rows: [string, Json, string, Json, string][] = [
	["a light", named("light.turn_on", "light.k"), SWITCH, area("light.turn_on"), SWITCH],
	["a switch", named("switch.turn_off", "switch.k"), SWITCH, area("switch.turn_off"), SWITCH],
	["a fan", named("fan.turn_on", "fan.k"), SWITCH, area("fan.turn_on"), SWITCH],
	["heating", named("climate.set_temperature", "climate.k"), SWITCH, area("climate.set_temperature"), SWITCH],
	["a humidifier", named("humidifier.turn_on", "humidifier.k"), SWITCH, area("humidifier.turn_on"), SWITCH],
	["a media player", named("media_player.media_pause", "media_player.k"), SWITCH, area("media_player.media_pause"), SWITCH],
	["a vacuum", named("vacuum.start", "vacuum.k"), SWITCH, area("vacuum.start"), SWITCH],
	["a blind", named("cover.open_cover", "cover.blind"), SWITCH, area("cover.open_cover"), LOCKS],
	["a cover without a class", named("cover.open_cover", "cover.plain"), ASK, area("cover.close_cover"), LOCKS],
	["a cover with an empty class", named("cover.open_cover", "cover.empty"), ASK, area("cover.toggle"), LOCKS],
	["a garage", named("cover.open_cover", "cover.garage"), LOCKS, area("cover.stop_cover"), LOCKS],
	["a door", named("cover.open_cover", "cover.door"), LOCKS, area("homeassistant.turn_on"), LOCKS],
	["a gate", named("homeassistant.toggle", "cover.gate"), LOCKS, area("homeassistant.toggle"), LOCKS],
	["a damper", named("cover.close_cover", "cover.damper"), LOCKS, area("homeassistant.turn_off"), LOCKS],
	["a lock", named("lock.unlock", "lock.k"), LOCKS, area("lock.unlock"), LOCKS],
	["an alarm", named("alarm_control_panel.alarm_disarm", "alarm_control_panel.k"), LOCKS, area("alarm_control_panel.alarm_disarm"), LOCKS],
	["an admin service", named("update.install", "light.k"), "deny actor.service-forbidden", area("mqtt.publish"), "deny actor.service-forbidden"],
	["a scene", named("scene.turn_on", "scene.k"), RUNNER, area("scene.turn_on"), "deny actor.target"],
	["a button", named("button.press", "button.k"), RUNNER, area("button.press"), "deny actor.target"],
	["a script", named("script.turn_on", "script.k"), "deny actor.runner-forbidden", area("script.turn_on"), "deny actor.target"],
	["a domain not on the list", named("input_boolean.turn_on", "input_boolean.k"), ASK, area("input_boolean.turn_on"), ASK],
	["such a domain through homeassistant", named("homeassistant.turn_on", "input_boolean.k"), ASK, area("number.set_value"), ASK],
	["a listed device through homeassistant", named("homeassistant.turn_on", "light.k", "switch.k", "cover.blind"), SWITCH, area("light.toggle"), SWITCH],
	["one unlisted device among listed ones", named("homeassistant.turn_off", "light.k", "input_boolean.k"), ASK, { service: "light.turn_on", entity_id: "switch.k", area_id: "kitchen" }, ASK],
	["another domain's service", named("switch.turn_on", "light.k"), ASK, { service: "tts.speak", entity_id: "media_player.k" }, ASK],
	["a cover without a class through homeassistant", named("homeassistant.turn_on", "cover.plain"), ASK, { service: "cover.open_cover", entity_id: "cover.plain", area_id: "kitchen" }, LOCKS],
	["players grouped through data", { service: "media_player.join", entity_id: "media_player.k", data: { group_members: ["media_player.other"] } }, ASK, { service: "media_player.join", area_id: "kitchen", data: { group_members: "media_player.other" } }, ASK],
	["a fan set", named("fan.set_percentage", "fan.k"), SWITCH, area("fan.oscillate"), SWITCH],
	["a heating mode", named("climate.set_hvac_mode", "climate.k"), SWITCH, area("climate.set_preset_mode"), SWITCH],
	["a humidifier mode", named("humidifier.set_mode", "humidifier.k"), SWITCH, area("humidifier.set_humidity"), SWITCH],
	["volume and source", named("media_player.volume_set", "media_player.k"), SWITCH, area("media_player.select_source"), SWITCH],
	["a vacuum sent home", named("vacuum.return_to_base", "vacuum.k"), SWITCH, area("vacuum.pause"), SWITCH],
	["a blind set", named("cover.set_cover_position", "cover.blind"), SWITCH, area("cover.set_cover_tilt_position"), LOCKS],
	["rooms to clean", { service: "vacuum.clean_area", entity_id: "vacuum.k", data: { cleaning_area_id: ["bedroom"] } }, ASK, { service: "vacuum.clean_area", area_id: "kitchen", data: { cleaning_area_id: ["bedroom"] } }, ASK],
	["a raw vacuum command", named("vacuum.send_command", "vacuum.k"), ASK, area("vacuum.send_command"), ASK],
	["something played by address", named("media_player.play_media", "media_player.k"), ASK, area("media_player.play_media"), ASK],
	["players ungrouped", named("media_player.unjoin", "media_player.k"), ASK, area("media_player.unjoin"), ASK],
	["a service nobody listed", named("light.new_service", "light.k"), ASK, area("switch.new_service"), ASK],
	["such a service through homeassistant", named("homeassistant.update_entity", "light.k"), "deny actor.service-forbidden", area("homeassistant.update_entity"), LOCKS],
	["another room", named("light.turn_on", "light.bedroom"), "deny actor.area", area("light.turn_on", "bedroom"), "deny actor.area"],
];

describe("a room speaker's ha_control under the default policy", () => {
	it.each(rows)("%s", (_what, byName, nameVerdict, byArea, areaVerdict) => {
		expect(judged(guard, byName, speaker)).toBe(nameVerdict);
		expect(judged(guard, byArea, speaker)).toBe(areaVerdict);
	});

	it("says why nobody was asked, and keeps the data of a plain call", () => {
		const verdict = guard.evaluate(input({ service: "light.turn_on", entity_id: "light.k", data: { brightness_pct: 40, effect: "colorloop" } }, speaker));
		expect(verdict).toEqual({ action: "allow", class: "write", rule: "actor.room-switch", reason: "A room speaker switches the devices of its own room without asking." });
	});

	it("is for ha_control in a chat only", () => {
		const call = named("light.turn_on", "light.k");
		expect(judged(guard, call, { ...speaker, tool: "ha_config" })).toBe("deny actor.tool");
		expect(judged(guard, call, { ...speaker, tool: "ha_history" })).toMatch(/^allow tool\./);
		expect(judged(guard, call, { ...speaker, origin: "unattended" })).toBe("deny tool.label.write");
		// Even another tool a speaker has, raised to a change and given the same arguments, is not switched through.
		const raised = guardOn(() => defaults);
		raised.setToolFloor!(() => "write");
		expect(judged(raised, call, { ...speaker, tool: "show" })).toBe(ASK);
	});

	it("leaves a deny, a destructive and an unknown call of the owner's policy as they are", () => {
		const call = named("light.turn_on", "light.k");
		const denies = guardOn(() => compiled((doc) => (doc.interactive.write.prod = "deny")));
		expect(judged(denies, call, speaker)).toBe("deny tool.label.write");
		const raised = guardOn(() => defaults);
		raised.setToolFloor!(() => "destructive");
		expect(judged(raised, call, speaker)).toBe("ask tool.label.destructive");
		// A policy without the server's own labels does not know the tool.
		const unlabelled = createGuard({ auditDir: join(mkdtempSync(join(tmpdir(), "room-switch-")), "audit") });
		unlabelled.setHaEntityLookup!((id) => entities.get(id));
		expect(judged(unlabelled, call, speaker)).toBe("ask tool.unknown");
	});

	it("asks while the saved rules cannot be read, which the compiled policy says itself", () => {
		const saved = (unreadable: boolean) => ({ get: () => ({ value: defaultPolicyDoc(), revision: 1, updatedAt: 1, ...(unreadable ? { unreadable: { section: "policy", reason: "broken", keys: [] } } : {}) }) }) as unknown as SettingsStore;
		expect(livePolicy(saved(false))().unreadable).toBeUndefined();
		const broken = livePolicy(saved(true));
		expect(broken().unreadable).toBe(true);
		expect(judged(guardOn(broken), named("light.turn_on", "light.k"), speaker)).toBe(ASK);
		// The flag decides, not another value the stand-in happens to set.
		expect(judged(guardOn(() => ({ ...defaults, grants: { minutes: 0, idleMinutes: 0 } })), named("light.turn_on", "light.k"), speaker)).toBe(SWITCH);
	});
});

describe("the same calls typed", () => {
	/** By an admin, a member and a restricted account. The snapshot was recorded with the guard from before room speakers switched anything. */
	const before = (g: typeof guard, args: Json) => accounts.map((a) => judged(g, args, { userId: a.userId }));

	it("give the same verdicts as the guard did before", () => {
		const table = Object.fromEntries(rows.map(([what, byName, , byArea]) => [what, [before(guard, byName).join(" | "), before(guard, byArea).join(" | ")]]));
		expect(table).toMatchSnapshot();
	});
});
