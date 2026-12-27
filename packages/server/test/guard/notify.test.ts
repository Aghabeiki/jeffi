/** A notification to a phone: who the guard asks, as what, and that nothing lets one go unasked. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileOwnerPolicy } from "../../src/config/policy.ts";
import { createGuard } from "../../src/guard/index.ts";
import { defaultPolicyDoc, type Policy } from "../../src/guard/policy.ts";
import type { ActorGuardPolicy, GuardInput } from "../../src/guard/types.ts";
import { grantCovers, type StandingGrant } from "../../src/harness/docs.ts";

const account = (userId: number, role: ActorGuardPolicy["role"], disabled = false): ActorGuardPolicy => ({ userId, role, disabled, allowedAreas: [], allowedDomains: [], canLocks: true, canAutomations: true });
const ACCOUNTS = [account(1, "admin"), account(2, "member"), account(3, "restricted"), account(4, "admin", true)];

const policy = (change: (doc: ReturnType<typeof defaultPolicyDoc>) => void = () => undefined): Policy => {
	const doc = defaultPolicyDoc();
	change(doc);
	return compileOwnerPolicy(doc);
};
const every = (action: "allow" | "deny") => ({ prod: action, staging: action, lab: action });
function guardOn(active: Policy) {
	const guard = createGuard({ source: () => active, auditDir: join(mkdtempSync(join(tmpdir(), "notify-guard-")), "audit") });
	guard.setActorPolicy!((id) => ACCOUNTS.find((a) => a.userId === id));
	return guard;
}
const input = (args: Record<string, unknown>, over: Partial<GuardInput> = {}): GuardInput => ({ tool: "ha_control", arguments: args as never, origin: "interactive", userId: 1, conversationId: "c", callId: "k", ...over });
const NOTE = { service: "notify.mobile_app_pixel", data: { message: "Test from Jeffi" } };
const ASKED = { action: "ask", class: "destructive", rule: "actor.notify", reason: "A message to a phone cannot be called back." };
const NOT_ITS_WORDS = /lock|door|garage|undo|dry.run|backup/i;

describe("a notification to a phone", () => {
	const guard = guardOn(policy());
	const allowing = guardOn(policy((doc) => void (doc.interactive.destructive = doc.interactive.write = every("allow"))));

	it("asks an admin in their own chat, each call, also where the policy allows it", () => {
		for (const g of [guard, allowing]) {
			const verdict = g.evaluate(input(NOTE));
			expect(verdict).toMatchObject(ASKED);
			expect(`${verdict.reason} ${verdict.hint}`).not.toMatch(NOT_ITS_WORDS);
		}
	});

	it("is never covered by a standing approval for ha_control", () => {
		const grant: StandingGrant = { conversationId: 1, tool: "ha_control", host: "ha:notify", class: "destructive", grantedBy: 1 } as StandingGrant;
		const call = { conversationId: 1, tool: "ha_control", host: "ha:notify", run: { entry: 1, userId: 1 } };
		const verdict = guard.evaluate(input(NOTE));
		expect(grantCovers(grant, { ...call, class: verdict.class }, 0, 1)).toBe(false);
		expect(grantCovers({ ...grant, class: "write" }, { ...call, class: verdict.class }, 0, 1)).toBe(false);
	});

	it("stays denied where the policy denies destructive calls", () => {
		const denying = guardOn(policy((doc) => void (doc.interactive.destructive = every("deny"))));
		const verdict = denying.evaluate(input(NOTE));
		expect(verdict.action).toBe("deny");
		expect(`${verdict.reason} ${verdict.hint}`).not.toMatch(NOT_ITS_WORDS);
	});

	it.each<[string, Partial<GuardInput>, string]>([
		["an unattended run", { origin: "unattended", userId: undefined }, "in an unattended run"],
		["a sub-agent", { subagent: true }, "to a sub-agent"],
		["a run without a person", { userId: undefined }, "without a signed-in admin"],
		["a household chat", { household: true }, "in a chat shared with the household"],
		["voice", { satelliteAreaId: "kitchen", userId: undefined }, "by voice"],
		["a member", { userId: 2 }, "without a signed-in admin"],
		["a limited account", { userId: 3 }, "without a signed-in admin"],
		["a disabled admin", { userId: 4 }, "without a signed-in admin"],
	])("is refused for %s, with the sentence for it", (_who, over, why) => {
		for (const g of [guard, allowing]) expect(g.evaluate(input(NOTE, over))).toMatchObject({ action: "deny", rule: "actor.notify", reason: `A notification cannot be sent ${why}.` });
	});

	it.each<[string, Record<string, unknown>]>([
		["domain and service", { domain: "notify", service: "mobile_app_pixel" }],
		["capitals and blanks", { service: " Notify.Mobile_App_Pixel " }],
		["a domain with capitals and blanks", { domain: " NOTIFY ", service: " mobile_app_pixel " }],
		["a domain that differs from the service's", { domain: "light", service: "notify.mobile_app_pixel" }],
		["a third dotted part", { service: "notify.mobile_app_pixel.send_message", entity_id: "light.kitchen" }],
		["an entity", { service: "notify.mobile_app_pixel", entity_id: "light.kitchen" }],
		["an area", { service: "notify.mobile_app_pixel", area_id: "kitchen" }],
		["another notify service with an entity", { service: "notify.everyone", entity_id: "light.kitchen" }],
	])("is one with %s", (_how, args) => {
		expect(guard.evaluate(input(args))).toMatchObject(ASKED);
		expect(allowing.evaluate(input(args))).toMatchObject(ASKED);
		expect(guard.evaluate(input(args, { userId: 2 }))).toMatchObject({ action: "deny", rule: "actor.notify" });
	});

	it("leaves notify.send_message and a light as they were", () => {
		for (const args of [{ service: "notify.send_message", entity_id: "notify.pixel", data: { message: "hi" } }, { service: "light.turn_on", entity_id: "light.kitchen" }]) {
			expect(guard.evaluate(input(args))).toMatchObject({ action: "ask", class: "write" });
			expect(allowing.evaluate(input(args))).toMatchObject({ action: "allow", class: "write" });
		}
	});
});
