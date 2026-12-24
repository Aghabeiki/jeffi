/** The server's own durable documents, stored next to the transcript in the pi-durable session. */
import type { CommandClass, ConversationKind, ConversationVisibility, EpisodeCategory, OwnModel, ThinkingLevelName, UserRole } from "@jeffi/shared/protocol";
import { defineDoc } from "@earendil-works/pi-durable";
import type { Origin } from "../guard/types.ts";
import { HOST_EXECUTION_TOOLS } from "../guard/policy.ts";

/** Why a conversation exists and how it is shown. Absent meta means unattended (fail closed). */
export type ConversationMeta = {
	kind: ConversationKind;
	title: string;
	origin: Origin;
	createdAt: number;
	updatedAt: number;
	/** Conversation id of the parent for subagents. */
	parentId?: number;
	/** "owner" for chat; otherwise what started the conversation. */
	source?: string;
	/** Subagent role (src/agents) for subagent conversations. */
	role?: string;
	/** Hidden from the conversation list; storage keeps it. */
	archived?: boolean;
	/** The household user who created the chat (absent: it belongs to the admin). */
	ownerUserId?: number;
	/** `household`: every signed-in person may open it; default `private` (owner and admins only). */
	visibility?: ConversationVisibility;
	/** `primary`: the person's pinned timeline (the admins' `Main`, each member's `Home`): episodic folding, never deleted, archived or shared. */
	slot?: "primary";
	/** This chat's own model and effort (src/models/chat-model.ts); absent: it follows Settings → Models. */
	ownModel?: OwnModel;
	ownThinking?: ThinkingLevelName;
};

/** A primary timeline: a private chat stamped `slot: "primary"` (a household chat or an Assist voice chat never is one). */
export function isPrimaryConversation(meta: ConversationMeta | undefined): boolean {
	return meta?.slot === "primary" && meta.kind === "chat" && meta.visibility !== "household" && meta.source !== "assist";
}

/** What a conversation's turns may use: the prompt and the offered tools both follow it (the guard checks every call live). `primary`: only when true. */
export type Sandbox = { member: boolean; automations: boolean; primary?: true };

/** The account behind a chat's owner as the sandbox needs it (src/auth `actorById`; absent: unknown or deleted). */
type SandboxOwner = { role: UserRole; canAutomations: boolean; disabled?: boolean } | undefined;

/**
 * The one member-mode decision. Member mode: a household chat, an Assist voice chat, or a chat whose owner is not an
 * active admin (an unknown, deleted or disabled owner fails closed). Automations (ha_trace, ha_config) only in a
 * member's own private chat with "May change automations". Without `ownerOf` (tests), an owned chat is an admin chat.
 */
export function sandboxOf(meta: ConversationMeta | undefined, ownerOf?: (userId: number) => SandboxOwner): Sandbox {
	const shared = meta?.visibility === "household" || meta?.source === "assist";
	const primary = !shared && isPrimaryConversation(meta) ? { primary: true as const } : {};
	if (meta?.ownerUserId === undefined || ownerOf === undefined) return { member: shared, automations: false, ...primary };
	const owner = ownerOf(meta.ownerUserId);
	const active = owner !== undefined && owner.disabled !== true;
	if (!shared && active && owner.role === "admin") return { member: false, automations: false, ...primary };
	return { member: true, automations: !shared && active && owner.canAutomations, ...primary };
}

/** Whether a signed-in person may open this conversation: admins any; whole-home members household chats too; room-limited or restricted accounts only their own private chats. */
export function canAccessConversation(meta: ConversationMeta | undefined, actor: { userId: number; role: UserRole; allowedAreas?: readonly string[] }): boolean {
	if (actor.role === "admin") return true;
	if (meta === undefined || meta.kind !== "chat") return false;
	if (meta.visibility === "household") return actor.role === "member" && (actor.allowedAreas?.length ?? 0) === 0;
	return meta.ownerUserId === actor.userId;
}

export const ConversationMetaDoc = defineDoc<ConversationMeta>({
	kind: "jeffi.meta",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ kind: "chat", title: "", origin: "unattended", createdAt: 0, updatedAt: 0 }),
	checkpointWhen: () => true,
});

/** Copy every defined field of `meta` onto a meta draft (pi-durable documents hold strict JSON: no `undefined`). */
export function writeMeta(draft: ConversationMeta, meta: ConversationMeta): void {
	for (const [key, value] of Object.entries(meta)) if (value !== undefined) (draft as Record<string, unknown>)[key] = value;
}

/** The 1-slot tail of a primary chat: the session folded last (src/harness/episodes.ts), kept or not. Empty before the first fold. */
export type LastSessionState = { sealedAt?: number; hint?: string; category?: EpisodeCategory; firstEntryId?: number; lastEntryId?: number; kept?: boolean; episodeId?: string };

export const LastSessionDoc = defineDoc<LastSessionState>({
	kind: "jeffi.last-session",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => true,
});

/**
 * A standing approval ("don't ask again for <tool> on <host> for N min"): only ever created by the owner's explicit
 * answer, never for `destructive`, never for per-use vault calls. It ends at `expiresAt` (absolute, so a restart keeps
 * it) or once the owner has been inactive in its conversation for the idle period, whichever is first. `run` set: it
 * covers only the run (the owner message or "do it") it was given in: privileged-identity calls, and grants given in
 * a "do it" run. Grants given outside a "do it" run never cover one.
 */
export type StandingGrant = {
	id: string;
	conversationId: number;
	tool: string;
	host: string | null;
	class: CommandClass;
	at: number;
	expiresAt: number;
	callId: string;
	/** Entry id of the user message that started the run the grant is limited to. */
	run?: number;
	/** The household user who gave it; it covers only that user's calls (absent: the admin's grant). */
	grantedBy?: number;
};

export const StandingGrantsDoc = defineDoc<{ grants: StandingGrant[]; activity: Record<string, number> }>({
	kind: "jeffi.standing-grants",
	version: 1,
	scope: "session",
	initial: () => ({ grants: [], activity: {} }),
	checkpointWhen: () => true,
});

/** The run a tool call belongs to: the entry id of the user message that started it, and who sent it. */
export type RunRef = { entry: number; userId?: number; voice?: boolean; satelliteAreaId?: string };

/** When a grant stops applying: its absolute end, or the owner's inactivity in its conversation, whichever is first. */
export function grantDeadline(grant: StandingGrant, activity: Record<string, number>, idleMs: number): number {
	const key = grant.grantedBy === undefined ? String(grant.conversationId) : `${grant.conversationId}:${grant.grantedBy}`;
	const lastOwner = Math.max(grant.at, activity[key] ?? 0);
	return Math.min(grant.expiresAt, lastOwner + idleMs);
}

/** The MCP server a registered tool name (`mcp__<server>__<tool>`) belongs to. */
export function mcpServerFromTool(tool: string): string | undefined {
	const match = /^mcp__(.+?)__/.exec(tool);
	return match?.[1];
}

/** The one scope of the server's Home Assistant read/control tools: a grant given for one covers the others (never a destructive call). */
export const HA_GRANT_SCOPE = "ha";

/** The server's native Home Assistant read and control tools: a grant on one covers the others. `ha_config` is never among them. */
const HA_CONTROL_GRANT_TOOLS: ReadonlySet<string> = new Set(["ha_entities", "ha_history", "ha_trace", "ha_camera_snapshot", "ha_control"]);

/** The scope of an `ha_control` call whose service domain cannot be told (or `homeassistant.*`, which reaches any domain): never covered by a grant. */
const HA_UNSCOPED = `${HA_GRANT_SCOPE}:?`;

/**
 * An `ha_control` call's grant scope: `ha:<service domain>`, so "allow for this session" on `light.turn_on` never covers
 * `script.turn_on` or `valve.open`. The domain is `domain`, else the part of `service` before the dot.
 */
function haControlScope(args: Readonly<Record<string, unknown>>): string {
	const service = typeof args.service === "string" ? args.service : "";
	const raw = typeof args.domain === "string" && args.domain !== "" ? args.domain : service.includes(".") ? service.slice(0, service.indexOf(".")) : "";
	const domain = raw.trim().toLowerCase();
	return /^[a-z0-9_]+$/.test(domain) && domain !== "homeassistant" ? `${HA_GRANT_SCOPE}:${domain}` : HA_UNSCOPED;
}

/**
 * What a standing grant is scoped to: an explicit scope (browser origin), else the MCP server, else the host. With the
 * call's arguments, `ha_control` is scoped to its service domain (`ha:light`); without them, to the shared `ha` scope.
 */
export function grantScopeFor(tool: string, explicitScope: string | undefined, host: string | undefined, args?: Readonly<Record<string, unknown>>): string | undefined {
	const server = mcpServerFromTool(tool);
	if (explicitScope === undefined && HA_CONTROL_GRANT_TOOLS.has(tool)) return tool === "ha_control" && args !== undefined ? haControlScope(args) : HA_GRANT_SCOPE;
	return explicitScope ?? (server === undefined ? host : `mcp:${server}`);
}


/** A grant covers `read` calls (rank 1) and, when given for a changing class, `write`/`dynamic`/`unknown` calls (rank 2) too. */
function grantRank(cls: CommandClass): number {
	return cls === "read" ? 1 : cls === "write" || cls === "dynamic" || cls === "unknown" ? 2 : 3;
}

export function grantCovers(
	grant: StandingGrant,
	call: { conversationId: number; parentConversationId?: number; tool: string; host: string | undefined; class: CommandClass; run: RunRef },
	now: number,
	deadline: number,
): boolean {
	if (grant.conversationId !== call.conversationId && (call.parentConversationId === undefined || grant.conversationId !== call.parentConversationId)) return false;
	if (call.class === "destructive" || grant.class === "destructive") return false;
	if (now >= deadline) return false;
	if ((grant.grantedBy ?? null) !== (call.run.userId ?? null)) return false;
	// A run-limited grant: only within the same run.
	if (grant.run !== undefined && grant.run !== call.run.entry) return false;
	// Same scope: for `ha_control` that is the same service domain (`ha:light` never covers `ha:script`).
	if (grant.host !== (call.host ?? null) || grant.host === HA_UNSCOPED) return false;
	const sameTool =
		grant.tool === call.tool ||
		(grant.host !== null && HOST_EXECUTION_TOOLS.has(grant.tool) && HOST_EXECUTION_TOOLS.has(call.tool)) ||
		(grant.host === HA_GRANT_SCOPE && HA_CONTROL_GRANT_TOOLS.has(grant.tool) && HA_CONTROL_GRANT_TOOLS.has(call.tool)) ||
		(grant.host !== null && grant.host.startsWith("mcp:") && mcpServerFromTool(grant.tool) !== undefined && `mcp:${mcpServerFromTool(call.tool)}` === grant.host);
	return sameTool && grantRank(call.class) <= grantRank(grant.class);
}
