/**
 * Seam between the harness (which owns the durable approval gate) and the guard
 * (which classifies a tool call and applies policy). The guard is pure: no I/O
 * except the audit log it is handed, no waiting, no model.
 */
import type { CommandClass, GuardVerdict, Json, PolicyOrigin, TargetTier, UserRole } from "@jeffi/shared/protocol";

/** Who started the run the call belongs to. Unattended runs must never mutate. */
export type Origin = PolicyOrigin;

export interface GuardInput {
	/** Tool name as the model called it: bash, read, write, edit, ls, browser, mcp__<server>__<tool>, ... */
	tool: string;
	arguments: Json;
	/**
	 * The host the call targets (the owner's host, or a direct target `user@address:port` with tier `unclassified`); absent
	 * for tools without a host. `address`: what it connects to (policy overrides may match it). `cwd`: where relative paths start.
	 */
	host?: { name: string; tier: TargetTier; tags: readonly string[]; cwd?: string; address?: string };
	origin: Origin;
	conversationId: string;
	callId: string;
	/**
	 * The household user whose run this is; absent: no actor sandbox (unattended runs, or a record without a user: the admin). Set
	 * while the guard has no account resolver (`setActorPolicy`): the call is denied (`actor.unconfigured`), never let through.
	 */
	userId?: number;
	/** The conversation is shared with the household: whoever runs in it, only the shared Home Assistant tools are available. */
	household?: boolean;
	/** The conversation is a user's pinned primary timeline (Main or a member's Home), where `episode_recall` is allowed. */
	primary?: boolean;
	/** The run is an Assist voice turn: member-mode tools and limits even for an admin (the speaker is not a signed-in session). */
	voice?: boolean;
	/** A physical voice satellite's room (no `userId`): the run is confined to that area's Home Assistant devices, never locks. */
	satelliteAreaId?: string;
	/** Set for nested calls (code mode scripts, subagent tools). */
	parentCallId?: string;
}

/** Policy settings other parts of the server apply (approval grants, memory quarantine). */
export interface GuardSettings {
	grants: { minutes: number; idleMinutes: number };
	memory: { entryBytes: number; hostBytes: number; perRun: number; perHour: number };
}

/** What the guard needs to know about one person (src/auth/store.ts has the live row; the guard never imports it). */
export type ActorGuardPolicy = {
	userId: number;
	role: UserRole;
	disabled?: boolean;
	allowedAreas: readonly string[];
	allowedDomains: readonly string[];
	canLocks: boolean;
	canAutomations: boolean;
};

/** What the guard needs to know about one Home Assistant entity: its area (own or its device's) and device class. */
export type HaEntityGuardInfo = { areaId?: string; deviceClass?: string };

export interface Guard {
	/** Classify and decide. Must not throw; an internal failure is a `deny` verdict with rule "guard.error". */
	evaluate(input: GuardInput): GuardVerdict;
	/** Redact secrets from text that goes to the model, the transcript, the UI, or the audit log. */
	redact(text: string): string;
	/** `redact` for code of the server's own (`codeText`): the same masked values, and only keys by their own shape. */
	redactCode(text: string): string;
	/** Append one audit record (decision, approval, outcome). Never throws; failures go to stderr. */
	audit(record: AuditRecord): void;
	/** Resolves when every audit record handed over so far is on disk: the daemon awaits it on shutdown. Only the base guard has it. */
	close?(): Promise<void>;
	/** Resolves once the guard has applied the latest saved policy in full (the owner's protected paths' realpaths): a policy save awaits it before it is acknowledged. Wrappers must forward it. */
	settled?(): Promise<void>;
	/** Policy settings applied outside the guard (live: read them at each use); absent: the built-in defaults. Wrappers must forward it. */
	settings?(): GuardSettings;
	/**
	 * The mildest class a tool may get whatever the policy's tools table says (an MCP tool its server marks destructive).
	 * Only the base guard has it.
	 */
	setToolFloor?(floor: (tool: string) => CommandClass | undefined): void;
	/** The class an owner-trusted MCP server gives a tool no Policy row labels (Settings → MCP servers). Only the base guard has it. */
	setToolDefault?(fn: (tool: string) => CommandClass | undefined): void;
	/** The live account behind a `userId` (undefined: unknown). Only the base guard has it; until it is set, every call with a `userId` is denied. */
	setActorPolicy?(fn: (userId: number) => ActorGuardPolicy | undefined): void;
	/** The live Home Assistant entity registry's area and device class per entity. Only the base guard has it. */
	setHaEntityLookup?(fn: (entityId: string) => HaEntityGuardInfo | undefined): void;
	/**
	 * Whether a registered tool name belongs to an MCP server each person signs in to (OAuth). Admins and members who are
	 * identified (`userId`) may call those tools, `mcp_output_read` and `tool_search` in personal chats, household chats and
	 * by voice; `restricted` accounts never. Only the base guard has it.
	 */
	setOAuthMcpTool?(fn: (tool: string) => boolean): void;
	/** Which tools belong to MCP servers opened to household chats: whole-home people may call them there. Only the base guard has it. */
	setHouseholdMcpTool?(fn: (tool: string) => boolean): void;
}

export type AuditRecord =
	| { kind: "decision"; at: number; input: GuardInput; verdict: GuardVerdict }
	| { kind: "approval"; at: number; callId: string; conversationId: string; decision: "allow_once" | "allow_conversation" | "deny" | "expired"; note?: string }
	| { kind: "outcome"; at: number; callId: string; conversationId: string; isError: boolean; exitCode?: number; durationMs?: number; diagnostic?: string };

export const DEFAULT_HINTS: Record<CommandClass, string> = {
	read: "",
	write: "This changes the host. If it is not approved, propose the exact change to the owner instead.",
	destructive: "Prefer a narrower, reversible step (a dry run, a backup first, stop instead of remove) and say why it is needed.",
	dynamic: "Make every target exact: write literal paths, unit and container names instead of variables, globs, $(...) or piped input.",
	unknown: "Use a known command with literal arguments, or explain exactly what it does so the owner can decide.",
};
