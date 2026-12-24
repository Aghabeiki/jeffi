/**
 * The keyboard of the approval cards (one call, `ApprovalPrompt`; several, `ApprovalBatchPrompt`): which key means what,
 * as one pure function over what the event hit. `useApprovalKeys` (hooks.ts) reads the DOM into a `KeyContext` and acts.
 * Keys work with focus inside the card, or with nothing being typed (the page, an empty composer for Esc); never after the
 * card expired, while it sends, or behind an overlay.
 */
export interface KeyContext {
	/** The card is the active one, not busy sending, and not expired. */
	live: boolean;
	/** The key was already consumed (an overlay), or a modifier is held. */
	taken: boolean;
	/** The event target is inside the card. */
	inside: boolean;
	/** Nothing is focused (the page), so the digits are not typing. */
	nothingFocused: boolean;
	/** The target is the empty composer: only Esc counts there. */
	emptyComposer: boolean;
	/** The target is a text field (the SSH user on a first contact, the note). */
	textField: boolean;
	/** The target is a radio (it keeps the arrows) or the card itself (Enter picks). */
	radio: boolean;
	box: boolean;
	/** The target is one of the card's choice buttons (`role="option"`): Enter picks the highlighted choice, not the button's own. */
	option: boolean;
	/** The deny note is open. */
	noting: boolean;
	/** The number keys the choices answer to (1, 2 and 3; 2 is absent when no standing approval is offered). */
	nums: readonly number[];
	selected: number;
}

export type KeyAction = { kind: "pick"; index: number } | { kind: "move"; delta: 1 | -1 } | { kind: "deny" } | { kind: "end-note" };

/** What `key` does, or `undefined` when it is not the card's (the caller swallows the event for any action). */
export function approvalKeyAction(key: string, c: KeyContext): KeyAction | undefined {
	if (!c.live || c.taken) return undefined;
	if (c.inside && !c.noting && c.textField) return undefined; // typing in a field of the card: "2" or esc stay keystrokes
	if (c.noting && c.inside) return key === "Escape" ? { kind: "end-note" } : undefined; // the note input handles enter itself
	if (!c.inside && !c.nothingFocused && !(key === "Escape" && c.emptyComposer)) return undefined;
	const byKey = /^\d$/.test(key) ? c.nums.indexOf(Number(key)) : -1;
	if (byKey >= 0) return { kind: "pick", index: byKey };
	if (key === "ArrowDown" && c.inside && !c.radio) return { kind: "move", delta: 1 };
	if (key === "ArrowUp" && c.inside && !c.radio) return { kind: "move", delta: -1 };
	if (key === " " && c.inside && c.option) return { kind: "pick", index: c.selected }; // the browser would click the focused button, which may not be the highlighted one
	if (key === "Enter" && c.inside && (c.box || c.radio || c.option)) return { kind: "pick", index: c.selected };
	if (key === "Escape") return { kind: "deny" };
	return undefined;
}
