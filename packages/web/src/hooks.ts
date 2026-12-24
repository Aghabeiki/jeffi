import { createContext, useContext, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { approvalKeyAction } from "./lib/approval-keys.ts";
import { browserBackStack } from "./lib/back-stack.ts";
import { consumeKey, isChoiceInput, isTextField, keyConsumed, onToggle, overlayOpen, tabTarget, visibleFocusables } from "./lib/focus.ts";
import { onPushChange, type PushState, pushState } from "./lib/push.ts";
import type { Controller } from "./state/controller.ts";
import type { AppState } from "./state/store.ts";

export const ControllerContext = createContext<Controller | null>(null);

export function useController(): Controller {
	const c = useContext(ControllerContext);
	if (!c) throw new Error("no controller");
	return c;
}

/** Subscribe to a slice of state. The selector must return stable references for unchanged data. */
export function useAppState<T>(select: (s: AppState) => T): T {
	const c = useController();
	const snapshot = () => select(c.store.get());
	// The same snapshot on the server (static rendering in tests).
	return useSyncExternalStore(c.store.subscribe, snapshot, snapshot);
}

/** Current time, refreshed every `ms` while `active`. */
export function useNow(ms = 1000, active = true): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		const t = setInterval(() => setNow(Date.now()), ms);
		return () => clearInterval(t);
	}, [ms, active]);
	return now;
}

/** Server time (local clock corrected by the offset from hello/heartbeat), refreshed like `useNow`. */
export function useServerNow(ms = 1000, active = true): number {
	const now = useNow(ms, active);
	const offset = useAppState((s) => s.clockOffset);
	return now + offset;
}

export function useMediaQuery(query: string): boolean {
	const [match, setMatch] = useState(() => typeof matchMedia !== "undefined" && matchMedia(query).matches);
	useEffect(() => {
		const mq = matchMedia(query);
		const on = () => setMatch(mq.matches);
		on();
		mq.addEventListener("change", on);
		return () => mq.removeEventListener("change", on);
	}, [query]);
	return match;
}

export function useReducedMotion(): boolean {
	return useMediaQuery("(prefers-reduced-motion: reduce)");
}

/**
 * Register an active UI layer with the browser history back-stack so mobile swipe-back / hardware Back steps back one
 * level (highest `priority` first) instead of exiting the app.
 */
export function useBackLayer(active: boolean, onBack: () => void, priority = 50): void {
	const fnRef = useRef(onBack);
	fnRef.current = onBack;
	useEffect(() => {
		if (!active) return;
		const stack = browserBackStack();
		if (!stack) return;
		const reg = stack.register(priority, () => fnRef.current());
		return () => reg.dispose();
	}, [active, priority]);
}

export interface ModalKeysOptions {
	/** For a dialog that owns its focus and lets an editor inside see Escape first: bubble phase, a consumed Escape is left alone, no focus on open. */
	late?: boolean;
}

/**
 * What every modal does with the keyboard: focus moves into `ref` and goes back to the opener on close, Tab stays inside
 * it, and Escape (capture phase, so a card behind it never sees it) closes it.
 */
export function useModalKeys(ref: React.RefObject<HTMLElement | null>, onClose: () => void, { late = false }: ModalKeysOptions = {}): void {
	const close = useEffectEvent(onClose);
	useEffect(() => {
		const prev = document.activeElement as HTMLElement | null;
		if (!late) ref.current?.focus({ preventScroll: true });
		const onKey = (e: KeyboardEvent) => {
			const box = ref.current;
			if (e.key === "Escape" && !(late && keyConsumed(e))) {
				consumeKey(e);
				close();
			} else if (e.key === "Tab" && box) {
				const to = tabTarget(visibleFocusables(box), document.activeElement, box, e.shiftKey);
				if (to === undefined) return;
				e.preventDefault();
				to?.focus();
			}
		};
		window.addEventListener("keydown", onKey, !late);
		return () => {
			window.removeEventListener("keydown", onKey, !late);
			prev?.focus?.({ preventScroll: true });
		};
	}, [ref, late]);
}

export interface ApprovalKeysOptions {
	/** The card is the active one, not busy sending, not expired. */
	live: boolean;
	noting: boolean;
	/** The number each choice answers to. */
	nums: readonly number[];
	selected: number;
	onPick: (index: number) => void;
	onMove: (delta: 1 | -1) => void;
	onDeny: () => void;
	onEndNote: () => void;
}

/** The approval cards' keys (`lib/approval-keys.ts` decides, this reads the page): one listener, the latest handlers, nothing once `live` is false. */
export function useApprovalKeys(boxRef: React.RefObject<HTMLElement | null>, o: ApprovalKeysOptions): void {
	const onKey = useEffectEvent((e: KeyboardEvent) => {
		// A card behind the applet pages (or under the tour) is inert: no key answers it.
		if (boxRef.current?.closest("[inert]")) return;
		const target = e.target as Element | null;
		const box = boxRef.current;
		const action = approvalKeyAction(e.key, {
			live: o.live,
			taken: keyConsumed(e) || overlayOpen() || e.ctrlKey || e.metaKey || e.altKey || onToggle(target), // the "show command" toggle keeps its own keys
			inside: !!target && !!box?.contains(target),
			nothingFocused: !target || target === document.body,
			emptyComposer: isTextField(target) && target.hasAttribute("data-composer") && target.value === "",
			textField: isTextField(target),
			radio: isChoiceInput(target) && target.type === "radio",
			box: target === box,
			option: target?.closest('[role="option"]') != null,
			noting: o.noting,
			nums: o.nums,
			selected: o.selected,
		});
		if (action === undefined) return;
		e.preventDefault();
		e.stopPropagation();
		if (action.kind === "pick") o.onPick(action.index);
		else if (action.kind === "move") {
			o.onMove(action.delta);
			// With a choice button focused, focus follows the highlight, so the browser's own click never picks another one.
			if (target?.closest('[role="option"]')) {
				const options = box?.querySelectorAll<HTMLElement>('[role="option"]');
				options?.[Math.max(0, Math.min(options.length - 1, o.selected + action.delta))]?.focus({ preventScroll: true });
			}
		}
		else if (action.kind === "deny") o.onDeny();
		else {
			o.onEndNote();
			box?.focus({ preventScroll: true });
		}
	});
	useEffect(() => {
		document.addEventListener("keydown", onKey, true);
		return () => document.removeEventListener("keydown", onKey, true);
	}, []);
}

/** Web Push state of this device, kept current when it is switched on or off anywhere in the app. */
export function usePushState(): PushState | undefined {
	const [state, setState] = useState<PushState | undefined>();
	useEffect(() => {
		let live = true;
		const read = () =>
			void pushState()
				.then((s) => live && setState(s))
				.catch(() => live && setState("unsupported"));
		read();
		const off = onPushChange(read);
		return () => {
			live = false;
			off();
		};
	}, []);
	return state;
}
