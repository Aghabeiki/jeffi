/**
 * Settings → Policy: the guard policy as the `policy` section of the settings database (src/store/settings.ts). There is
 * no policy file.
 *
 * - The section's value is a normalized PolicyDoc (packages/shared/src/policy-protocol.ts); `parse` is the guard's own
 *   validator (src/guard/policy.ts normalizePolicyDoc), so a save that would weaken a hard floor is refused on the server
 *   whatever the screen sent, and a refused save leaves the policy in force untouched.
 * - the server's own tools (OWN_TOOL_CLASSES) are locked rows of the tools table: an entry for one is refused, and their
 *   classes are compiled ahead of the owner's rows so no glob reaches them.
 * - `livePolicy` is what the guard evaluates: compiled once per saved revision, swapped as one object (an evaluation that
 *   has started keeps the policy it took).
 */
import type { CommandClass, PolicyDoc } from "@jeffi/shared/protocol";
import { CLASSES, compilePolicy, defaultPolicyDoc, type Policy, PolicyError, TIERS } from "../guard/policy.ts";
import { normalizePolicyDoc } from "../guard/policy-doc.ts";
import { BROWSER_TOOL_CLASSES } from "../browser/labels.ts";
import { HA_TOOL_CLASSES } from "../ha/labels.ts";
import { OBSERVABILITY_TOOL_CLASSES } from "../observability/labels.ts";
import { defineSection, SettingsError, SettingsStore } from "../store/settings.ts";
import { DEFAULT_TOOL_LABELS } from "../tools/labels.ts";

/** The server's own tools and their fixed classes (locked rows of the tools table). */
export const OWN_TOOL_CLASSES: Readonly<Record<string, CommandClass>> = { ...DEFAULT_TOOL_LABELS, ...BROWSER_TOOL_CLASSES, ...OBSERVABILITY_TOOL_CLASSES, ...HA_TOOL_CLASSES };
const LOCKED_TOOLS: ReadonlyMap<string, CommandClass> = new Map(Object.entries(OWN_TOOL_CLASSES));

export const POLICY_SOURCE = "Settings → Policy";

/**
 * In force while the saved rules cannot be read, since they may have been stricter than the defaults: reads as in the
 * defaults, everything else asks on every tier. Unattended runs only read, as in the defaults.
 */
function unreadablePolicyDoc(): PolicyDoc {
	const doc = defaultPolicyDoc();
	for (const cls of CLASSES) if (cls !== "read") for (const tier of TIERS) doc.interactive[cls][tier] = "ask";
	return doc;
}

/** The words a policy document is made of (`forbidden`: a class that was removed). A path of these says nothing of the owner's. */
const POLICY_WORDS: ReadonlySet<string> = new Set([
	...["version", "interactive", "unattended", "overrides", "commands", "tools", "grants", "memory", "protectedPaths"],
	...["match", "host", "tag", "tier", "address", "allow", "deny", "argv", "hosts", "tags", "tiers"],
	...["minutes", "idleMinutes", "entryBytes", "hostBytes", "perRun", "perHour", "path", "readForbidden", "forbidden"],
	...CLASSES,
	...TIERS,
]);

/** The paths that start the parser's problems (`path: what is wrong`), where they hold policy words only. */
const wordPaths = (problems: readonly string[]): string[] => [
	...new Set(problems.map((problem) => problem.split(":")[0]!).filter((path) => path.replace(/\[\d+\]/g, "").split(".").every((word) => POLICY_WORDS.has(word)))),
];

export const POLICY_SECTION = defineSection<PolicyDoc>({
	id: "policy",
	defaults: defaultPolicyDoc,
	unreadableValue: unreadablePolicyDoc,
	parse(raw) {
		try {
			return normalizePolicyDoc(raw, { source: POLICY_SOURCE, lockedTools: LOCKED_TOOLS });
		} catch (error) {
			if (error instanceof PolicyError) throw new SettingsError(error.problems.join("; "), wordPaths(error.problems));
			throw error;
		}
	},
});

/** Compile a saved document the way the guard uses it (the server's own labels first). */
export function compileOwnerPolicy(doc: PolicyDoc): Policy {
	return compilePolicy(doc, { source: POLICY_SOURCE, builtinTools: OWN_TOOL_CLASSES });
}

/**
 * The guard's policy source: the compiled policy of the saved section, recompiled only when a new revision was saved.
 * The caller owns `store` and closes it when the guard is no longer used.
 */
export function livePolicy(store: SettingsStore): () => Policy {
	let last: { key: string; policy: Policy } | undefined;
	return () => {
		const saved = store.get(POLICY_SECTION);
		const key = `${saved.revision}:${saved.updatedAt}`;
		if (last?.key !== key) {
			const policy = compileOwnerPolicy(saved.value);
			if (saved.unreadable !== undefined) {
				policy.unreadable = true;
				// No standing approvals while the rules are unknown: none is offered and none given earlier covers a call.
				policy.grants = { minutes: 0, idleMinutes: 0 };
				// The owner's tool rows are unknown too, so an MCP server's trust setting must not stand in for them.
				// Added here, not to the document: it is never shown on the Policy page and never saved.
				policy.tools.push({ pattern: "mcp__*", class: "unknown" });
			}
			last = { key, policy };
		}
		return last.policy;
	};
}
