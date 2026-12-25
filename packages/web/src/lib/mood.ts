/** What the open chat is doing, as the mood of Jeffi's icon. Pure: the icon (`components/LiveMark.tsx`) only draws it. */
import type { Live } from "@jeffi/shared/protocol";

export type Mood = "idle" | "working" | "long" | "waiting" | "done" | "failed";

/** A run this old counts as working for a while. */
export const LONG_RUN_MS = 30_000;
/** How long "finished" stays before the icon is idle again. */
export const DONE_MS = 4_000;

export interface MoodInput {
	status: Live["status"];
	compacting: boolean;
	/** An approval waits for this person's answer. */
	asked: boolean;
	/** The run is older than `LONG_RUN_MS`. */
	long: boolean;
	/** The person just saw this chat's run end. */
	ended: boolean;
}

export function iconMood({ status, compacting, asked, long, ended }: MoodInput): Mood {
	if (asked) return "waiting";
	// `waiting_approval` without a card is someone else's yes: for this person the run is still going.
	if (status === "running" || status === "waiting_approval" || compacting) return long ? "long" : "working";
	if (status === "failed") return "failed";
	return ended ? "done" : "idle";
}

export interface ChatRun {
	id: string;
	loaded: boolean;
	status: Live["status"];
	/** The run did not end with its answer (stopped, or failed). */
	cut: boolean;
}

/**
 * Follows the run a person is watching: `watched` is the chat whose run was last seen going on screen. It ended in front
 * of them when that same chat turns idle with an answer; another chat, a hidden page or a chat still loading forgets it.
 */
export function watchRun(watched: string | undefined, chat: ChatRun | undefined, visible: boolean): { watched: string | undefined; ended: boolean } {
	if (!visible || !chat?.loaded) return { watched: undefined, ended: false };
	if (chat.status === "running" || chat.status === "waiting_approval") return { watched: chat.id, ended: false };
	return { watched: undefined, ended: watched === chat.id && chat.status === "idle" && !chat.cut };
}
