/**
 * Member-mode tool filtering on `AgentState.tools` (not array `modelTools`), so `tool_search` only ever
 * searches deferred tools enabled for that member conversation — never admin-only deferred tools (`vault_*`,
 * `skill_read`, `metrics_*`). A stdio MCP or shared-credential HTTP MCP server is reachable only from a household chat,
 * and only while an admin has opened it to household chats.
 */
import type { McpConnectedService, McpServerInfo, UserRole } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { AgentDoc, type Conversation, type ConversationId, type Harness, type Registry, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { memoizedRun } from "../approvals/run-ref.ts";
import { MEMBER_AUTOMATION_TOOLS, MEMBER_HA_TOOLS } from "../guard/actor.ts";
import { MCP_OUTPUT_TOOL } from "../mcp/outputs.ts";
import type { SearchServer } from "../mcp/tool-search.ts";
import { SHOW_TOOL } from "../tools/show.ts";
import { scanAllConversations } from "./conversations.ts";
import { type ConversationMeta, ConversationMetaDoc, sandboxOf } from "./docs.ts";

export type MemberOwnerLookup = (userId: number) => { role: UserRole; canAutomations: boolean; disabled?: boolean; allowedAreas?: readonly string[] } | undefined;

/**
 * Whether a member-mode conversation runs as an eligible person who may use personal OAuth MCP tools (Decisions 13 & 14):
 * household chats (open only to admins and whole-home members; the guard checks each run's `userId` too), or chats owned by
 * an active `admin` or `member`. Never `restricted` or disabled accounts, and never a room speaker's chat (it has no
 * owner).
 */
export function mayUseOAuthInConversation(meta: ConversationMeta | undefined, ownerOf?: MemberOwnerLookup): boolean {
	if (meta?.visibility === "household") return true;
	if (meta?.ownerUserId === undefined) return false;
	if (ownerOf === undefined) return true;
	const owner = ownerOf(meta.ownerUserId);
	return owner !== undefined && owner.disabled !== true && (owner.role === "admin" || owner.role === "member");
}

/** Which MCP tools a member-mode conversation may be offered (McpManager). */
export interface McpToolReach {
	isOAuthTool(registered: string): boolean;
	isHouseholdTool(registered: string): boolean;
}

export interface SearchServerDeps {
	mcp: { searchServers(): { name: string; status: McpServerInfo["status"]; tools: string[]; oauth: boolean; household: boolean }[] };
	ownerOf: MemberOwnerLookup;
	/** A person's own sign-in status per OAuth server (McpOAuth). */
	services: (userId: number) => readonly Pick<McpConnectedService, "server" | "status">[];
}

/**
 * The MCP servers the person behind this run may learn of in this chat, for `tool_search`: an admin's own chat shows all;
 * elsewhere only the servers whose tools they may use here (the guard's rule, guard/actor.ts). No person, none.
 */
export async function searchableServers(api: ToolExecutionApi, context: Context, deps: SearchServerDeps): Promise<SearchServer[]> {
	const userId = (await memoizedRun(api as Partial<ToolExecutionApi>, context))?.userId;
	const person = userId === undefined ? undefined : deps.ownerOf(userId);
	if (userId === undefined || person === undefined || person.disabled === true || person.role === "restricted") return [];
	const meta = await api.snapshot(ConversationMetaDoc, api.conversationId, context);
	if (meta === undefined) return [];
	const all = person.role === "admin" && !sandboxOf(meta, deps.ownerOf).member;
	const oauth = mayUseOAuthInConversation(meta, deps.ownerOf);
	const household = meta.visibility === "household" && (person.role === "admin" || (person.allowedAreas?.length ?? 0) === 0);
	const services = deps.services(userId);
	return deps.mcp
		.searchServers()
		.filter((s) => all || (s.oauth && oauth) || (s.household && household))
		.map((s): SearchServer => {
			let state = s.status === "connected" ? undefined : s.status;
			if (s.oauth && s.status !== "disabled") {
				// Each person signs in: the shared status only says whether anyone's sign-in has listed the tools.
				const signedIn = services.some((mine) => mine.server === s.name && mine.status === "signed_in");
				state = !signedIn ? "needs_auth" : s.status === "needs_auth" ? "connecting" : state;
			}
			return { name: s.name, tools: s.tools, ...(state === undefined ? {} : { state }) };
		});
}

/** Enabled `ToolRegistration`s for a member-mode conversation (`AgentState.tools`). */
export function memberAllowedTools(
	registry: Registry,
	mcp: McpToolReach,
	options: { automations: boolean; primary: boolean; oauth: boolean; household: boolean; voice: boolean },
): ToolRegistration[] {
	const snapshotTools = registry.snapshot().tools();
	const reaches = (name: string) => (options.oauth && mcp.isOAuthTool(name)) || (options.household && mcp.isHouseholdTool(name));
	const hasMcpTool = snapshotTools.some((t) => reaches(t.tool.name));
	const allowed = new Set<string>([
		...MEMBER_HA_TOOLS,
		...(options.automations ? MEMBER_AUTOMATION_TOOLS : []),
		...(options.primary ? ["episode_recall"] : []),
		// Nobody sees a drawing in a voice chat.
		...(options.voice ? [] : [SHOW_TOOL]),
		...(hasMcpTool ? ["tool_search", MCP_OUTPUT_TOOL] : []),
	]);
	return snapshotTools
		.filter((t) => allowed.has(t.tool.name) || reaches(t.tool.name))
		.map((t) => t.tool);
}

/**
 * Keep one chat conversation's `AgentState.tools` in step with its live sandbox while preserving `tool_search`-loaded
 * allowed tools in `modelTools.add` across `touch()`. Disallowed loaded tools, and `modelTools` held as an array, are cleared.
 */
export async function syncConversationTools(
	deps: {
		harness: Harness;
		registry: Registry;
		ownerOf?: MemberOwnerLookup;
		mcp: McpToolReach;
		conversation: (id: ConversationId, context: Context) => Promise<Conversation | undefined>;
	},
	id: ConversationId,
	context: Context = BACKGROUND_CONTEXT,
): Promise<void> {
	const meta = await deps.harness.snapshot(ConversationMetaDoc, id, context);
	if (meta?.kind !== "chat") return;
	const sandbox = sandboxOf(meta, deps.ownerOf);
	const state = await deps.harness.snapshot(AgentDoc, id, context);
	if (!sandbox.member) {
		const clearTools = state?.tools !== undefined;
		const clearModel = Array.isArray(state?.modelTools);
		if (!clearTools && !clearModel) return;
		await (await deps.conversation(id, context))?.configure(
			{ ...(clearTools ? { tools: null } : {}), ...(clearModel ? { modelTools: null } : {}) },
			context,
		);
		return;
	}
	const wanted = memberAllowedTools(deps.registry, deps.mcp, {
		automations: sandbox.automations,
		primary: sandbox.primary === true,
		oauth: mayUseOAuthInConversation(meta, deps.ownerOf),
		household: meta.visibility === "household",
		voice: meta.source === "assist",
	});
	const byName = new Map(wanted.map((t) => [t.name, t]));
	const wantedKey = [...byName.keys()].sort().join(",");
	const currentKey = Array.isArray(state?.tools) ? [...state.tools].sort().join(",") : undefined;
	const currentModel = state?.modelTools;
	let modelPatch: { add: ToolRegistration[] } | null | undefined;
	if (Array.isArray(currentModel)) {
		modelPatch = null;
	} else if (currentModel?.add !== undefined) {
		const kept = currentModel.add.flatMap((name) => {
			const tool = byName.get(name);
			return tool === undefined ? [] : [tool];
		});
		if (kept.length !== currentModel.add.length) modelPatch = kept.length > 0 ? { add: kept } : null;
	}
	if (currentKey === wantedKey && modelPatch === undefined) return;
	await (await deps.conversation(id, context))?.configure(
		{
			...(currentKey === wantedKey ? {} : { tools: wanted }),
			...(modelPatch === undefined ? {} : { modelTools: modelPatch }),
		},
		context,
	);
}

/** Re-sync every non-deleted chat conversation whose sandbox may depend on live MCP tools or revoked users. */
export async function syncAllChatTools(
	deps: Parameters<typeof syncConversationTools>[0] & { isConversationDeleted: (id: number) => boolean },
	context: Context = BACKGROUND_CONTEXT,
): Promise<void> {
	const ids = (await scanAllConversations(deps.harness, context)).filter((record) => !deps.isConversationDeleted(record.id as number)).map((record) => record.id);
	for (const id of ids) await syncConversationTools(deps, id, context);
}
