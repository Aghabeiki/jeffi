/**
 * Settings → System prompt (admin session only, over the WebSocket like every other frame).
 *
 * - `prompt_get` returns, as its ack data, the system prompt a conversation of the chosen variant gets right now,
 *   rendered by the server from the same sections the model request is built from, split by section and redacted like
 *   every other sink. Read-only: the built-in prompt is not editable.
 * - "Your instructions" are the `instructions` section of the generic settings RPC (settings-protocol.ts): the owner's
 *   own text (at most `INSTRUCTIONS_MAX` characters), added to the prompt as a labelled owner section after the
 *   built-in rules, from the next model request of every conversation. It cannot loosen the guard or the policy. The
 *   agent has no tool to change it; saves are audited.
 */

/** Which prompt to show: the main agent (`main`: chats) or `role:<name>` (a sub-agent). */
export type PromptVariantId = string;

export interface PromptVariantInfo {
	id: PromptVariantId;
	label: string;
	kind: "main" | "subagent";
	/** Sub-agent roles: built in, or one of your own (Settings → Sub-agents). */
	source?: "builtin" | "custom";
	/** Sub-agent roles: their access (read-only roles run as unattended). */
	access?: "read-only" | "inherit";
}

export interface PromptSectionView {
	/** The section key as the model sees it (`<key>…</key>`). */
	key: string;
	/** A short human label. */
	label: string;
	/** builtin: fixed rules · live: built from current state (hosts, notes, MCP servers) · config: sub-agent role files · owner: your instructions. */
	origin: "builtin" | "live" | "config" | "owner";
	/** Exactly what the model gets for this section (tags included), redacted. */
	text: string;
}

export interface PromptView {
	variant: PromptVariantId;
	variants: PromptVariantInfo[];
	sections: PromptSectionView[];
	/** The whole system prompt: the sections joined with a blank line, as the model request carries it (redacted). */
	text: string;
	/** Tools offered to this variant, by name. */
	tools: string[];
	/** What the preview had to assume (e.g. that a read-only role runs unattended). */
	notes: string[];
	generatedAt: number;
}

export interface InstructionsRoleView {
	name: string;
	source: "builtin" | "custom";
	/** Whether this sub-agent role also gets your instructions. */
	enabled: boolean;
	/** The default for this role (on, except `browser`). */
	defaultEnabled: boolean;
}

export const INSTRUCTIONS_MAX = 8000;

/** What is saved (`instructions` section): the owner's text and the per-role sub-agent switches. */
export type InstructionsValues = { text: string; roles: Record<string, boolean>; updatedAt?: number };

/** The section's `meta`: the cap and every sub-agent role with its switch. */
export type InstructionsMeta = { max: number; roles: InstructionsRoleView[] };

export type PromptClientFrame = { type: "prompt_get"; reqId?: string; variant?: PromptVariantId };

export const PROMPT_FRAME_TYPES: ReadonlySet<string> = new Set(["prompt_get"]);