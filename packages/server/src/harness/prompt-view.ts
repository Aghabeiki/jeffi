/**
 * Settings → System prompt: the system prompt a conversation gets right now, rendered from the same sections pi-durable
 * renders before every model request (the resolved agent's `sections`, wrapped as `<key>\n…\n</key>` and joined with a
 * blank line, as pi-ai joins them into the request), so the view cannot drift from what the model receives.
 *
 * - `main`: the root chat, as it is (its own agent and metadata).
 * - `unattended`: a run nobody watches, with the root's sections and unattended metadata.
 * - `role:<name>`: a sub-agent of that role under the owner's chat: the root's sections with sub-agent metadata, then the
 *   role's instructions exactly as the subagent tool gives them (src/agents/subagent.ts).
 *
 * Every section is redacted for display with the guard, like every other sink.
 */
import type { PromptSectionView, PromptVariantInfo, PromptView } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Agent, DocumentReader, PromptInput, PromptSection } from "@earendil-works/pi-durable";
import { NO_SEARCH_NOTE, roleUsesWebSearch } from "../agents/brain.ts";
import { type Role, selectTools, SUBAGENT_EAGER_TOOLS_MAX } from "../agents/roles.ts";
import { type ConversationMeta, ConversationMetaDoc } from "./docs.ts";
import { OWNER_CUSTOM_KEY } from "./prompt.ts";
import type { AgentRuntime } from "./runtime.ts";

/** pi-durable's reserved key for a conversation's `instructions` (rendered last). */
const INSTRUCTIONS_KEY = "instructions";

const SECTION_INFO: Record<string, { label: string; origin: PromptSectionView["origin"] }> = {
	identity: { label: "Identity and safety", origin: "builtin" },
	operating_rules: { label: "Operating rules", origin: "builtin" },
	inventory: { label: "Host inventory", origin: "live" },
	host_notes: { label: "Host notes index", origin: "live" },
	memory: { label: "Memory index", origin: "live" },
	runbooks: { label: "Runbooks", origin: "live" },
	subagent_roles: { label: "Sub-agent roles", origin: "live" },
	mcp_guidance: { label: "MCP server guidance", origin: "live" },
	conversation: { label: "This conversation", origin: "builtin" },
	[OWNER_CUSTOM_KEY]: { label: "Your instructions", origin: "owner" },
	[INSTRUCTIONS_KEY]: { label: "Role instructions", origin: "config" },
	home_assistant: { label: "Home Assistant", origin: "live" },
	episodes: { label: "Past episodes", origin: "live" },
	codemode: { label: "Code mode", origin: "live" },
};

export function sectionInfo(key: string): { label: string; origin: PromptSectionView["origin"] } {
	return SECTION_INFO[key] ?? { label: key.replace(/_/g, " "), origin: "live" };
}

export function promptVariants(runtime: AgentRuntime): PromptVariantInfo[] {
	const roles = runtime.brain.roles;
	return [
		{ id: "main", label: "Main agent", kind: "main" },
		...roles.names().map((name): PromptVariantInfo => {
			const role = roles.get(name)!;
			return { id: `role:${name}`, label: name, kind: "subagent", source: role.source === "builtin" ? "builtin" : "custom", access: role.access };
		}),
	];
}

/** The role's conversation instructions, exactly as the subagent tool joins them. */
export function roleInstructions(runtime: AgentRuntime, role: Role): string {
	const notes = !runtime.searchActive() && roleUsesWebSearch(role) ? NO_SEARCH_NOTE : undefined;
	return [role.instructions, notes].filter((s) => s !== undefined && s !== "").join("\n\n");
}

/** A document reader that answers `jeffi.meta` with `meta` and everything else from the harness. */
function readerWith(runtime: AgentRuntime, meta: ConversationMeta | undefined): DocumentReader {
	const harness = runtime.harness as unknown as DocumentReader;
	if (meta === undefined) return harness;
	return {
		snapshot: ((token: unknown, ...rest: unknown[]) => (token === ConversationMetaDoc ? Promise.resolve(meta) : (harness.snapshot as (...a: unknown[]) => unknown)(token, ...rest))) as DocumentReader["snapshot"],
		snapshotAsOf: ((...args: unknown[]) => (harness.snapshotAsOf as (...a: unknown[]) => unknown).apply(harness, args)) as DocumentReader["snapshotAsOf"],
	};
}

/** Renders sections like pi-durable's `renderSections` (undefined omits, tags wrap), without the cache bookkeeping. */
async function render(sections: readonly PromptSection[], input: PromptInput, context: Context): Promise<{ key: string; text: string }[]> {
	const out: { key: string; text: string }[] = [];
	for (const section of sections) {
		let text: string | undefined;
		try {
			text = await section.render(input, context);
		} catch (error) {
			out.push({ key: section.key, text: `(this section failed to render: ${(error as Error).message}; the model keeps its previous text)` });
			continue;
		}
		if (text === undefined) continue;
		out.push({ key: section.key, text: section.tag === false ? text : `<${section.key}>\n${text}\n</${section.key}>` });
	}
	return out;
}

export class PromptViewError extends Error {
	override name = "PromptViewError";
}

export async function buildPromptView(runtime: AgentRuntime, variant = "main", options: { context?: Context } = {}): Promise<PromptView> {
	const context = options.context ?? BACKGROUND_CONTEXT;
	const root = await runtime.conversation(runtime.rootId as number, context);
	if (root === undefined) throw new PromptViewError("the root conversation is missing");
	const agent: Agent = await root.agent(context);
	const now = Date.now();
	const notes: string[] = [];
	const base = agent.sections.filter((s) => s.key !== INSTRUCTIONS_KEY);
	let sections: readonly PromptSection[];
	let meta: ConversationMeta | undefined;
	let tools: string[];

	if (variant === "main") {
		sections = agent.sections;
		tools = agent.tools.map((t) => t.name);
	} else if (variant.startsWith("role:")) {
		const role = runtime.brain.roles.get(variant.slice("role:".length));
		if (role === undefined) throw new PromptViewError(`unknown sub-agent role ${variant.slice(5)}`);
		meta = { kind: "subagent", title: "", origin: role.access === "read-only" ? "unattended" : "interactive", createdAt: now, updatedAt: now, role: role.name };
		const instructions = roleInstructions(runtime, role);
		sections = instructions === "" ? base : [...base, { key: INSTRUCTIONS_KEY, render: () => instructions }];
		const registered = runtime.registry.snapshot().tools();
		const available = [...new Set(registered.map((t) => t.tool.name))];
		const deferred = new Set(registered.filter((t) => t.tool.deferred === true).map((t) => t.tool.name));
		const selected = selectTools(role, available).filter((n) => n !== "tool_search");
		tools =
			selected.length <= SUBAGENT_EAGER_TOOLS_MAX
				? selected
				: [...selected.filter((n) => !deferred.has(n)), ...(selected.some((n) => deferred.has(n)) && available.includes("tool_search") ? ["tool_search"] : [])];
		notes.push(
			role.access === "read-only"
				? "As delegated from your chat. Read-only role: it runs as unattended, so the guard refuses every call that would change something."
				: "As delegated from your chat: its calls that need approval ask you, naming the role. Delegated from an unattended run it is unattended too.",
		);
	} else {
		throw new PromptViewError(`unknown prompt variant ${variant}`);
	}

	const input: PromptInput = { conversationId: root.id, agent, env: undefined, shown: {}, read: readerWith(runtime, meta) };
	const rendered = await render(sections, input, context);
	const views: PromptSectionView[] = rendered.map(({ key, text }) => ({ key, ...sectionInfo(key), text: runtime.guard.redact(text) }));
	return {
		variant,
		variants: promptVariants(runtime),
		sections: views,
		text: views
			.map((s) => s.text)
			.filter((t) => t.length > 0)
			.join("\n\n"),
		tools,
		notes,
		generatedAt: now,
	};
}
