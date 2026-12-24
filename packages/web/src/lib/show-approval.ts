/**
 * "Show this approval": the one owner of getting the owner's eyes onto a pending approval card in the chat. The shell
 * (components/App.tsx) supplies the real controller and DOM; the steps live here so they are tested without either.
 */
import type { ApprovalRequest } from "@jeffi/shared/protocol";

export interface ShowApprovalView {
	approvals: readonly Pick<ApprovalRequest, "conversationId">[];
	currentId: string | null;
	/** The open conversation shows a window around an old episode, not the latest items (the card is not in it). */
	detached: boolean;
	/** The open conversation's items are the ones of `currentId` (a switch has loaded). */
	loaded: boolean;
}

export interface ShowApprovalEnv {
	/** The state right now: read again at every step, never captured. */
	read(): ShowApprovalView;
	select(conversationId: string): void;
	/** Back to the latest items (and the bottom of the list). */
	latest(): void;
	/** Scroll the open conversation's list to its active approval card, top first, and stop it following the bottom. */
	reveal(): void;
	/** The mounted card of this conversation that the owner must answer, if any. */
	findCard(conversationId: string): HTMLElement | null;
	/** Run once per frame until it returns true; the returned function stops it. */
	everyFrame(step: () => boolean): () => void;
	/** The chat has no single card to go to (several chats wait): list them. */
	openList(): void;
	/** Get what hides the chat out of the way (the live view, full screen) before the card is shown. */
	collapse(): Promise<void>;
}

/** Frames to wait for the transcript to mount the card after a switch or reveal (about a second): bounded, never a busy loop. */
export const FRAMES = 60;

export interface ApprovalShower {
	/**
	 * With a conversation (the live view's own, a banner or a row of the approvals dialog) only that chat's approval counts:
	 * another chat's card is not shown in its place. Without one (the top bar) the open chat's, else the list of all.
	 * One wait at a time: a new call replaces the one in flight.
	 */
	show(conversationId?: string): void;
	/** Stop the wait in flight (unmount). */
	cancel(): void;
}

export function createApprovalShower(env: ShowApprovalEnv): ApprovalShower {
	let stop: (() => void) | undefined;
	let token = 0;
	const cancel = () => {
		token++;
		stop?.();
		stop = undefined;
	};
	const show = (conversationId?: string) => {
		cancel();
		const view = env.read();
		const target = conversationId ?? view.currentId;
		const waiting = target === null ? false : view.approvals.some((a) => a.conversationId === target);
		if (conversationId === undefined && !waiting) return view.approvals.length > 0 ? env.openList() : undefined;
		if (!waiting || target === null) return; // answered or expired meanwhile: nothing to show
		const mine = token;
		void env.collapse().then(() => {
			if (mine !== token) return;
			const now = env.read();
			if (target !== now.currentId) env.select(target);
			else if (now.detached) env.latest();
			let frames = 0;
			let revealed = false;
			stop = env.everyFrame(() => {
				if (mine !== token) return true;
				const s = env.read();
				if (s.currentId !== target) return true; // the owner went elsewhere meanwhile
				if (s.loaded && !s.detached) {
					if (!revealed) {
						revealed = true;
						env.reveal();
					}
					const card = env.findCard(target);
					if (card) {
						card.focus({ preventScroll: true });
						return true;
					}
				}
				return ++frames >= FRAMES;
			});
		});
	};
	return { show, cancel };
}
