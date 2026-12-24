/**
 * Everything between the app and Home Assistant's app panel, which shows it in a frame: the messages, this device's
 * full-screen switch, the safe-area insets Home Assistant leaves to us and the chat its address names
 * (`/app/<slug>/chat/<id>`, where a notification points). Not framed, or framed by something that never answers: the app as
 * it always is.
 */

/** Per device, like the theme. Full screen is on unless it was switched off here. */
export const HA_FULL_SCREEN_STORAGE_KEY = "jeffi.haFullScreen";

const EDGES = ["top", "right", "bottom", "left"] as const;
/** A length we are willing to put into a style property. */
const CSS_LENGTH = /^(0|\d{1,4}(\.\d+)?(px|em|rem))$/;
const CHAT_PATH = /^\/chat\/([A-Za-z0-9_-]{1,64})$/;

interface HaFrameOptions {
	win?: Pick<Window, "addEventListener" | "removeEventListener"> & { readonly parent: unknown };
	root?: { style: Pick<CSSStyleDeclaration, "setProperty" | "removeProperty"> };
	storage?: Pick<Storage, "getItem" | "setItem">;
}

function fields(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export function createHaFrame(options: HaFrameOptions = {}) {
	const listeners = new Set<() => void>();
	let onChat: ((conversationId: string) => void) | undefined;
	let answered = false;
	let full: boolean | undefined;
	let narrow = false;
	let insets: Record<string, unknown> = {};
	/** The chat path already acted on, so that a repeated message (a resize) does not open it again. */
	let opened: string | undefined;

	const win = () => options.win ?? window;
	const post = (message: { type: string; [key: string]: unknown }) => (win().parent as Window).postMessage(message, "*");
	const framed = () => (options.win !== undefined || typeof window !== "undefined") && win().parent !== win();
	const unsubscribeProperties = () => post({ type: "home-assistant/unsubscribe-properties" });
	const notify = () => {
		for (const fn of listeners) fn();
	};

	const fullScreen = (): boolean => {
		if (full !== undefined) return full;
		try {
			full = (options.storage ?? localStorage).getItem(HA_FULL_SCREEN_STORAGE_KEY) !== "off";
		} catch {
			full = true; // storage blocked: the default
		}
		return full;
	};

	const applyInsets = () => {
		const style = (options.root ?? document.documentElement).style;
		for (const edge of EDGES) {
			const reported = insets[edge];
			// Narrow without full screen, Home Assistant's own header already covers the top.
			const value = edge === "top" && answered && narrow && !fullScreen() ? "0px" : reported;
			if (typeof value === "string" && CSS_LENGTH.test(value)) style.setProperty(`--safe-${edge}`, value);
			else style.removeProperty(`--safe-${edge}`);
		}
	};

	const subscribeProperties = () => post({ type: "home-assistant/subscribe-properties", kioskMode: fullScreen(), handleSafeArea: true });

	const openRoute = (route: unknown) => {
		const { prefix, path } = fields(route);
		const id = typeof path === "string" ? CHAT_PATH.exec(path)?.[1] : undefined;
		if (id === undefined) {
			opened = undefined;
			return;
		}
		if (id === opened) return;
		opened = id;
		onChat?.(id);
		// Home Assistant does nothing on a second visit of the same address: put it back, so that the next tap arrives.
		if (typeof prefix === "string" && /^\/(?!\/)/.test(prefix)) post({ type: "home-assistant/navigate", path: prefix, options: { replace: true } });
	};

	const onMessage = (event: MessageEvent) => {
		if (event.source !== win().parent) return;
		const data = fields(event.data);
		if (data.type !== "home-assistant/properties") return;
		answered = true;
		narrow = data.narrow === true;
		insets = fields(data.safeAreaInsets);
		applyInsets();
		notify();
		openRoute(data.route);
	};

	return {
		/** Ask for the frame's properties (and full screen) while the chat screen shows; the returned function gives it all back. */
		attach(openChat: (conversationId: string) => void): () => void {
			if (!framed()) return () => undefined;
			const w = win();
			onChat = openChat;
			w.addEventListener("message", onMessage);
			subscribeProperties();
			return () => {
				unsubscribeProperties();
				w.removeEventListener("message", onMessage);
				onChat = undefined;
				opened = undefined;
				answered = false;
				insets = {};
				applyInsets();
				notify();
			};
		},
		/** A screen without a way back (login, first setup, can't reach): end a full screen an earlier load may have left on. */
		release(): void {
			if (framed()) unsubscribeProperties();
		},
		/** Home Assistant answered: we are in its app panel. */
		inside: (): boolean => answered,
		fullScreen,
		setFullScreen(on: boolean): void {
			full = on;
			try {
				(options.storage ?? localStorage).setItem(HA_FULL_SCREEN_STORAGE_KEY, on ? "on" : "off");
			} catch {
				// storage blocked: the choice lasts for this page load
			}
			if (onChat !== undefined) {
				// A subscription can only turn full screen on: leaving it takes unsubscribing first.
				unsubscribeProperties();
				subscribeProperties();
				applyInsets();
			}
			notify();
		},
		/** Home Assistant's own menu, over the app. */
		toggleMenu: (): void => post({ type: "home-assistant/toggle-menu" }),
		subscribe(fn: () => void): () => void {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
	};
}

export const haFrame = createHaFrame();
