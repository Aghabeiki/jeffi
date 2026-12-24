/** Mock Settings → Policy: the defaults, limits and locked entries the in-browser agent serves. */
import type { PolicyDoc, PolicyLimits } from "@jeffi/shared/protocol";

export function mockPolicyDefaults(): PolicyDoc {
	const all = (a: "allow" | "ask" | "deny") => ({ prod: a, staging: a, lab: a });
	return {
		interactive: { read: all("allow"), write: { prod: "ask", staging: "ask", lab: "allow" }, destructive: all("ask"), dynamic: all("ask"), unknown: all("ask") },
		unattended: { read: all("allow"), write: all("deny"), destructive: all("deny"), dynamic: all("deny"), unknown: all("deny") },
		overrides: [],
		commands: { allow: [], deny: [] },
		tools: {},
		grants: { minutes: 60, idleMinutes: 15 },
		memory: { entryBytes: 2048, hostBytes: 16384, perRun: 5, perHour: 20 },
		protectedPaths: [],
	};
}

export const MOCK_POLICY_LIMITS: PolicyLimits = { grantsMinutes: [1, 1440], memory: { entryBytes: [64, 65536], hostBytes: [256, 1048576], perRun: [1, 100], perHour: [1, 1000] }, maxRules: 200, maxTools: 1000, maxPaths: 200 };
export const MOCK_POLICY_LOCKED = {
	tools: [
		...["bash", "read", "write", "edit", "ls", "hosts"].map((name) => ({ name, class: "guard" as const, why: "the guard classifies every call itself" })),
		{ name: "mcp__web_access__fetch_content", class: "read" as const, why: "Jeffi's own tool" },
	],
	paths: [
		{ path: "/data/jeffi.sqlite", readForbidden: true, label: "the agent's settings database" },
		{ path: "/data/ssh", readForbidden: true, label: "the agent's SSH identities" },
	],
};
