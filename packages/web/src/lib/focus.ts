/** What Tab can land on inside a dialog: enabled controls, links, summaries and explicit tab stops (one list for every focus trap). */
export const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/**
 * Where Tab goes in a dialog that traps it (`items`: its focusable controls in order, `box`: the dialog itself): the control
 * to focus (the caller prevents the default), `null` when there is nothing to land on (swallow the key), `undefined`
 * when the browser's own move stays inside. Focus outside the box, or on the box itself with Shift, wraps to an end.
 */
export function tabTarget<E>(items: readonly E[], active: unknown, box: { contains(n: never): boolean }, shift: boolean): E | null | undefined {
	const first = items[0];
	const last = items.at(-1);
	if (first === undefined || last === undefined) return null;
	if (!box.contains(active as never)) return shift ? last : first;
	if (shift && (active === first || active === box)) return last;
	if (!shift && active === last) return first;
	return undefined;
}

/** The controls Tab can reach inside `box`: focusable and shown (hidden ones cannot take focus; the focused one always counts). */
export function visibleFocusables(box: Element): HTMLElement[] {
	return [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0 || el === document.activeElement);
}

/** Marks a shell-view toggle so the approval cards' key handler leaves its keys (enter, space, digits, esc) to the button. */
export const TOGGLE_ATTR = "data-approval-toggle";

/** True when the key's target is a shell-view toggle: the approval cards' document-level key handlers skip it. */
export function onToggle(target: EventTarget | null): boolean {
	return (target as Element | null)?.closest?.(`[${TOGGLE_ATTR}]`) != null;
}

/** A radio or checkbox: an input the owner picks with, not types into (the approval card's keys keep working with one focused). */
export function isChoiceInput(el: Element | null): el is HTMLInputElement {
	return !!el && el.tagName === "INPUT" && ["radio", "checkbox"].includes((el as HTMLInputElement).type);
}

/** An element that takes typed text: a textarea or an input that is not a button or a choice. */
export function isTextField(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
	return !!el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && (el as HTMLInputElement).type !== "button" && !isChoiceInput(el)));
}

/** The tab to focus after `key` in a tablist of `count` tabs with `current` selected (roving tabindex); undefined for other keys. */
export function nextTabIndex(key: string, current: number, count: number): number | undefined {
	if (count === 0) return undefined;
	if (key === "ArrowRight" || key === "ArrowDown") return (current + 1) % count;
	if (key === "ArrowLeft" || key === "ArrowUp") return (current - 1 + count) % count;
	if (key === "Home") return 0;
	if (key === "End") return count - 1;
	return undefined;
}

/**
 * One rule for who owns Escape (and Tab) while an overlay is open: an overlay (modal dialog, lightbox, cost card) listens
 * on `window` in the capture phase, the first stop on the way down, and consumes the key here. The approval cards listen
 * on `document` in the capture phase, so they run after every overlay and also skip a key that was consumed.
 */
export function consumeKey(e: KeyboardEvent): void {
	e.preventDefault();
	e.stopImmediatePropagation();
}

export function keyConsumed(e: Pick<KeyboardEvent, "defaultPrevented">): boolean {
	return e.defaultPrevented;
}

/**
 * Something sits over the chat: a dialog (Settings, Help, Vault, the tour, the cost card, the lightbox), a row menu, the
 * phone drawer's backdrop, or the live view in full screen. Each renders while open and unmounts when closed. Not every
 * overlay can take Escape in the capture phase (Settings lets its inline editors see it first), so the approval cards
 * ask this instead: while an overlay is open they neither answer keys nor take focus.
 */
export function overlayOpen(doc: Pick<Document, "fullscreenElement" | "querySelector"> = document): boolean {
	// A closed drawer stays mounted but inert: anything left open inside it is not over the chat.
	const open = ':is([role="dialog"], [role="menu"], .backdrop, .live-overlay, .live-full):not([inert] *)';
	return doc.fullscreenElement != null || doc.querySelector(open) !== null;
}
