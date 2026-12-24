/** A small card above a status bar button (cost, the chat's model). The footer clips, so the card is fixed-position. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAppState } from "../hooks.ts";
import { consumeKey } from "../lib/focus.ts";

/** `floating` false: a dialog shows the content instead, and closes itself. */
export function useFooterCard(floating = true) {
	const [open, setOpen] = useState(false);
	const [anchor, setAnchor] = useState<{ left: number; bottom: number }>({ left: 0, bottom: 0 });
	const button = useRef<HTMLButtonElement>(null);
	const card = useRef<HTMLDivElement>(null);
	const close = useCallback(() => {
		// Focus comes back from inside the card; a person who had moved elsewhere stays there.
		if (!floating || button.current?.parentElement?.contains(document.activeElement)) button.current?.focus();
		setOpen(false);
	}, [floating]);

	const currentId = useAppState((s) => s.currentId);
	// The card describes the chat it was opened in.
	useEffect(() => setOpen(false), [currentId]);
	useLayoutEffect(() => {
		const rect = button.current?.getBoundingClientRect();
		if (!open || !floating || !rect || !card.current) return;
		setAnchor({ left: Math.max(8, Math.min(rect.left, window.innerWidth - card.current.offsetWidth - 8)), bottom: window.innerHeight - rect.top + 6 });
	}, [open, floating]);
	useEffect(() => {
		if (!open || !floating) return;
		// Capture phase and consumed: the Escape that closes the card must not also deny an approval or stop the run.
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			consumeKey(e);
			close();
		};
		const onPointer = (e: Event) => {
			if (!button.current?.parentElement?.contains(e.target as Node)) setOpen(false);
		};
		const onResize = () => setOpen(false);
		window.addEventListener("keydown", onKey, true);
		document.addEventListener("pointerdown", onPointer);
		window.addEventListener("resize", onResize);
		return () => {
			window.removeEventListener("keydown", onKey, true);
			document.removeEventListener("pointerdown", onPointer);
			window.removeEventListener("resize", onResize);
		};
	}, [open, floating, close]);

	return { open, toggle: () => setOpen((o) => !o), close, button, card, anchor };
}
