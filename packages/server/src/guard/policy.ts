// The guard policy: class × tier × origin → allow | ask | deny, per-host/tag/tier overrides, explicit argv patterns, a
// class table for tools the guard does not model (browser, mcp__*), grant and memory limits, and
// extra protected paths. The owner edits it in Settings → Policy (one settings section, src/config/policy.ts); there is
// no policy file. `normalizePolicyDoc` validates a document (the screen's, or a partial one in tests) and fills every
// part it omits with the built-in default; `compilePolicy` turns it into what the guard evaluates.
//
// Hard floors that no document can change (rejected here with the offending path, and enforced again in guard.ts and
// policyAction, and tested):
//   - unattended runs never mutate: anything but `read` is deny, and nothing unattended can be `ask`;
//   - a deny pattern beats an allow pattern; an allow pattern never covers a `path.*` finding, only covers a part whose argv is
//     fully literal, and only applies to interactive runs;
//   - the host tools (bash, read, write, edit, ls, hosts) are classified by the guard and cannot be relabelled, and
//     The server's own tools keep their built-in class (`lockedTools`);
//   - patterns must name something: no match-everything globs (`*`, `**`, a glob program name, `*.com`);
//   - protected paths can only be added; the built-in ones are not part of the document;
//   - every list, string and number is bounded (a huge or slow document is refused, not evaluated).
import { type CommandClass, type GuardAction, type HostTier, type PartialPolicyCells, type PolicyCommandRule, type PolicyDoc, type PolicyLimits, type PolicyProtectedPath } from "@jeffi/shared/protocol";
import type { Origin } from "./types.ts";

export const CLASSES: readonly CommandClass[] = ["read", "write", "destructive", "dynamic", "unknown"];
export const TIERS: readonly HostTier[] = ["prod", "staging", "lab"];
export const ACTIONS: readonly GuardAction[] = ["allow", "ask", "deny"];
export const ACTION_RANK: Record<GuardAction, number> = { allow: 0, ask: 1, deny: 2 };

type Cells = Record<CommandClass, Record<HostTier, GuardAction>>;
export type Matrix = Record<Origin, Cells>;

export interface Scope {
	hosts?: string[];
	tags?: string[];
	tiers?: HostTier[];
}

export interface Override {
	match: { host?: string; tag?: string; tier?: HostTier; address?: string };
	cells: Partial<Record<Origin, PartialPolicyCells>>;
}

export interface CommandPattern extends Scope {
	argv: string[];
	/** Where it came from, for messages: "commands.allow[0]". */
	source: string;
}

export interface ToolLabel {
	pattern: string;
	class: CommandClass;
	/** The server's own tool: its class is part of the server, not of the owner's table. */
	builtin?: true;
}

/** Standing approvals ("don't ask again"). */
export interface GrantPolicy {
	/** A grant ends this many minutes after it was given. Default 60. */
	minutes: number;
	/** ... or once the owner has not been active in that conversation for this many minutes. Default 15. */
	idleMinutes: number;
}

/** Limits on what runs nobody started by hand may write to memory (quarantined until the owner reviews it). */
export interface MemoryPolicy {
	/** Largest single unverified note or incident, in bytes. Default 2048. */
	entryBytes: number;
	/** Unverified notes kept per host, in bytes. Default 16384. */
	hostBytes: number;
	/** Unverified entries one conversation may write. Default 5. */
	perRun: number;
	/** Unverified entries per hour across all runs. Default 20. */
	perHour: number;
}

export interface Policy {
	matrix: Matrix;
	overrides: Override[];
	allow: CommandPattern[];
	deny: CommandPattern[];
	/** The server's own labels first (they always win), then the owner's exact names, then the owner's globs. */
	tools: ToolLabel[];
	grants: GrantPolicy;
	memory: MemoryPolicy;
	/** The owner's extra protected paths (the guard adds them to its built-in ones). */
	protectedPaths: PolicyProtectedPath[];
	/** Where it came from, for messages ("Settings → Policy", "defaults", a test name). */
	source: string;
	/** The owner's saved rules could not be read, so these stand in for them. */
	unreadable?: true;
}

export const DEFAULT_GRANTS: GrantPolicy = { minutes: 60, idleMinutes: 15 };
export const DEFAULT_MEMORY: MemoryPolicy = { entryBytes: 2048, hostBytes: 16_384, perRun: 5, perHour: 20 };

/** Bounds on every part of a document (also shown by the screen). */
export const POLICY_LIMITS: PolicyLimits & { maxBytes: number; maxArgv: number; maxToken: number; maxToolName: number; maxPathChars: number; maxScope: number } = {
	grantsMinutes: [1, 24 * 60],
	memory: { entryBytes: [64, 65_536], hostBytes: [256, 1_048_576], perRun: [1, 100], perHour: [1, 1000] },
	maxRules: 200,
	maxTools: 1000,
	maxPaths: 200,
	maxBytes: 256 * 1024,
	maxArgv: 32,
	maxToken: 256,
	maxToolName: 200,
	maxPathChars: 4096,
	maxScope: 50,
};

const all = (a: GuardAction): Record<HostTier, GuardAction> => ({ prod: a, staging: a, lab: a });

export function defaultMatrix(): Matrix {
	return {
		interactive: {
			read: all("allow"),
			write: { prod: "ask", staging: "ask", lab: "allow" },
			destructive: all("ask"),
			dynamic: all("ask"),
			unknown: all("ask"),
		},
		unattended: {
			read: all("allow"),
			write: all("deny"),
			destructive: all("deny"),
			dynamic: all("deny"),
			unknown: all("deny"),
		},
	};
}

/** The built-in policy document: what Settings → Policy shows before the first save, and what "Reset to defaults" saves. */
export function defaultPolicyDoc(): PolicyDoc {
	const m = defaultMatrix();
	return {
		interactive: m.interactive,
		unattended: m.unattended,
		overrides: [],
		commands: { allow: [], deny: [] },
		tools: {},
		grants: { ...DEFAULT_GRANTS },
		memory: { ...DEFAULT_MEMORY },
		protectedPaths: [],
	};
}

export function defaultPolicy(): Policy {
	return compilePolicy(defaultPolicyDoc(), { source: "defaults" });
}

export class PolicyError extends Error {
	readonly problems: string[];
	constructor(source: string, problems: string[]) {
		super(`Invalid policy (${source}):\n  - ${problems.join("\n  - ")}`);
		this.name = "PolicyError";
		this.problems = problems;
	}
}

/** Built-in tools are classified by the guard itself; they cannot be relabelled. */
/** Tools that run on a host over SSH: the call names the host, and the guard judges its command or path. */
export const HOST_EXECUTION_TOOLS: ReadonlySet<string> = new Set(["bash", "read", "write", "edit", "ls"]);
/** Tools the guard classifies itself (never a row of the owner's tools table): the host-executing ones and `hosts`. */
export const GUARD_CLASSIFIED_TOOLS: readonly string[] = [...HOST_EXECUTION_TOOLS, "hosts"];

const GLOB = /[*?]/;

export interface CompileOptions {
	source?: string;
	/** The server's own tool classes: put first, so no owner entry (exact or glob) can change them. */
	builtinTools?: Readonly<Record<string, CommandClass>>;
}

/** The evaluable policy of a (normalized) document. */
export function compilePolicy(doc: PolicyDoc, options: CompileOptions = {}): Policy {
	const owner = Object.entries(doc.tools).map(([pattern, cls]) => ({ pattern, class: cls }));
	// exact names win over globs
	owner.sort((a, b) => Number(GLOB.test(a.pattern)) - Number(GLOB.test(b.pattern)));
	const builtin = Object.entries(options.builtinTools ?? {}).map(([pattern, cls]) => ({ pattern, class: cls, builtin: true as const }));
	const scope = (r: PolicyCommandRule, source: string): CommandPattern => ({ argv: r.argv, source, ...(r.hosts ? { hosts: r.hosts } : {}), ...(r.tags ? { tags: r.tags } : {}), ...(r.tiers ? { tiers: r.tiers } : {}) });
	return {
		matrix: { interactive: structuredClone(doc.interactive), unattended: structuredClone(doc.unattended) },
		overrides: doc.overrides.map((o) => ({ match: o.match, cells: { ...(o.interactive ? { interactive: o.interactive } : {}), ...(o.unattended ? { unattended: o.unattended } : {}) } })),
		allow: doc.commands.allow.map((r, i) => scope(r, `commands.allow[${i}]`)),
		deny: doc.commands.deny.map((r, i) => scope(r, `commands.deny[${i}]`)),
		tools: [...builtin, ...owner],
		grants: { ...doc.grants },
		memory: { ...doc.memory },
		protectedPaths: doc.protectedPaths.map((p) => ({ ...p })),
		source: options.source ?? "policy",
	};
}

