/** Slash commands understood by the composer. */
import type { FoldAckData } from "@jeffi/shared/protocol";

export interface SlashCommand {
	name: string;
	args?: string;
	description: string;
}

export const SLASH_COMMANDS: readonly SlashCommand[] = [
	{ name: "new", args: "[title]", description: "Start a new conversation" },
	{ name: "compact", args: "[instructions]", description: "Summarise the conversation to free context" },
	{ name: "reset", args: "[handoff note]", description: "Clear context, keep a handoff note" },
	{ name: "fold", description: "Seal finished work into an episode and clear context" },
	{ name: "hosts", description: "Show hosts and their connection state" },
	{ name: "approvals", description: "Show pending approvals everywhere" },
	{ name: "vault", args: "[lock]", description: "Unlock the vault (or lock it)" },
	{ name: "model", description: "Models, provider keys and custom endpoints" },
	{ name: "help", description: "Keyboard shortcuts and commands" },
	{ name: "tour", description: "Take the guided tour of Jeffi" },
];

const MEMBER_COMMANDS: ReadonlySet<string> = new Set(["new", "approvals", "help"]);

/**
 * Members only get the commands that never open admin screens. `/fold` is offered to everyone, but only on a primary
 * timeline (`primary` defaults to `false` unless the caller confirms the open chat is primary).
 */
export function slashCommandsFor(isAdmin: boolean, primary = false): readonly SlashCommand[] {
	if (isAdmin && primary) return SLASH_COMMANDS;
	return SLASH_COMMANDS.filter((c) => (c.name === "fold" ? primary : isAdmin || MEMBER_COMMANDS.has(c.name)));
}

/** Where `/fold` works, for Help when the open chat is not that timeline: it seals the person's own primary chat only. */
export function foldHelpNote(isAdmin: boolean, onPrimary: boolean, primaryTitle?: string): string | undefined {
	return onPrimary ? undefined : `in ${primaryTitle?.trim() || (isAdmin ? "Main" : "Home")}`;
}

/** Whether Send works: there is text, and the composer is not locked (someone else's run) unless it is a known slash command, which is not a message into that run. */
export function composerSendable(text: string, locked: boolean, commands: readonly SlashCommand[]): boolean {
	const t = text.trim();
	if (t === "") return false;
	return !locked || isCommand(t, commands);
}

/** Whether the text runs a command, rather than being a message. */
export function isCommand(text: string, commands: readonly SlashCommand[]): boolean {
	const slash = parseSlash(text);
	return slash !== null && isKnownSlash(slash.name, commands);
}

/** What the composer says after `/fold` (ack data `FoldAckData`). */
export function foldToast(data: FoldAckData | undefined): string {
	if (!data?.folded) return data?.reason ?? "Nothing to fold yet.";
	return data.kept ? `Saved episode: ${data.hint ?? "untitled"}` : "Folded routine session.";
}

export interface ParsedSlash {
	name: string;
	rest: string;
}

/** `/compact keep the nginx findings` → { name: "compact", rest: "keep the nginx findings" }. */
export function parseSlash(text: string): ParsedSlash | null {
	const m = /^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim());
	if (!m) return null;
	return { name: m[1]!.toLowerCase(), rest: (m[2] ?? "").trim() };
}

/** Commands matching what is typed so far; only while the input is a single `/word`. */
export function slashMatches(text: string, commands: readonly SlashCommand[] = SLASH_COMMANDS): SlashCommand[] {
	const m = /^\/([\w-]*)$/.exec(text);
	if (!m) return [];
	const q = m[1]!.toLowerCase();
	const starts = commands.filter((c) => c.name.startsWith(q));
	const contains = commands.filter((c) => !c.name.startsWith(q) && c.name.includes(q));
	return [...starts, ...contains];
}

export function isKnownSlash(name: string, commands: readonly SlashCommand[] = SLASH_COMMANDS): boolean {
	return commands.some((c) => c.name === name);
}
