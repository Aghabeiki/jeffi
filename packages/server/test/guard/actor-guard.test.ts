import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ConversationSummary, Json, UserRole } from "@jeffi/shared/protocol";
import type { Conversation } from "@earendil-works/pi-durable";
import { assertRunIsTheirs, conversationsFor } from "../../src/api/frames.ts";
import { updateConversation } from "../../src/api/conversation-update.ts";
import { seesWholeHome } from "../../src/auth/household.ts";
import { createGuard } from "../../src/guard/index.ts";
import type { ActorGuardPolicy, GuardInput, HaEntityGuardInfo } from "../../src/guard/types.ts";
import { canAccessConversation, ConversationMetaDoc, grantCovers, grantDeadline, type ConversationMeta, type StandingGrant } from "../../src/harness/docs.ts";
import type { AgentRuntime } from "../../src/harness/runtime.ts";

const actors = new Map<number, ActorGuardPolicy>();
const entities = new Map<string, HaEntityGuardInfo>([
	["light.kitchen", { areaId: "kitchen" }],
	["light.bedroom", { areaId: "master_bedroom" }],
	["light.hall", {}],
	["lock.front_door", { areaId: "kitchen" }],
	["alarm_control_panel.home", { areaId: "kitchen" }],
	["cover.garage_door", { areaId: "kitchen", deviceClass: "garage" }],
	["cover.blind", { areaId: "kitchen", deviceClass: "blind" }],
	["cover.plain", { areaId: "kitchen" }],
	["cover.shutter", { areaId: "kitchen", deviceClass: "shutter" }],
	["cover.vent", { areaId: "kitchen", deviceClass: "damper" }],
	["cover.side_gate", { areaId: "kitchen", deviceClass: "Gate" }],
	["script.kitchen_lights", { areaId: "kitchen" }],
	["script.unlock_all", {}],
	["button.kitchen_bell", { areaId: "kitchen" }],
	["automation.night", { areaId: "kitchen" }],
	["update.core", {}],
]);
const policy = (id: number, over: Partial<ActorGuardPolicy> = {}): ActorGuardPolicy => ({ userId: id, role: "member", allowedAreas: [], allowedDomains: [], canLocks: false, canAutomations: false, ...over });
actors.set(1, policy(1, { role: "admin" }));
actors.set(2, policy(2, { allowedAreas: ["kitchen"] }));
actors.set(3, policy(3, { role: "restricted" }));
actors.set(4, policy(4, { role: "restricted", allowedAreas: ["kitchen"] }));
actors.set(5, policy(5, { allowedAreas: ["kitchen"], canLocks: true }));
actors.set(6, policy(6, { allowedAreas: ["kitchen"], disabled: true }));
actors.set(7, policy(7, { allowedAreas: ["kitchen"], canAutomations: true, allowedDomains: ["light"] }));
actors.set(8, policy(8, { canAutomations: true }));
actors.set(9, policy(9, { allowedAreas: ["kitchen"], canLocks: true }));
actors.set(10, policy(10, { allowedDomains: ["light"] }));
actors.set(12, policy(12, { canLocks: true }));
actors.set(13, policy(13));
actors.set(14, policy(14, { allowedAreas: ["kitchen"], allowedDomains: ["light"], canLocks: true }));
actors.set(16, policy(16, { canAutomations: true, canLocks: true }));
actors.set(15, policy(15, { role: "restricted", allowedAreas: ["kitchen"], canLocks: true }));

const guard = createGuard({ auditDir: join(mkdtempSync(join(tmpdir(), "actor-")), "audit") });
guard.setActorPolicy?.((id) => actors.get(id));
guard.setHaEntityLookup?.((id) => entities.get(id));

const run = (userId: number, tool: string, args: Json = {}, household = false) => {
	const input: GuardInput = { tool, arguments: args, origin: "interactive", conversationId: "c", callId: "k", userId, ...(household ? { household } : {}) };
	return guard.evaluate(input);
};

describe("actor sandbox", () => {
	it("blocks a member from every non-HA tool, an admin from none", () => {
		for (const tool of ["bash", "read", "write", "hosts", "vault_list", "browser", "mcp__x__y", "memory_save", "memory_search"]) {
			const v = run(2, tool, { command: "ls", path: "/x" });
			expect([tool, v.action, v.rule]).toEqual([tool, "deny", "actor.tool"]);
		}
		expect(run(1, "hosts").rule).not.toMatch(/^actor\./);
	});

	it("denies a disabled or unknown account", () => {
		expect(run(6, "ha_entities").rule).toBe("actor.disabled");
		expect(run(99, "ha_entities").rule).toBe("actor.disabled");
	});

	it("gates ha_trace and ha_config on canAutomations", () => {
		expect(run(2, "ha_trace", {}).rule).toBe("actor.tool");
		expect(run(7, "ha_trace", {}).rule).not.toMatch(/^actor\./);
	});

	it("refuses ha_trace by voice, whoever speaks", () => {
		for (const userId of [undefined, 1, 7]) expect(guard.evaluate({ tool: "ha_trace", arguments: {}, origin: "interactive", conversationId: "c", callId: "k", userId, satelliteAreaId: "kitchen" }).rule).toBe("actor.tool");
	});

	it("refuses device-action locks, templates and core command domains in a member's ha_config", () => {
		expect(run(8, "ha_config", { action: "automation_set", config: { action: [{ device_id: "abc", domain: "lock", type: "unlock" }] } }).rule).toBe("actor.config-system");
		expect(run(8, "ha_config", { action: "automation_set", config: { action: [{ service: "homeassistant.turn_off", data: {} }] } }).rule).toBe("actor.locks-forbidden");
		expect(run(8, "ha_config", { action: "automation_set", config: { condition: [{ condition: "template", value_template: "{{ true }}" }] } }).rule).toBe("actor.config-system");
		expect(run(8, "ha_config", { action: "automation_set", config: { action: [{ service: "shell_command.rm" }] } }).rule).toBe("actor.config-domain");
		expect(run(8, "ha_config", { action: "automation_set", config: { action: [{ service: "hassio.addon_stdin" }] } }).rule).toBe("actor.config-domain");
	});

	it("judges admin service domains by position, not by any word in the config", () => {
		const set = (config: Json) => run(8, "ha_config", { action: "automation_set", config }).rule;
		expect(set({ alias: "Update lights", description: "Backup the evening scene", action: [{ service: "light.turn_on", entity_id: "light.kitchen" }] })).toBe("actor.config-ask");
		expect(set({ action: [{ service: "update.install", target: { entity_id: "update.core" } }] })).toBe("actor.config-domain");
		expect(set({ action: [{ action: "backup.create" }] })).toBe("actor.config-domain");
		expect(set({ action: [{ domain: "update", type: "install" }] })).toBe("actor.config-domain");
		expect(set({ action: [{ service: "shell_command.x" }] })).toBe("actor.config-domain");
		expect(set({ action: [{ sequence: [{ action: "hassio.addon_restart" }] }] })).toBe("actor.config-domain");
		expect(set({ action: [{ service: "light.turn_on", entity_id: "light.a, update.core" }] })).toBe("actor.config-domain");
	});

	it("never gives a member homeassistant.stop/restart, device actions or templates in ha_config, canLocks or not; one admin-domain list", () => {
		const set = (config: Json) => run(16, "ha_config", { action: "automation_set", config });
		expect(set({ action: [{ service: "homeassistant.restart" }] }).rule).toBe("actor.config-system");
		expect(set({ action: [{ service: "homeassistant.stop" }] }).rule).toBe("actor.config-system");
		expect(set({ action: [{ device_id: "abc", domain: "light", type: "turn_on" }] }).rule).toBe("actor.config-system");
		expect(set({ action: [{ service: "light.turn_on", data: { brightness_template: "{% if true %}9{% endif %}" } }] }).rule).toBe("actor.config-system");
		expect(set({ condition: [{ condition: "template", value_template: "{{ true }}" }] }).rule).toBe("actor.config-system");
		for (const svc of ["recorder.purge", "backup.create", "mqtt.publish", "update.install", "persistent_notification.create"]) expect([svc, set({ action: [{ service: svc }] }).rule]).toEqual([svc, "actor.config-domain"]);
		expect(set({ action: [{ service: "light.turn_on", entity_id: "light.kitchen" }] }).action).toBe("ask");
		expect(run(16, "ha_config", { action: "get", target_id: "automation.x" }).rule).not.toBe("actor.config-ask");
	});

	it("denies dashboards to a non-admin with canAutomations before any approval prompt", () => {
		expect(run(8, "ha_config", { action: "dashboard_set", target_id: "default", config: {} }).rule).toBe("actor.config-dashboard");
		expect(run(8, "ha_config", { action: "get", target_id: "default" }).rule).toBe("actor.config-dashboard");
		expect(run(8, "ha_config", { action: "get", kind: "dashboard", target_id: "x.y" }).rule).toBe("actor.config-dashboard");
		expect(run(8, "ha_config", { action: "get", target_id: "automation.x" }).rule).not.toBe("actor.config-ask");
	});

	it("allows an area-scoped member only entity_update and get in ha_config", () => {
		const scoped = policy(11, { allowedAreas: ["kitchen"], canAutomations: true });
		actors.set(11, scoped);
		for (const action of ["automation_set", "automation_delete", "script_set", "scene_set", "scene_delete", "config_check"]) {
			expect([action, run(11, "ha_config", { action, target_id: "x", config: {} }).rule]).toEqual([action, "actor.config-scoped"]);
		}
		expect(run(11, "ha_config", { action: "entity_update", target_id: "light.kitchen", entity_patch: { name: "x" } }).action).toBe("ask");
	});

	it("blocks a restricted person with no areas from every HA call", () => {
		for (const tool of ["ha_entities", "ha_history", "ha_control", "ha_camera_snapshot"]) expect(run(3, tool, { entity_id: "light.kitchen" }).rule).toBe("actor.no-areas");
	});

	it("allows the kitchen (own or inherited area), denies other and unassigned areas", () => {
		expect(run(4, "ha_control", { entity_id: "light.kitchen" }).rule).not.toMatch(/^actor\./);
		expect(run(2, "ha_control", { target: { entity_id: ["light.kitchen"] } }).rule).not.toMatch(/^actor\./);
		expect(run(2, "ha_control", { entity_id: "light.bedroom" }).rule).toBe("actor.area");
		expect(run(2, "ha_control", { entity_id: "light.hall" }).rule).toBe("actor.area");
		expect(run(2, "ha_control", { entity_id: "light.unknown" }).rule).toBe("actor.area");
		expect(run(2, "ha_history", { entity_ids: ["light.kitchen", "light.bedroom"] }).rule).toBe("actor.area");
		expect(run(2, "ha_control", { domain: "light", area_id: "master_bedroom" }).rule).toBe("actor.area");
		expect(run(2, "ha_entities", { area_id: "master_bedroom" }).rule).toBe("actor.area");
		expect(run(2, "ha_entities", { area_id: "kitchen" }).rule).not.toMatch(/^actor\./);
	});

	it("refuses an all-home control call for a scoped person", () => {
		expect(run(2, "ha_control", {}).rule).toBe("actor.target");
		expect(run(2, "ha_camera_snapshot", {}).rule).toBe("actor.target");
	});

	it("enforces allowed domains", () => {
		expect(run(7, "ha_control", { entity_id: "light.kitchen" }).rule).not.toMatch(/^actor\./);
		expect(run(7, "ha_control", { entity_id: "cover.blind" }).rule).toBe("actor.domain");
		expect(run(7, "ha_control", { area_id: "kitchen", domain: "switch" }).rule).toBe("actor.domain");
	});

	it("denies locks, alarms and garage doors without canLocks, and asks (destructive) with it", () => {
		for (const id of ["lock.front_door", "alarm_control_panel.home", "cover.garage_door"]) {
			expect(run(2, "ha_control", { entity_id: id }).rule).toBe("actor.locks-forbidden");
			const v = run(5, "ha_control", { entity_id: id });
			expect([id, v.action, v.class]).toEqual([id, "ask", "destructive"]);
		}
		expect(run(2, "ha_control", { entity_id: "cover.blind" }).rule).not.toBe("actor.locks-forbidden");
	});
});

describe("actor sandbox bypass attempts", () => {
	it("refuses device, floor and label targets, and any other target key", () => {
		for (const args of [
			{ device_id: "abc" },
			{ floor_id: "ground" },
			{ label_id: "x", entity_id: "light.kitchen" },
			{ target: { device_id: "abc" } },
			{ target: { floor_id: "ground", area_id: "kitchen" } },
			{ target: { label_id: "x" } },
			{ target: { anything: "else", entity_id: "light.kitchen" } },
		] as Json[]) {
			expect([JSON.stringify(args), run(2, "ha_control", args).rule]).toEqual([JSON.stringify(args), "actor.target-unsupported"]);
		}
		expect(run(2, "ha_control", { target: { entity_id: "light.kitchen" } }).rule).not.toMatch(/^actor\./);
	});

	it("does not let a service-only call or a contradicting domain/service pair through", () => {
		expect(run(2, "ha_control", { service: "unlock", area_id: "kitchen" }).rule).toBe("actor.domain-invalid");
		expect(run(2, "ha_control", { domain: "light", service: "lock.unlock", area_id: "kitchen" }).rule).toBe("actor.domain-invalid");
		expect(run(5, "ha_control", { domain: "light", service: "lock.unlock", area_id: "kitchen" }).rule).toBe("actor.domain-invalid");
		expect(run(2, "ha_control", { domain: "light", service: "light.turn_on", area_id: "kitchen" }).rule).not.toMatch(/^actor\./);
	});

	it("a mixed entity and area cover call, or a homeassistant.* call, is still a security target", () => {
		expect(run(2, "ha_control", { service: "cover.open_cover", entity_id: "cover.blind", area_id: "kitchen" }).rule).toBe("actor.locks-forbidden");
		expect(run(2, "ha_control", { domain: "homeassistant", service: "toggle", area_id: "kitchen" }).rule).toBe("actor.locks-forbidden");
		expect(run(2, "ha_control", { domain: "homeassistant", service: "turn_on", entity_id: "lock.front_door" }).rule).toBe("actor.locks-forbidden");
		expect(run(1, "ha_control", { service: "cover.open_cover", entity_id: "cover.blind", area_id: "garage" }).class).toBe("destructive");
		expect(run(1, "ha_control", { domain: "homeassistant", service: "toggle", area_id: "garage" }).class).toBe("destructive");
		expect(run(10, "ha_control", { domain: "homeassistant", service: "turn_on", entity_id: "switch.x" }).rule).toBe("actor.domain");
		expect(run(10, "ha_control", { domain: "homeassistant", service: "toggle", area_id: "kitchen" }).rule).toBe("actor.domain");
		expect(run(10, "ha_control", { domain: "homeassistant", service: "turn_on", entity_id: "light.kitchen" }).rule).not.toBe("actor.domain");
	});

	it("treats a cover by area, or any cover of unknown class, as a lock-grade target", () => {
		expect(run(2, "ha_control", { domain: "cover", service: "open_cover", area_id: "kitchen" }).rule).toBe("actor.locks-forbidden");
		expect(run(2, "ha_control", { service: "cover.open_cover", area_id: "kitchen" }).rule).toBe("actor.locks-forbidden");
		const asked = run(9, "ha_control", { domain: "cover", service: "open_cover", area_id: "kitchen" });
		expect([asked.action, asked.class]).toEqual(["ask", "destructive"]);
		expect(run(2, "ha_control", { entity_id: "cover.unregistered" }).rule).toBe("actor.locks-forbidden");
	});

	it("normalizes case and whitespace before checking", () => {
		expect(run(2, "ha_control", { entity_id: "LOCK.front_door" }).rule).toBe("actor.locks-forbidden");
		expect(run(2, "ha_control", { entity_id: "  Lock.Front_Door " }).rule).toBe("actor.locks-forbidden");
		expect(run(2, "ha_control", { domain: " LOCK ", area_id: "Kitchen" }).rule).toBe("actor.locks-forbidden");
		expect(run(2, "ha_control", { service: "Lock.Unlock", area_id: "KITCHEN" }).rule).toBe("actor.locks-forbidden");
		expect(run(2, "ha_control", { entity_id: "ALARM_CONTROL_PANEL.home" }).rule).toBe("actor.locks-forbidden");
		expect(run(2, "ha_control", { entity_id: "Light.Kitchen" }).rule).not.toMatch(/^actor\./);
	});

	it("requires a matching domain for every call when the account has allowed domains", () => {
		expect(run(10, "ha_control", { area_id: "kitchen" }).rule).toBe("actor.domain-invalid");
		expect(run(10, "ha_camera_snapshot", { area_id: "kitchen" }).rule).toBe("actor.domain");
		expect(run(10, "ha_control", { area_id: "kitchen", domain: "light" }).rule).not.toMatch(/^actor\./);
		expect(run(10, "ha_control", { area_id: "kitchen", domain: "switch" }).rule).toBe("actor.domain");
		expect(run(10, "ha_control", { entity_id: "light.kitchen", domain: "switch" }).rule).toBe("actor.domain");
	});

	it("refuses whole-home ha_history for a scoped person", () => {
		for (const id of [2, 4, 7, 10]) expect([id, run(id, "ha_history", {}).rule]).toEqual([id, "actor.target"]);
		expect(run(2, "ha_history", { area_id: "kitchen" }).rule).toBe("actor.target");
		expect(run(2, "ha_history", { entity_ids: ["light.kitchen"] }).rule).not.toMatch(/^actor\./);
		expect(run(8, "ha_history", {}).rule).not.toMatch(/^actor\./);
	});

	it("asks for every member ha_config, and refuses deletes and security references without canLocks", () => {
		const verdict = run(8, "ha_config", { action: "automation_set", config: { trigger: "light.kitchen" } });
		expect([verdict.action, verdict.class]).toEqual(["ask", "destructive"]);
		expect(run(8, "ha_config", { action: "automation_delete", id: "x" }).rule).toBe("actor.config-delete");
		expect(run(8, "ha_config", { action: "automation_set", config: { action: [{ service: "lock.unlock" }] } }).rule).toBe("actor.locks-forbidden");
		expect(run(8, "ha_config", { action: "automation_set", config: { entity_id: "ALARM_CONTROL_PANEL.home" } }).rule).toBe("actor.locks-forbidden");
		expect(run(8, "ha_config", { action: "automation_set", config: { entity_id: "cover.garage_door" } }).rule).toBe("actor.locks-forbidden");
	});

	it("limits everyone, an admin too, to the shared Home Assistant tools in a household chat", () => {
		for (const tool of ["bash", "read", "memory_search", "hosts", "vault_list", "mcp__x__y", "ha_config", "ha_trace"]) {
			for (const id of [1, 7]) {
				const v = run(id, tool, { command: "ls" }, true);
				expect([id, tool, v.action, v.rule]).toEqual([id, tool, "deny", "actor.tool"]);
			}
		}
		expect(run(1, "ha_entities", {}, true).rule).not.toMatch(/^actor\./);
		expect(run(1, "ha_control", { entity_id: "light.kitchen" }, true).rule).not.toMatch(/^actor\./);
		expect(run(1, "bash", { command: "ls" }).rule).not.toBe("actor.tool");
	});
});

describe("actor sandbox fails closed", () => {
	it("denies a call with a userId when no account resolver is wired; a call without one is not sandboxed", () => {
		const bare = createGuard({ auditDir: join(mkdtempSync(join(tmpdir(), "actor-bare-")), "audit") });
		const input = (extra: Partial<GuardInput>): GuardInput => ({ tool: "ha_entities", arguments: {}, origin: "interactive", conversationId: "c", callId: "k", ...extra });
		for (const userId of [1, 2, 0]) expect(bare.evaluate(input({ userId }))).toMatchObject({ action: "deny", rule: "actor.unconfigured" });
		expect(bare.evaluate(input({ userId: 1, tool: "bash", arguments: { command: "ls" } })).rule).toBe("actor.unconfigured");
		expect(bare.evaluate(input({})).rule).not.toMatch(/^actor\./);
		// A satellite has no userId: its own room-only policy still applies.
		expect(bare.evaluate(input({ satelliteAreaId: "kitchen", tool: "bash" })).rule).toBe("actor.tool");
	});
});

describe("ha_control service policy for non-admins", () => {
	it("refuses admin and system service domains, by service or by entity", () => {
		for (const args of [
			{ domain: "hassio", service: "addon_stop" },
			{ service: "shell_command.wipe" },
			{ service: "python_script.run" },
			{ service: "rest_command.open_gate" },
			{ service: "recorder.purge" },
			{ service: "backup.create" },
			{ service: "system_log.clear" },
			{ service: "persistent_notification.create" },
			{ service: "mqtt.publish" },
			{ service: "update.install", entity_id: "update.core" },
			{ domain: "homeassistant", service: "turn_on", entity_id: "update.core" },
		] as Json[]) {
			for (const id of [8, 12, 13]) expect([id, JSON.stringify(args), run(id, "ha_control", args).rule]).toEqual([id, JSON.stringify(args), "actor.service-forbidden"]);
		}
		expect(run(1, "ha_control", { service: "update.install", entity_id: "update.core" }).rule).not.toMatch(/^actor\./);
	});

	it("allows homeassistant.* only as turn_on/turn_off/toggle on named entities", () => {
		for (const service of ["stop", "restart", "check_config", "reload_all", "reload_core_config", "save_persistent_states", "update_entity"]) {
			expect([service, run(12, "ha_control", { domain: "homeassistant", service, entity_id: "light.kitchen" }).rule]).toEqual([service, "actor.service-forbidden"]);
			expect([service, run(13, "ha_control", { service: `homeassistant.${service}` }).rule]).toEqual([service, "actor.service-forbidden"]);
		}
		expect(run(12, "ha_control", { domain: "homeassistant", service: "toggle", area_id: "kitchen" }).rule).toBe("actor.target");
		expect(run(12, "ha_control", { domain: "homeassistant", service: "toggle", entity_id: "light.kitchen", area_id: "kitchen" }).rule).toBe("actor.target");
		expect(run(13, "ha_control", { domain: "homeassistant", service: "turn_on", entity_id: "light.kitchen" }).rule).not.toMatch(/^actor\./);
		// An entity it names in another area or a lock is still judged as that entity.
		expect(run(2, "ha_control", { domain: "homeassistant", service: "turn_on", entity_id: "light.bedroom" }).rule).toBe("actor.area");
		expect(run(13, "ha_control", { domain: "homeassistant", service: "turn_off", entity_id: "lock.front_door" }).rule).toBe("actor.locks-forbidden");
	});

	it("switches automations on, off or reloads them only with canAutomations, by any route", () => {
		for (const args of [
			{ service: "automation.turn_off", entity_id: "automation.night" },
			{ service: "automation.turn_on", entity_id: "automation.night" },
			{ service: "automation.toggle", entity_id: "automation.night" },
			{ service: "automation.reload" },
			{ domain: "homeassistant", service: "turn_off", entity_id: "automation.night" },
		] as Json[]) {
			expect([JSON.stringify(args), run(13, "ha_control", args).rule]).toEqual([JSON.stringify(args), "actor.automation-switch"]);
			expect([JSON.stringify(args), run(8, "ha_control", args).rule]).not.toEqual([JSON.stringify(args), "actor.automation-switch"]);
		}
		expect(run(8, "ha_control", { service: "automation.turn_off", entity_id: "automation.night" }).rule).not.toMatch(/^actor\./);
	});

	it("asks per call for a script, scene, automation run or button press without canLocks, and refuses indirect forms", () => {
		for (const args of [
			{ service: "script.turn_on", entity_id: "script.unlock_all" },
			{ service: "scene.turn_on", entity_id: "scene.away" },
			{ service: "automation.trigger", entity_id: "automation.night" },
			{ service: "button.press", entity_id: "button.kitchen_bell" },
			{ service: "input_button.press", entity_id: "input_button.go" },
			{ domain: "homeassistant", service: "turn_on", entity_id: "script.unlock_all" },
		] as Json[]) {
			const v = run(13, "ha_control", args);
			expect([JSON.stringify(args), v.action, v.class, v.rule]).toEqual([JSON.stringify(args), "ask", "destructive", "actor.runner-ask"]);
			expect([JSON.stringify(args), run(12, "ha_control", args).rule]).not.toEqual([JSON.stringify(args), "actor.runner-ask"]);
		}
		expect(run(13, "ha_control", { service: "script.unlock_all" }).rule).toBe("actor.service-forbidden");
		expect(run(13, "ha_control", { service: "script.unlock_all", entity_id: "script.unlock_all" }).rule).toBe("actor.service-forbidden");
		expect(run(13, "ha_control", { service: "scene.apply", entity_id: "scene.away", data: { entities: { "lock.front_door": "unlocked" } } }).rule).toBe("actor.service-forbidden");
		expect(run(13, "ha_control", { service: "scene.create", entity_id: "scene.x" }).rule).toBe("actor.service-forbidden");
		expect(run(13, "ha_control", { service: "script.reload" }).rule).toBe("actor.service-forbidden");
		expect(run(13, "ha_control", { service: "script.turn_on", area_id: "kitchen" }).rule).toBe("actor.target");
		expect(run(13, "ha_control", { service: "button.press", entity_id: "button.kitchen_bell", area_id: "kitchen" }).rule).toBe("actor.target");
		expect(run(13, "ha_control", { service: "script.turn_on", entity_id: "light.kitchen" }).rule).toBe("actor.domain-invalid");
		expect(run(13, "ha_control", { service: "light.turn_on", entity_id: "script.unlock_all" }).rule).toBe("actor.domain-invalid");
		expect(run(13, "ha_control", { service: "script.turn_on", entity_id: ["script.unlock_all", "light.kitchen"] }).rule).toBe("actor.domain-invalid");
		expect(run(1, "ha_control", { service: "script.unlock_all" }).rule).not.toMatch(/^actor\./);
	});

	it("keeps an area-scoped person's runner inside their rooms; a restricted one may not run scripts or automations without canLocks", () => {
		expect(run(2, "ha_control", { service: "script.turn_on", entity_id: "script.unlock_all" }).rule).toBe("actor.area");
		expect(run(2, "ha_control", { service: "script.turn_on", entity_id: "script.kitchen_lights" }).rule).toBe("actor.runner-ask");
		expect(run(5, "ha_control", { service: "script.turn_on", entity_id: "script.kitchen_lights" }).rule).not.toMatch(/^actor\./);
		expect(run(4, "ha_control", { service: "script.turn_on", entity_id: "script.kitchen_lights" }).rule).toBe("actor.runner-forbidden");
		expect(run(4, "ha_control", { service: "automation.trigger", entity_id: "automation.night" }).rule).toBe("actor.runner-forbidden");
		expect(run(4, "ha_control", { service: "button.press", entity_id: "button.kitchen_bell" })).toMatchObject({ action: "ask", class: "destructive", rule: "actor.runner-ask" });
		expect(run(15, "ha_control", { service: "script.turn_on", entity_id: "script.kitchen_lights" }).rule).not.toMatch(/^actor\./);
	});

	it("lets 'May operate locks' pass the guard on an account limited to some domains (ha/scope.ts re-checks at execute)", () => {
		for (const id of ["lock.front_door", "alarm_control_panel.home"]) {
			expect([id, run(10, "ha_control", { entity_id: id }).rule]).toEqual([id, "actor.domain"]);
			const v = run(14, "ha_control", { entity_id: id });
			expect([id, v.action, v.class, v.rule]).toEqual([id, "ask", "destructive", "actor.security-target"]);
		}
		expect(run(14, "ha_control", { entity_id: "light.kitchen" }).rule).not.toMatch(/^actor\./);
		expect(run(14, "ha_control", { entity_id: "switch.kitchen" }).rule).toBe("actor.domain");
	});

	it("treats only garage, door, gate and damper covers (and unregistered ones) as lock-grade, for an admin too", () => {
		for (const id of ["cover.blind", "cover.plain", "cover.shutter"]) {
			expect(run(2, "ha_control", { service: "cover.open_cover", entity_id: id }).rule).not.toMatch(/^actor\./);
			expect(run(1, "ha_control", { service: "cover.open_cover", entity_id: id }).class).not.toBe("destructive");
		}
		for (const id of ["cover.garage_door", "cover.vent", "cover.side_gate", "cover.unregistered"]) {
			expect([id, run(2, "ha_control", { service: "cover.open_cover", entity_id: id }).rule]).toEqual([id, "actor.locks-forbidden"]);
			expect([id, run(1, "ha_control", { service: "cover.open_cover", entity_id: id }).class]).toEqual([id, "destructive"]);
		}
	});
});

describe("household conversations and grants", () => {
	const meta = (over: Partial<ConversationMeta> = {}): ConversationMeta => ({ kind: "chat", title: "", origin: "interactive", createdAt: 1, updatedAt: 1, ...over });
	it("canAccessConversation", () => {
		const member = { userId: 2, role: "member" as const };
		expect(canAccessConversation(undefined, { userId: 1, role: "admin" })).toBe(true);
		expect(canAccessConversation(undefined, member)).toBe(false);
		expect(canAccessConversation(meta({ ownerUserId: 2 }), member)).toBe(true);
		expect(canAccessConversation(meta({ ownerUserId: 3 }), member)).toBe(false);
		expect(canAccessConversation(meta({ ownerUserId: 3, visibility: "household" }), member)).toBe(true);
		expect(canAccessConversation(meta({ ownerUserId: 2, kind: "subagent" }), member)).toBe(false);
	});

	it("keeps household chats from restricted and room-limited accounts: listing, prompting and sharing", async () => {
		expect([seesWholeHome({ role: "admin" }), seesWholeHome({ role: "member", allowedAreas: [] })]).toEqual([true, true]);
		expect([seesWholeHome({ role: "member", allowedAreas: ["kitchen"] }), seesWholeHome({ role: "restricted", allowedAreas: [] }), seesWholeHome({ role: "member" }), seesWholeHome(undefined)]).toEqual([false, false, false, false]);
		const summary = (id: string, over: Partial<ConversationSummary>): ConversationSummary => ({ id, kind: "chat", title: id, origin: "interactive", status: "idle", createdAt: 1, updatedAt: 1, ...over }) as ConversationSummary;
		const list = [summary("own", { ownerUserId: 4 }), summary("shared", { ownerUserId: 1, visibility: "household" }), summary("other", { ownerUserId: 2 })];
		expect(conversationsFor(list, { userId: 4, role: "restricted", allowedAreas: ["kitchen"] }).map((c) => c.id)).toEqual(["own"]);
		expect(conversationsFor(list, { userId: 4, role: "member", allowedAreas: ["kitchen"] }).map((c) => c.id)).toEqual(["own"]);
		expect(conversationsFor(list, { userId: 4, role: "member", allowedAreas: [] }).map((c) => c.id)).toEqual(["own", "shared"]);
		expect(conversationsFor(list, { userId: 9, role: "admin" }).map((c) => c.id)).toEqual(["own", "shared", "other"]);

		const people = new Map([[1, { role: "admin" as const, allowedAreas: [] }], [2, { role: "member" as const, allowedAreas: [] }], [4, { role: "restricted" as const, allowedAreas: ["kitchen"] }], [5, { role: "member" as const, allowedAreas: ["kitchen"] }]]);
		const runtime = { harness: { snapshot: async (doc: unknown) => (doc === ConversationMetaDoc ? meta({ ownerUserId: 1, visibility: "household" }) : undefined) }, auth: { actor: (id: number) => people.get(id) } } as unknown as AgentRuntime;
		const conversation = { id: 5 } as unknown as Conversation;
		for (const userId of [4, 5]) await expect(assertRunIsTheirs(runtime, conversation, { userId, role: people.get(userId)!.role }, "submit")).rejects.toThrow("unknown conversation 5");
		for (const userId of [1, 2]) await expect(assertRunIsTheirs(runtime, conversation, { userId, role: people.get(userId)!.role }, "submit")).resolves.toBeUndefined();
	});

	it("fixes a chat's visibility, both ways, once it has an entry", async () => {
		const updates = (over: Partial<ConversationMeta>, entries: number) => {
			const applied: string[] = [];
			const draft: { visibility?: string } = {};
			const runtime = {
				rootId: 1,
				listConversations: async () => [{ id: "5", kind: "chat", title: "x", origin: "interactive", status: "idle", createdAt: 1, updatedAt: 1 }],
				harness: { snapshot: async () => meta(over), commit: async (fn: (tx: unknown) => Promise<void>) => fn({ doc: async () => draft }) },
				conversation: async () => ({ entries: async () => ({ items: Array.from({ length: entries }, () => ({})) }) }),
				conversationPrefs: { rename: () => undefined, setArchived: () => undefined },
				syncConversationTools: async () => void applied.push(draft.visibility ?? "unset"),
			} as unknown as AgentRuntime;
			return { applied, run: (visibility: "private" | "household", actor: { userId: number; role: UserRole; allowedAreas: string[] } = { userId: 2, role: "member", allowedAreas: [] }) => updateConversation(runtime, { conversationId: "5", visibility }, actor) };
		};
		await expect(updates({ ownerUserId: 2, visibility: "household" }, 1).run("private")).rejects.toThrow(/stays shared/);
		await expect(updates({ ownerUserId: 2 }, 1).run("household")).rejects.toThrow(/only an empty chat/);
		const empty = updates({ ownerUserId: 2, visibility: "household" }, 0);
		await empty.run("private");
		expect(empty.applied).toEqual(["private"]);
		await expect(updates({ ownerUserId: 2, visibility: "household" }, 3).run("household")).resolves.toBeUndefined();
		await expect(updates({ ownerUserId: 4, visibility: "household" }, 0).run("private", { userId: 4, role: "restricted", allowedAreas: ["kitchen"] })).rejects.toThrow(/unknown conversation/);
		await expect(updates({ ownerUserId: 2 }, 0).run("household", { userId: 2, role: "member", allowedAreas: ["kitchen"] })).rejects.toThrow(/can't share/);
	});

	it("a grant never covers another user's call, and its idle timer is per user", () => {
		const grant: StandingGrant = { id: "g", conversationId: 5, tool: "ha_control", host: null, class: "write", at: 0, expiresAt: 10_000, callId: "c", grantedBy: 2 };
		const call = (userId: number | undefined) => ({ conversationId: 5, tool: "ha_control", host: undefined, class: "write" as const, run: { entry: 1, ...(userId === undefined ? {} : { userId }) } });
		expect(grantCovers(grant, call(2), 1, 9_000)).toBe(true);
		expect(grantCovers(grant, call(3), 1, 9_000)).toBe(false);
		expect(grantCovers(grant, call(undefined), 1, 9_000)).toBe(false);
		expect(grantCovers({ ...grant, grantedBy: undefined }, call(undefined), 1, 9_000)).toBe(true);
		expect(grantCovers({ ...grant, grantedBy: undefined }, call(2), 1, 9_000)).toBe(false);
		expect(grantDeadline(grant, { "5:3": 5_000, "5": 6_000 }, 1_000)).toBe(1_000);
		expect(grantDeadline(grant, { "5:2": 5_000 }, 1_000)).toBe(6_000);
	});
});

describe("an MCP server opened to household chats", () => {
	const shared = createGuard({ auditDir: join(mkdtempSync(join(tmpdir(), "actor-shared-")), "audit") });
	shared.setActorPolicy?.((id) => actors.get(id));
	shared.setHouseholdMcpTool?.((tool) => tool === "mcp__open__find");
	const rule = (userId: number, tool: string, over: Partial<GuardInput> = {}) =>
		shared.evaluate({ tool, arguments: {}, origin: "interactive", conversationId: "c", callId: "k", userId, household: true, ...over }).rule;

	it("is callable there by everyone who can open such a chat, and reaches nothing else", () => {
		for (const id of [1, 8, 13]) {
			expect(rule(id, "mcp__open__find")).not.toMatch(/^actor\./);
			expect(rule(id, "tool_search")).not.toMatch(/^actor\./);
		}
		for (const tool of ["mcp__other__find", "skill_read", "vault_list", "bash", "memory_search"]) expect([tool, rule(13, tool)]).toEqual([tool, "actor.tool"]);
	});

	it("is not callable by a room speaker, in a private chat, or by restricted and room-limited accounts", () => {
		expect(rule(13, "mcp__open__find", { satelliteAreaId: "kitchen" })).toBe("actor.tool");
		expect(rule(1, "mcp__open__find", { satelliteAreaId: "kitchen" })).toBe("actor.tool");
		expect(rule(13, "mcp__open__find", { household: false })).toBe("actor.tool");
		for (const id of [2, 3, 4]) expect(rule(id, "mcp__open__find")).toBe("actor.tool");
	});

	it("keeps the policy's class and approval: an unlabelled tool still asks", () => {
		expect(shared.evaluate({ tool: "mcp__open__find", arguments: {}, origin: "interactive", conversationId: "c", callId: "k", userId: 13, household: true }).action).toBe("ask");
	});
});
