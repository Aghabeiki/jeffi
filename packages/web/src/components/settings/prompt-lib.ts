/** Pure helpers for Settings → System prompt, the sidebar's row menu, and fork and rewind (tested in prompt.test.ts and ../fork.test.ts). */
import type { ConversationSummary, InstructionsMeta, InstructionsRoleView, InstructionsValues, PromptSectionView, PromptVariantInfo, SettingsView, UserItem } from "@jeffi/shared/protocol";

/** The `instructions` section as the screen sees it: values plus the meta (cap and per-role switches). */
export type InstructionsSettings = Omit<SettingsView<InstructionsValues>, "meta"> & { meta?: InstructionsMeta };

/** "1 234 / 8 000" style counter, and whether the text is over the cap. */
export function counter(length: number, max: number): { text: string; over: boolean; near: boolean } {
	return { text: `${length.toLocaleString("en-US")} / ${max.toLocaleString("en-US")}`, over: length > max, near: length > max * 0.9 && length <= max };
}

/** Line ends as the server stores them (it normalises `\r\n` and trailing whitespace the same way). */
export function normalizeInstructions(text: string): string {
	return text.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
}

/** Role switches the draft changes compared with the saved view's roles. */
export function changedRoles(roles: readonly InstructionsRoleView[] | undefined, draft: Record<string, boolean>): Record<string, boolean> {
	const out: Record<string, boolean> = {};
	for (const role of roles ?? []) {
		const want = draft[role.name];
		if (want !== undefined && want !== role.enabled) out[role.name] = want;
	}
	return out;
}

export function instructionsDirty(view: InstructionsSettings | undefined, text: string, roles: Record<string, boolean>): boolean {
	return normalizeInstructions(text) !== (view?.values.text ?? "") || Object.keys(changedRoles(view?.meta?.roles, roles)).length > 0;
}

/** Tab label of a prompt variant. */
export function variantLabel(v: PromptVariantInfo): string {
	if (v.kind === "subagent") return v.source === "custom" ? `${v.label} (custom)` : v.label;
	return v.label;
}

export const ORIGIN_LABEL: Record<PromptSectionView["origin"], string> = {
	builtin: "built-in",
	live: "live",
	config: "config",
	owner: "yours",
};

/** Sections open by default: short ones and the owner's; long live ones (inventory, MCP guidance) start closed. */
export function openByDefault(section: PromptSectionView): boolean {
	return section.origin === "owner" || section.text.length <= 1200;
}

/** The main list and the Archived list. Sub-agents come with their parent (the server marks them archived too). */
export function splitConversations(conversations: readonly ConversationSummary[]): { active: ConversationSummary[]; archived: ConversationSummary[] } {
	const active: ConversationSummary[] = [];
	const archived: ConversationSummary[] = [];
	for (const c of conversations) (c.archived ? archived : active).push(c);
	archived.sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
	return { active, archived };
}

/** Which actions a conversation's menu offers: sub-agents follow their parent; primary chats (Main / Home) cannot be archived or deleted. */
export function conversationActions(c: ConversationSummary, rootId: string | undefined): { rename: boolean; archive: boolean; restore: boolean; remove: boolean } {
	if (c.kind === "subagent") return { rename: true, archive: false, restore: false, remove: false };
	const isPrimary = c.isPrimary === true || c.id === rootId;
	return { rename: true, archive: !c.archived && !isPrimary, restore: c.archived === true && !isPrimary, remove: !isPrimary };
}

/** Whoever may open a chat may copy it (Fork, Rewind); a sub-agent's and a voice chat can't be copied. */
export const mayCopy = (c: ConversationSummary): boolean => c.kind === "chat" && c.voice !== true;

/** Why a chat can't be copied right now, from its status. Anything else that stops a copy is the server's refusal. */
export function copyBlocked(status: ConversationSummary["status"]): string | undefined {
	if (status === "running") return "This chat is still running. Stop it or let it finish.";
	if (status === "waiting_approval") return "This chat waits for an approval. Answer it first.";
	return undefined;
}

/** What "Continue in private" does, said in the menu before it happens. */
export const privateCopyHint = (role: string | null | undefined): string =>
	role === "admin"
		? "Makes a copy that only you and other admins can open. The agent has all its admin tools there."
		: "Makes a copy that only you and the admins can open. MCP servers shared with the household don't work there.";

/** Rewind is offered on one's own typed messages: a household message names its author, any other chat belongs to one person. */
export function mayRewind(c: ConversationSummary, item: UserItem, userId: number | undefined): boolean {
	if (item.source !== "owner" || !mayCopy(c)) return false;
	return item.author ? item.author.userId === userId : c.ownerUserId === undefined || c.ownerUserId === userId;
}

/** A refused rewind, the reason last: the server's reasons are whole sentences. */
export const rewindFailed = (reason: string): string => `Nothing was changed. Could not make the new chat: ${reason}`;

/** Role-aware row menu actions in the sidebar: every primary chat (pinned or a member's Home in an admin's list) forbids archive, delete, share and lock; a locked chat hides Delete. */
export function convRowMenu(
	c: ConversationSummary,
	rootId: string | undefined,
	actor: { role?: string | null; userId?: number; allowedAreas?: readonly string[] },
	pinnedPrimary = false,
): { rename: boolean; fork: boolean; goPrivate: boolean; archive: boolean; restore: boolean; remove: boolean; mayShare: boolean; lock: boolean } {
	const fork = mayCopy(c);
	const actions = conversationActions(c, rootId);
	const isPrimaryChat = pinnedPrimary || c.isPrimary === true || c.id === rootId;
	const isAdmin = actor.role === "admin";
	const owns = actor.userId !== undefined && c.ownerUserId === actor.userId;
	const mayHousehold = isAdmin || (actor.role === "member" && (actor.allowedAreas?.length ?? 0) === 0);
	if (isPrimaryChat) {
		return { rename: actions.rename && isAdmin, fork, goPrivate: false, archive: false, restore: false, remove: false, mayShare: false, lock: false };
	}
	const household = c.visibility === "household";
	return {
		rename: actions.rename && (isAdmin || owns),
		fork,
		goPrivate: fork && household,
		archive: actions.archive && (isAdmin || owns),
		restore: actions.restore && (isAdmin || owns),
		remove: actions.remove && c.locked !== true && (isAdmin || (owns && !household)),
		mayShare: c.kind === "chat" && mayHousehold && (isAdmin || owns),
		// Only the chat's own person (admins included) locks it, and only a chat that can be deleted at all.
		lock: c.kind === "chat" && actions.remove && owns,
	};
}

/** What a bulk delete of the archived chats answered, as one sentence for the owner. */
export function deleteSummary(data: { deleted?: string[]; skipped?: { title: string; reason: string }[] } | undefined): string {
	const done = data?.deleted?.length ?? 0;
	const skipped = data?.skipped ?? [];
	const head = `Deleted ${done} conversation${done === 1 ? "" : "s"}.`;
	if (skipped.length === 0) return head;
	return `${head} Left ${skipped.length} alone: ${skipped.map((s) => `“${s.title}” (${s.reason})`).join("; ")}`;
}
