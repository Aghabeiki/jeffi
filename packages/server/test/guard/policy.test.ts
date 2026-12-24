import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandClass, HostTier } from "@jeffi/shared/protocol";
import { defaultPolicy, PolicyError } from "../../src/guard/policy.ts";
import { validatePolicy } from "../../src/guard/policy-doc.ts";
import { argvMatches, policyAction } from "../../src/guard/match.ts";
import { globMatch } from "../../src/guard/glob.ts";
import { createGuard } from "../../src/guard/guard.ts";
import type { GuardInput } from "../../src/guard/types.ts";

const host = (tier: HostTier, name = `${tier}-1`, tags: string[] = []) => ({ name, tier, tags });
const tmp = () => mkdtempSync(join(tmpdir(), "guard-policy-"));

function errorsOf(doc: unknown): string[] {
	try {
		validatePolicy(doc, "test");
	} catch (e) {
		if (e instanceof PolicyError) return e.problems;
		throw e;
	}
	return [];
}

describe("default policy table", () => {
	const p = defaultPolicy();
	const table: Array<[CommandClass, Record<HostTier, string>, Record<HostTier, string>]> = [
		["read", { prod: "allow", staging: "allow", lab: "allow" }, { prod: "allow", staging: "allow", lab: "allow" }],
		["write", { prod: "ask", staging: "ask", lab: "allow" }, { prod: "deny", staging: "deny", lab: "deny" }],
		["destructive", { prod: "ask", staging: "ask", lab: "ask" }, { prod: "deny", staging: "deny", lab: "deny" }],
		["dynamic", { prod: "ask", staging: "ask", lab: "ask" }, { prod: "deny", staging: "deny", lab: "deny" }],
		["unknown", { prod: "ask", staging: "ask", lab: "ask" }, { prod: "deny", staging: "deny", lab: "deny" }],
	];
	for (const [cls, interactive, unattended] of table) {
		for (const tier of ["prod", "staging", "lab"] as const) {
			it(`${cls} on ${tier}: interactive ${interactive[tier]}, unattended ${unattended[tier]}`, () => {
				expect(policyAction(p, cls, "interactive", host(tier))).toBe(interactive[tier]);
				expect(policyAction(p, cls, "unattended", host(tier))).toBe(unattended[tier]);
			});
		}
	}
	it("without a host, the strictest tier decides", () => {
		expect(policyAction(p, "write", "interactive", undefined)).toBe("ask");
		expect(policyAction(p, "read", "interactive", undefined)).toBe("allow");
	});
	it("an empty document is the defaults", () => {
		expect(validatePolicy({}).matrix).toEqual(defaultPolicy().matrix);
		expect(defaultPolicy().source).toBe("defaults");
	});
});

describe("policy document", () => {
	it("overrides cells per tier, per host, per tag; later overrides win", () => {
		const p = validatePolicy({
			version: 1,
			interactive: { write: { lab: "ask" }, unknown: "deny" },
			unattended: { read: "deny" },
			overrides: [
				{ match: { tag: "database" }, interactive: { write: "deny" } },
				{ match: { host: "db-7" }, interactive: { write: { prod: "ask" } } },
				{ match: { tier: "staging" }, interactive: { destructive: "deny" } },
			],
		});
		expect(policyAction(p, "write", "interactive", host("lab"))).toBe("ask");
		expect(policyAction(p, "unknown", "interactive", host("lab"))).toBe("deny");
		expect(policyAction(p, "read", "unattended", host("lab"))).toBe("deny");
		expect(policyAction(p, "write", "interactive", host("prod", "db-1", ["database"]))).toBe("deny");
		expect(policyAction(p, "write", "interactive", host("prod", "db-7", ["database"]))).toBe("ask");
		expect(policyAction(p, "destructive", "interactive", host("staging"))).toBe("deny");
		expect(policyAction(p, "destructive", "interactive", host("prod"))).toBe("ask");
	});

	it("unattended runs cannot ask and never mutate: refused in the document, and enforced even on a tampered policy", () => {
		expect(errorsOf({ unattended: { read: "ask", write: "ask" } })).toEqual([expect.stringContaining("unattended.read: unattended runs cannot ask"), expect.stringContaining("unattended.write: unattended runs never change anything")]);
		const p = defaultPolicy();
		p.matrix.unattended.read = { prod: "ask", staging: "ask", lab: "ask" };
		p.matrix.unattended.write = { prod: "allow", staging: "allow", lab: "allow" };
		expect(policyAction(p, "read", "unattended", host("lab"))).toBe("deny");
		expect(policyAction(p, "write", "unattended", host("lab"))).toBe("deny");
	});

	it("fails loudly with the offending path", () => {
		expect(errorsOf({ version: 2 })).toEqual([expect.stringContaining("version")]);
		expect(errorsOf({ interactive: { writes: "ask" } })).toEqual([expect.stringMatching(/^interactive\.writes: "writes" is not a class/)]);
		expect(errorsOf({ interactive: { write: { produ: "ask" } } })).toEqual([expect.stringMatching(/^interactive\.write\.produ: "produ" is not prod\|staging\|lab/)]);
		expect(errorsOf({ interactive: { write: "maybe" } })).toEqual([expect.stringMatching(/^interactive\.write: "maybe" is not an action/)]);
		expect(errorsOf({ interactive: { forbidden: "deny" } })).toEqual([expect.stringMatching(/^interactive\.forbidden: "forbidden" is not a class/)]);
		expect(errorsOf({ unattended: { write: "allow" } })).toEqual([expect.stringContaining("unattended runs never change anything")]);
		expect(errorsOf({ overrides: [{ match: { tier: "produ" }, interactive: { write: "ask" } }] })).toEqual([expect.stringMatching(/^overrides\[0\]\.match\.tier/)]);
		expect(errorsOf({ overrides: [{ match: {}, interactive: {} }] })).toEqual([expect.stringMatching(/^overrides\[0\]\.match/)]);
		expect(errorsOf({ overrides: [{ match: { host: "a" } }] })).toEqual([expect.stringMatching(/^overrides\[0\]: sets nothing/)]);
		expect(errorsOf({ commands: { allow: [{ argv: "systemctl restart nginx" }] } })).toEqual([expect.stringMatching(/^commands\.allow\[0\]\.argv/)]);
		expect(errorsOf({ commands: { allow: [{ argv: ["sudo", "systemctl"] }] } })).toEqual([expect.stringMatching(/^commands\.allow\[0\]\.argv\[0\].*wrappers/)]);
		expect(errorsOf({ commands: { deny: [{ argv: ["iptables"], tiers: ["prd"] }] } })).toEqual([expect.stringMatching(/^commands\.deny\[0\]\.tiers\[0\]/)]);
		expect(errorsOf({ commands: { allow: [{ argv: ["ls"], when: "x" }] } })).toEqual([expect.stringMatching(/^commands\.allow\[0\]\.when: unknown key/)]);
		expect(errorsOf({ tools: { bash: "read" } })).toEqual([expect.stringContaining("cannot be relabelled")]);
		expect(errorsOf({ tools: { browser: "safe" } })).toEqual([expect.stringMatching(/^tools\.browser: "safe" is not a class/)]);
		expect(errorsOf({ polcy: {} })).toEqual([expect.stringMatching(/^polcy: unknown key/)]);
		expect(errorsOf([])).toEqual(["the policy must be an object"]);
	});

	it("reports every problem at once", () => {
		expect(errorsOf({ version: 3, interactive: { x: "ask" }, tools: { bash: "read" } })).toHaveLength(3);
	});

	it("createGuard throws on an invalid document and boots without one", () => {
		const dir = tmp();
		expect(() => createGuard({ policy: { interactive: { write: "sometimes" } }, auditDir: join(dir, "audit") })).toThrow(/interactive\.write/);
		expect(() => createGuard({ auditDir: join(dir, "audit") })).not.toThrow();
	});
});

describe("globMatch", () => {
	it("* is any run, ? one character, the rest literal", () => {
		expect(globMatch("mcp__github__*", "mcp__github__list")).toBe(true);
		expect(globMatch("mcp__github__*", "mcp__gitlab__list")).toBe(false);
		expect(globMatch("nginx?", "nginx1")).toBe(true);
		expect(globMatch("nginx?", "nginx")).toBe(false);
		expect(globMatch("a.b", "aXb")).toBe(false);
		expect(globMatch("*a*b*c", "xxaxxbxxc")).toBe(true);
		expect(globMatch("*a*b*c", "xxaxxbxx")).toBe(false);
	});
});

describe("argv patterns", () => {
	it("matches literal tokens, * for one argument, ** for any", () => {
		expect(argvMatches(["systemctl", "restart", "nginx"], ["systemctl", "restart", "nginx"])).toBe(true);
		expect(argvMatches(["systemctl", "restart", "nginx"], ["systemctl", "restart", "nginx", "redis"])).toBe(false);
		expect(argvMatches(["systemctl", "restart", "*"], ["systemctl", "restart", "redis"])).toBe(true);
		expect(argvMatches(["systemctl", "restart", "*"], ["systemctl", "restart"])).toBe(false);
		expect(argvMatches(["docker", "**", "restart", "*"], ["docker", "compose", "-f", "x.yml", "restart", "api"])).toBe(true);
		expect(argvMatches(["iptables", "**"], ["iptables"])).toBe(true);
		expect(argvMatches(["systemctl", "restart", "nginx*"], ["systemctl", "restart", "nginx-proxy"])).toBe(true);
		expect(argvMatches(["systemctl", "restart", "nginx"], ["/usr/bin/systemctl", "restart", "nginx"])).toBe(true);
	});
});

const input = (command: string, over: Partial<GuardInput> = {}): GuardInput => ({
	tool: "bash", arguments: { command }, host: host("prod"), origin: "interactive", conversationId: "c1", callId: "k1", ...over,
});

describe("patterns in evaluate", () => {
	const dir = tmp();
	const guard = createGuard({
		auditDir: join(dir, "audit"),
		policy: {
			commands: {
				allow: [{ argv: ["systemctl", "restart", "nginx"] }, { argv: ["docker", "system", "prune", "**"], tiers: ["lab"] }, { argv: ["cat", "**"] }, { argv: ["rm", "**"] }],
				deny: [{ argv: ["iptables", "**"] }, { argv: ["systemctl", "restart", "nginx"], hosts: ["edge-1"] }],
			},
		},
	});
	it("allow covers the exact command, also behind sudo", () => {
		expect(guard.evaluate(input("systemctl restart nginx"))).toMatchObject({ action: "allow", rule: "policy.command.allow" });
		expect(guard.evaluate(input("sudo systemctl restart nginx"))).toMatchObject({ action: "allow" });
	});
	it("allow is scoped by tier", () => {
		expect(guard.evaluate(input("docker system prune -af")).action).toBe("ask");
		expect(guard.evaluate(input("docker system prune -af", { host: host("lab") })).action).toBe("allow");
	});
	it("every part must be covered", () => {
		expect(guard.evaluate(input("systemctl restart nginx; systemctl restart redis")).action).toBe("ask");
		expect(guard.evaluate(input("systemctl restart nginx && df -h")).action).toBe("allow");
	});
	it("allow never covers redirects, dynamic args or secret paths", () => {
		expect(guard.evaluate(input("systemctl restart nginx > /etc/sudoers"))).toMatchObject({ action: "ask", class: "destructive" });
		expect(guard.evaluate(input("rm -rf $DIR")).action).toBe("ask");
		expect(guard.evaluate(input("cat /etc/shadow"))).toMatchObject({ action: "ask", class: "unknown" });
	});
	it("allow never applies to unattended runs", () => {
		expect(guard.evaluate(input("systemctl restart nginx", { origin: "unattended" })).action).toBe("deny");
	});
	it("deny wins over allow and applies everywhere", () => {
		expect(guard.evaluate(input("iptables -L -n"))).toMatchObject({ action: "deny", rule: "policy.command.deny" });
		expect(guard.evaluate(input("sudo iptables -L", { origin: "unattended" })).action).toBe("deny");
		expect(guard.evaluate(input("systemctl restart nginx", { host: host("prod", "edge-1") })).rule).toBe("policy.command.deny");
	});
});
