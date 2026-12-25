/**
 * The browser live view's VNC socket without the DOM or noVNC (live-view.test.ts covers it): the socket URL, close codes,
 * reconnect backoff and the stale-frame refresh.
 */
import { BROWSER_VNC_PATH, CLOSE_UNAUTHORIZED, VNC_CLOSE } from "@jeffi/shared/protocol";
import { appWsUrl } from "./base-url.ts";

export type VncMode = "view" | "control";

/** `ws(s)://<host><base>/ws/browser-vnc?conversation=<id>&mode=<mode>` on the page's own origin and base path. */
export function vncUrl(location: { protocol: string; host: string; pathname?: string }, conversationId: string, mode: VncMode): string {
	return `${appWsUrl(BROWSER_VNC_PATH, location)}?conversation=${encodeURIComponent(conversationId)}&mode=${mode}`;
}

/** What to do after the VNC socket closed. */
export type CloseAction =
	/** Reconnect with backoff (a dropped connection). */
	| "retry"
	/** Wait until the browser status no longer says paused, then reconnect. */
	| "paused"
	/** Refused as not signed in, which may pass: ask, then go on. */
	| "login"
	/** Nothing to show (no browser, or no VNC screen) or the owner must decide (busy, refused). */
	| "stop";

export function closeAction(code: number | undefined): { action: CloseAction; message: string } {
	switch (code) {
		case VNC_CLOSE.paused:
			return { action: "paused", message: "Paused: a vault-filled form is on screen. The view comes back once it is submitted or left." };
		case VNC_CLOSE.noScreen:
			return { action: "stop", message: "This browser has no VNC screen." };
		case VNC_CLOSE.noBrowser:
			return { action: "stop", message: "The browser is not running." };
		case VNC_CLOSE.busy:
			return { action: "stop", message: "Too many live views of this browser are open (close one elsewhere)." };
		case VNC_CLOSE.protocol:
			return { action: "stop", message: "The live view was refused (unsupported input)." };
		case CLOSE_UNAUTHORIZED:
			return { action: "login", message: "Checking your sign-in…" };
		case 1000:
		case 1001:
			return { action: "stop", message: "Disconnected." };
		default:
			return { action: "retry", message: "Connection lost; reconnecting…" };
	}
}

/** Reconnect delay: 0.5 s, 1 s, 2 s, ... up to 15 s (tickets are rate-limited per session, shared with /ws). */
export function backoffMs(attempt: number): number {
	return Math.min(15_000, 500 * 2 ** Math.max(0, Math.min(attempt, 10)));
}

/**
 * After a refusal as not signed in (Home Assistant renews the Ingress session): `goOn` once the app's check says the
 * person still is. When not, the app shows its own screen.
 */
export function goOnIfSignedIn(recheck: () => Promise<boolean>, goOn: () => void): void {
	void recheck().then((signedIn) => signedIn && goOn());
}

/** The page was hidden for long enough that phones froze the socket: reconnect on return (time passed in). */
export interface RefreshTracker {
	/** The page was hidden at `now`. */
	hidden(now: number): void;
	/** The page is visible again at `now`; true = reconnect now (it was hidden long enough). */
	visible(now: number): boolean;
}
export function createRefreshTracker(minHiddenMs = 30_000): RefreshTracker {
	let hiddenAt: number | null = null;
	return {
		hidden(now) {
			if (hiddenAt === null) hiddenAt = now;
		},
		visible(now) {
			const since = hiddenAt;
			hiddenAt = null;
			return since !== null && now - since > minHiddenMs;
		},
	};
}
