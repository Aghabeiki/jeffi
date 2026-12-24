/**
 * Settings → Policy (owner only, over the authenticated WebSocket like every other frame): what the guard does with each
 * tool call. One settings-store section, `policy` (packages/server/src/config/policy.ts); there is no policy file.
 *
 * - Served by the generic settings RPC (settings-protocol.ts): `settings_get` / `settings_save` (with `reset: true` for
 *   the built-in defaults) carry the `revision` of the view the screen was built on (a stale one is refused: "reload and
 *   try again"), are validated on the server (hard floors cannot be weakened, see `PolicyMeta.locked`), apply live to the
 *   next guard decision and are audited by the names of the parts that changed.
 * - The tools table is the ONE place a tool's class is decided, MCP tools included (Settings → MCP servers only shows it).
 */
import type { CommandClass, GuardAction, HostTier } from "./protocol.ts";

export type PolicyOrigin = "interactive" | "unattended";

/** class × tier → action, for one origin. Unattended runs allow at most `read`. */
export type PolicyCells = Record<CommandClass, Record<HostTier, GuardAction>>;
export type PartialPolicyCells = Partial<Record<CommandClass, Partial<Record<HostTier, GuardAction>>>>;

/**
 * Per-host / per-tag / per-tier / per-address changes to the matrix; later entries win. All given match fields must match.
 * `address`: an exact IP address or host name, an IPv4 CIDR (/8 to /32), an IPv6 CIDR (/32 to /128), or `*.<domain>` with at
 * least two labels after the `*.`; it matches the address a call connects to (owner's hosts and direct targets alike).
 */
export interface PolicyOverride {
	match: { host?: string; tag?: string; tier?: HostTier; address?: string };
	interactive?: PartialPolicyCells;
	unattended?: PartialPolicyCells;
}

/**
 * An argv pattern, matched on the parsed words of each simple command after wrappers (sudo, env, ...) are removed: a
 * literal word, `*` for exactly one argument (or a glob inside a word), `**` for any number. The program name is literal.
 */
export interface PolicyCommandRule {
	argv: string[];
	hosts?: string[];
	tags?: string[];
	tiers?: HostTier[];
}

/** A path the agent must never change (and with `readForbidden`, never read), on any host. Absolute. */
export interface PolicyProtectedPath {
	path: string;
	readForbidden: boolean;
}

export interface PolicyDoc {
	interactive: PolicyCells;
	unattended: PolicyCells;
	overrides: PolicyOverride[];
	/** deny always wins, on every origin; allow applies to interactive runs only. */
	commands: { allow: PolicyCommandRule[]; deny: PolicyCommandRule[] };
	/** Tool name (or glob such as `mcp__github__*`) → class, for tools the guard does not model (MCP tools, ...). */
	tools: Record<string, CommandClass>;
	/** "Don't ask again": a standing approval ends after `minutes`, or `idleMinutes` after the owner was last active. */
	grants: { minutes: number; idleMinutes: number };
	/** Limits on unverified memory written by runs nobody started by hand. */
	memory: { entryBytes: number; hostBytes: number; perRun: number; perHour: number };
	/** More protected paths, on top of the built-in ones (which cannot be removed). */
	protectedPaths: PolicyProtectedPath[];
}

/** A row the owner cannot change, and why. */
export interface PolicyLockedTool {
	name: string;
	class: CommandClass | "guard";
	why: string;
}

export interface PolicyLockedPath {
	path: string;
	readForbidden: boolean;
	label: string;
}

/** An MCP tool a connected server offers right now (so the owner does not type `mcp__x__y`). */
export interface PolicyMcpTool {
	/** Registered name, `mcp__<server>__<tool>`. */
	name: string;
	server: string;
	tool: string;
	/** Default suggested from the server's annotations: readOnlyHint ⇒ read, destructiveHint ⇒ destructive, else write. */
	suggested: CommandClass;
	/** The server marks it destructive: the guard never treats it as anything milder than destructive. */
	floor?: CommandClass;
	description?: string;
}

/** Bounds the server enforces (the screen checks them too). */
export interface PolicyLimits {
	grantsMinutes: [number, number];
	memory: Record<"entryBytes" | "hostBytes" | "perRun" | "perHour", [number, number]>;
	maxRules: number;
	maxTools: number;
	maxPaths: number;
}

/** The view extras of the `policy` section: the locked rows, the MCP tools offered right now, and the bounds. */
export interface PolicyMeta {
	locked: {
		/** The server's own tools (their class is part of the server) and the host tools the guard classifies itself. */
		tools: PolicyLockedTool[];
		/** Protected paths that are always there (the agent's database, secrets, SSH keys, vault data, audit log). */
		paths: PolicyLockedPath[];
	};
	mcpTools: PolicyMcpTool[];
	limits: PolicyLimits;
}
