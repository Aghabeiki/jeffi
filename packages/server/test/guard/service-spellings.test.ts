/** The guard and the tool read `domain` and `service` the same way, however a call writes them. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Json } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { compileOwnerPolicy } from "../../src/config/policy.ts";
import { createGuard } from "../../src/guard/index.ts";
import { defaultPolicyDoc } from "../../src/guard/policy.ts";
import type { ActorGuardPolicy, GuardInput } from "../../src/guard/types.ts";
import { parseControl } from "../../src/ha/tool-support.ts";

const account = (userId: number, role: ActorGuardPolicy["role"]): ActorGuardPolicy => ({ userId, role, allowedAreas: [], allowedDomains: [], canLocks: role === "admin", canAutomations: false });
const policy = compileOwnerPolicy(defaultPolicyDoc());
const guard = createGuard({ source: () => policy, auditDir: join(mkdtempSync(join(tmpdir(), "spellings-")), "audit") });
guard.setActorPolicy!((id) => [account(1, "admin"), account(2, "member")].find((a) => a.userId === id));
guard.setHaEntityLookup!((id) => (id === "cover.garage" ? { areaId: "kitchen", deviceClass: "garage" } : { areaId: "kitchen" }));

const CALLERS: [string, Partial<GuardInput>][] = [["admin", { userId: 1 }], ["member", { userId: 2 }], ["voice", { satelliteAreaId: "kitchen" }]];
const judged = (args: Json, over: Partial<GuardInput>) => {
	const { action, class: cls, rule } = guard.evaluate({ tool: "ha_control", arguments: args, origin: "interactive", conversationId: "c", callId: "k", ...over });
	return `${action} ${cls} ${rule}`;
};

const BLANKS = [" ", "  ", "\t", "\n", "\r\n"];
/** A `domain.service` with blanks or capitals around the dot and the domain. */
const spelled = (domain: string, name: string) => [
	...BLANKS.flatMap((b) => [`${domain}${b}.${name}`, `${domain}.${b}${name}`, `${domain}${b}.${b}${name}`, `${b}${domain}.${name}`]),
	`${domain.toUpperCase()}.${name}`,
];

describe("a lock, an alarm and a garage door, however the call is written", () => {
	it.each([
		["lock", "unlock", "lock.front"],
		["alarm_control_panel", "alarm_disarm", "alarm_control_panel.home"],
		["cover", "open_cover", "cover.garage"],
	])("is judged as %s.%s is, by area and by entity", (domain, name, entity) => {
		for (const target of [{ area_id: "kitchen" }, { entity_id: entity }] as { [key: string]: string }[]) {
			for (const [who, over] of CALLERS) {
				const clean = judged({ service: `${domain}.${name}`, ...target }, over);
				expect(clean, who).toMatch(who === "admin" ? /^ask destructive/ : /^deny/);
				const odd = [
					...spelled(domain, name).map((service) => ({ service, ...target })),
					...BLANKS.map((b) => ({ domain: `${b}${domain}${b}`, service: name, ...target })),
					...BLANKS.map((b) => ({ domain: `${domain}${b}`, service: `${domain}${b}.${name}`, ...target })),
				];
				for (const args of odd) {
					expect(judged(args, over), `${who} ${JSON.stringify(args)}`).toBe(clean);
					expect(parseControl(args)).toMatchObject({ domain, name });
				}
			}
		}
	});

	it("takes all after the first dot as the name, so a second dot is no service", () => {
		for (const service of ["light.turn_on.x", "light..turn_on", "lock.unlock.", ".lock.unlock"]) expect(() => parseControl({ service, entity_id: "light.k" })).toThrow("give a domain and a service");
	});

	it("judges a call with a dot before it all by what it names, and the tool refuses it", () => {
		for (const [who, over] of CALLERS) expect(judged({ service: " . lock.unlock", entity_id: "lock.front" }, over), who).toBe(judged({ service: "lock.unlock", entity_id: "lock.front" }, over));
		expect(() => parseControl({ domain: "light", service: ".turn_on", entity_id: "light.k" })).toThrow("give a domain and a service");
	});
});
