/** Small hooks of the live view: whether the device is a phone, and the size of an element. */
import type { BrowserSessionInfo } from "@jeffi/shared/protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import * as lv from "../../lib/live-view.ts";
import type { Size } from "../../lib/live-view.ts";
import { resumeStep } from "../../lib/fill-vault.ts";
import { useShell } from "../shell-context.ts";

export function usePhone(): boolean {
	const query = () => lv.isPhoneLike({ coarsePointer: matchMedia("(pointer: coarse)").matches, width: window.innerWidth });
	const [phone, setPhone] = useState(query);
	useEffect(() => {
		const update = () => setPhone(query());
		window.addEventListener("resize", update);
		return () => window.removeEventListener("resize", update);
	}, []);
	return phone;
}

/** The size of an element's content box, kept up to date. */
export function useSize(ref: React.RefObject<HTMLElement | null>): Size {
	const [size, setSize] = useState<Size>({ w: 0, h: 0 });
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const update = () => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
		update();
		const observer = new ResizeObserver(update);
		observer.observe(el);
		return () => observer.disconnect();
	}, [ref]);
	return size;
}

/**
 * After the owner's "Fill from vault" has filled the page, the live view goes to control (once per fill) so they can press
 * Sign in at once; the agent was held off during the fill and waits for them to release control.
 */
export function useControlAfterFill(filled: boolean, takeControl?: () => void): void {
	useEffect(() => {
		if (filled) takeControl?.();
		// eslint-disable-next-line react-hooks/exhaustive-deps -- only the moment the fill ends matters, not a new callback
	}, [filled]);
}

/**
 * "Show the card": whenever the chat shows an approval (any path: the live view's own button, the banner, the top bar,
 * the approvals dialog) the live view steps out of the way (full screen left, the screen hidden), and the owner's own
 * view of the page comes back once nothing waits for them any more. The shell owner calls `collapse`; it is registered
 * here. Coming back is scoped to the session's conversation: a stopped browser or another chat never resumes.
 */
export function useShowCard(session: BrowserSessionInfo | undefined, watching: boolean, setWatching: (watching: boolean) => void, leaveFullscreen: () => Promise<void>): { showCard: () => Promise<void>; cancelResume: () => void } {
	const shell = useShell();
	const [resume, setResume] = useState<string | null>(null); // the conversation whose view was folded away
	const conversationId = session?.conversationId;
	const step = resumeStep(resume, session);
	useEffect(() => {
		if (step === "drop") setResume(null); // the browser stopped or the owner is in another chat
		else if (step === "watch") {
			setResume(null);
			setWatching(true);
		}
	}, [step, setWatching]);
	const latest = useRef({ watching, conversationId, leaveFullscreen });
	latest.current = { watching, conversationId, leaveFullscreen };
	const { setLiveCollapse } = shell;
	useEffect(
		() =>
			setLiveCollapse(async () => {
				const now = latest.current;
				if (now.conversationId === undefined) return;
				await now.leaveFullscreen();
				if (now.watching) setResume(now.conversationId);
				setWatching(false);
			}),
		[setLiveCollapse, setWatching],
	);
	return { showCard: async () => shell.showApproval(conversationId), cancelResume: () => setResume(null) };
}
