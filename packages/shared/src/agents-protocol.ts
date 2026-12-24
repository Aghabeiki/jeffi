/**
 * Settings → Sub-agents and Settings → Runbooks (owner only, over the authenticated WebSocket like every other frame).
 * The agent has no tool for any of this.
 *
 * - Sub-agents: the `roles` section of the generic settings RPC (settings-protocol.ts). The built-in roles are
 *   read-only; the owner's custom roles are stored by the server (settings database) with the fields below. A custom role
 *   with a built-in's name replaces it. Saves apply from the next `subagent` call; sub-agents already running keep the
 *   role they were created with.
 * - Runbooks: the `runbooks` section of the same RPC. Built-in runbooks (shipped with the server) are read-only; custom
 *   runbooks are a name, a one-line description and a markdown text (at most 256 KiB). A custom runbook with a
 *   built-in's name replaces it. A save applies from the next model request.
 * - `runbook_read` answers with the runbook's text (built-in SKILL.md, or a custom runbook's stored body).
 */

export type RoleAccessMode = "read-only" | "inherit";

/** What the owner edits (the fields of a role). */
export interface RoleFields {
	/** Lowercase letters, digits and dashes (at most 41). */
	name: string;
	/** One line for the delegating agent: when to use this role. */
	description: string;
	/** "provider/id" or an id of the main provider; empty: the Sub-agents model choice (Settings → Models). */
	model?: string;
	/** Tool names or globs (`mcp__grafana__*`); `subagent` is never given to a child. */
	tools: string[];
	/** Tool-round limit for one task, 1..1000. */
	maxTurns?: number;
	/** read-only: every call that would change something is refused; inherit: approvals reach the owner. */
	access: RoleAccessMode;
	/** The role's instructions, given to the child as its conversation instructions. */
	instructions: string;
}

export interface RoleView extends RoleFields {
	source: "builtin" | "custom";
	/** Custom: it has the name of a built-in, which it replaces. */
	overrides?: boolean;
	/** Built-in: a custom role replaces it. */
	replaced?: boolean;
	/** Built-in: false while the feature behind it (the browser) is off. */
	available?: boolean;
}

/** What is saved (`roles` section): the owner's custom roles. */
export type RolesValues = { roles: RoleFields[] };

/** The section's `meta`: the built-in roles, the owner's custom ones and the limits. */
export type RolesMeta = { builtin: RoleView[]; custom: RoleView[]; limits: { maxRoles: number; maxInstructions: number; maxDescription: number } };

export interface RunbookView {
	name: string;
	description: string;
	source: "builtin" | "custom";
	/** Custom: it has the name of a built-in, which it replaces. */
	overrides?: boolean;
	/** Built-in: a custom runbook replaces it. */
	replaced?: boolean;
	/** Characters/bytes of the text (custom: the markdown body; built-in: SKILL.md). */
	bytes: number;
	updatedAt?: number;
}

/** What the owner edits (the fields of a custom runbook). */
export type CustomRunbookFields = { name: string; description: string; body: string; updatedAt?: number };

/** What is saved (`runbooks` section): the owner's custom runbooks. */
export type RunbooksValues = { runbooks: CustomRunbookFields[] };

/** The section's `meta`: the built-in runbooks, the owner's custom ones and the limits. */
export type RunbooksMeta = { builtin: RunbookView[]; custom: RunbookView[]; limits: { maxBodyBytes: number; maxRunbooks: number; maxDescription: number } };

/** `ack.data` for `runbook_read`. */
export interface RunbookReadAckData {
	name: string;
	source: "builtin" | "custom";
	description: string;
	/** Custom: the markdown body as stored. Built-in: the SKILL.md file. */
	text: string;
}

export type AgentsClientFrame = { type: "runbook_read"; reqId?: string; name: string; source: "builtin" | "custom" };