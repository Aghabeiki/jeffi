/**
 * The guided tour and the "Get started" checklist, without React or the DOM: the first-run flag, finding a step's
 * target, placing the card, and deriving the checklist from live state. Words live in content.ts.
 */
import type { PushState } from "../lib/push.ts";
import { CHECKLIST_COPY, CHECKLIST_STATE_TEXT, type ChecklistId, TOUR_STEPS, type TourStep } from "./content.ts";

export { TOUR_STEPS };
export type { TourStep };

// ------------------------------------------------------------------ first-run flag (per browser)

export const TOUR_KEY = "jeffi.tour";
export const SETUP_HIDDEN_KEY = "jeffi.setup.hidden";

type KV = Pick<Storage, "getItem" | "setItem">;

/** The tour starts by itself only in a browser that has never shown it. Without storage (private mode) it never does. */
export function shouldAutoStartTour(storage: KV | null | undefined): boolean {
	if (!storage) return false;
	try {
		return storage.getItem(TOUR_KEY) === null;
	} catch {
		return false;
	}
}

/** Remember that this browser has seen the tour (set when it is first shown, so it runs once even if left mid-way). */
export function markTourSeen(storage: KV | null | undefined): void {
	try {
		storage?.setItem(TOUR_KEY, "done");
	} catch {
		/* private mode */
	}
}

export function setupHidden(storage: KV | null | undefined): boolean {
	try {
		return storage?.getItem(SETUP_HIDDEN_KEY) === "1";
	} catch {
		return false;
	}
}

export function setSetupHidden(storage: KV | null | undefined, hidden: boolean): void {
	try {
		storage?.setItem(SETUP_HIDDEN_KEY, hidden ? "1" : "0");
	} catch {
		/* private mode */
	}
}

// ------------------------------------------------------------------ targets and placement

/**
 * The element to spotlight for a step: the first of its selectors that matches an element that is really shown.
 * `null` means "show the card in the middle" (nothing to point at).
 */
export function resolveTarget<T>(step: Pick<TourStep, "targets">, query: (selector: string) => T | null, shown: (el: T) => boolean): T | null {
	for (const selector of step.targets) {
		const el = query(selector);
		if (el !== null && shown(el)) return el;
	}
	return null;
}

export interface Box {
	top: number;
	left: number;
	width: number;
	height: number;
}

/**
 * Whether a measured box can be pointed at: zero-sized, or off to the side like a closed drawer, counts as absent.
 * Above or below the screen is fine: it is scrolled into view.
 */
export function boxShown(r: Box, viewport: { width: number; height: number }): boolean {
	if (r.width < 1 || r.height < 1) return false;
	return r.left + r.width > 0 && r.left < viewport.width;
}

export type Placement = "center" | "right" | "below" | "above" | "dock-top" | "dock-bottom";

export interface CardPosition {
	top: number;
	left: number;
	width: number;
	placement: Placement;
}

export const NARROW = 640;
const MARGIN = 12;
const GAP = 14;

/**
 * Where the card goes. Phones: full width, docked to the screen edge away from the target. Wider screens: to the
 * right of a narrow target (sidebar items), else below or above it, always clamped inside the viewport.
 */
export function placeCard(target: Box | null, viewport: { width: number; height: number }, card: { width: number; height: number }): CardPosition {
	const vw = viewport.width;
	const vh = viewport.height;
	const width = Math.min(card.width, vw - 2 * MARGIN);
	const h = Math.min(card.height, vh - 2 * MARGIN);
	const clampTop = (t: number) => Math.max(MARGIN, Math.min(vh - h - MARGIN, t));
	const clampLeft = (l: number) => Math.max(MARGIN, Math.min(vw - width - MARGIN, l));
	if (!target) return { top: clampTop((vh - h) / 2), left: clampLeft((vw - width) / 2), width, placement: "center" };

	if (vw < NARROW) {
		const left = clampLeft((vw - width) / 2);
		const bottomTop = vh - h - MARGIN;
		const overlapBottom = Math.max(0, target.top + target.height - bottomTop);
		const overlapTop = Math.max(0, MARGIN + h - target.top);
		const centre = target.top + target.height / 2;
				// Away from the target. A target too tall to dodge (a long list): keep its top, where its heading is, visible.
		const dockTop = overlapBottom === 0 || overlapTop === 0 ? (overlapBottom > 0 ? true : overlapTop > 0 ? false : centre > vh / 2) : target.top > vh / 2;
		return dockTop ? { top: MARGIN, left, width, placement: "dock-top" } : { top: bottomTop, left, width, placement: "dock-bottom" };
	}

	const right = target.left + target.width + GAP;
	if (target.width < vw / 2 && right + width + MARGIN <= vw) {
		return { top: clampTop(target.top + target.height / 2 - h / 2), left: right, width, placement: "right" };
	}
	const left = clampLeft(target.left + target.width / 2 - width / 2);
	const below = target.top + target.height + GAP;
	if (below + h + MARGIN <= vh) return { top: below, left, width, placement: "below" };
	const above = target.top - GAP - h;
	if (above >= MARGIN) return { top: above, left, width, placement: "above" };
	return { top: clampTop((vh - h) / 2), left, width, placement: "center" };
}

// ------------------------------------------------------------------ the "Get started" checklist

export interface ChecklistInput {
	/** `hello` has arrived (until then nothing is known and the list is not shown). */
	agentKnown: boolean;
	modelReady: boolean | undefined;
	mcp: readonly { status: string }[];
	vault: "absent" | "locked" | "unlocked" | undefined;
	hosts: number;
	push: PushState | undefined;
}

export type ChecklistAction = "models" | "mcp" | "vault-setup" | "vault-unlock" | "hosts" | "notifications";

export interface ChecklistItem {
	id: ChecklistId;
	title: string;
	/** Done, or does not apply here (counts as done). */
	done: boolean;
	/** Cannot be done in this browser (push unsupported, blocked, needs the home screen). */
	unavailable?: boolean;
	text: string;
	action?: { label: string; target: ChecklistAction };
}

export interface Checklist {
	items: ChecklistItem[];
	done: number;
	total: number;
	allDone: boolean;
}

export function deriveChecklist(s: ChecklistInput): Checklist {
	const c = CHECKLIST_COPY;
	const item = (id: ChecklistId, done: boolean, target: ChecklistAction, text?: string, actionLabel?: string): ChecklistItem => ({
		id,
		title: c[id].title,
		done,
		text: text ?? (done ? c[id].done : c[id].todo),
		// Done items need no button, except a vault that is set up but locked (Unlock).
		...(!done || actionLabel ? { action: { label: actionLabel ?? c[id].action, target } } : {}),
	});

	const modelDone = s.modelReady === true;
	const mcpDone = s.mcp.some((m) => m.status === "connected");
	const vault = s.vault ?? "absent";
	const vaultItem =
		vault === "unlocked"
			? item("vault", true, "vault-setup")
			: vault === "locked"
				? // Set up counts as done; it locks again after every restart, which is not a setup task.
					item("vault", true, "vault-unlock", CHECKLIST_STATE_TEXT.vaultLocked, CHECKLIST_STATE_TEXT.vaultUnlock)
				: item("vault", false, "vault-setup");

	let pushItem: ChecklistItem;
	if (s.push === "on") pushItem = item("notifications", true, "notifications");
	else if (s.push === "off" || s.push === undefined) pushItem = item("notifications", false, "notifications");
	else {
		const text = s.push === "denied" ? CHECKLIST_STATE_TEXT.pushDenied : s.push === "needs_install" ? CHECKLIST_STATE_TEXT.pushNeedsInstall : CHECKLIST_STATE_TEXT.pushUnavailable;
		pushItem = { id: "notifications", title: c.notifications.title, done: true, unavailable: true, text };
	}

	const items = [item("model", modelDone, "models"), item("mcp", mcpDone, "mcp"), vaultItem, item("hosts", s.hosts > 0, "hosts"), pushItem];
	const done = items.filter((i) => i.done).length;
	return { items, done, total: items.length, allDone: s.agentKnown && done === items.length };
}
