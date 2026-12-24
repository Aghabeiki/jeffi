/** Browser live view: the session list the server broadcasts and the VNC WebSocket contract. */

export interface BrowserSessionInfo {
	conversationId: string;
	/** Current tab (page-controlled: untrusted). */
	url: string;
	title: string;
	startedAt: number;
	lastUsedAt: number;
	tabs: number;
	/** When the idle timer or the lifetime cap stops it. */
	stopsAt: number;
	/**
	 * The browser has a screen the live view can show over VNC (`/ws/browser-vnc`, image version 2). Without it the
	 * live view is unavailable.
	 */
	screen?: boolean;
	/** The live view is paused: a vault-filled form is on screen (VNC connections are closed until this clears). */
	paused?: boolean;
	/** The owner has control over VNC: the agent's acting calls are refused until it is released. */
	ownerControl?: boolean;
	/** A page asked to sign in with a vault passkey and is held: `locked` until the owner unlocks the vault, `approval` until they answer the card. */
	passkey?: "locked" | "approval";
	/** Why passkeys cannot be used in a tab ("passkeys unavailable in this tab: <why> (<host>)"); absent when every tab is guarded. */
	passkeyProblem?: string;
	/** "Fill from vault" is waiting for the owner's answer on its card. */
	fill?: "approval";
	/** How the owner's last "Fill from vault" ended (one line, never a value); gone after a few seconds. */
	fillResult?: FillOutcome;
	/** Why "Fill from vault" is off for this page (the vault is off, or the page is not https); absent when it may be tried. */
	fillUnavailable?: string;
}

/** What "Fill from vault" came to: `asked` is the ack (the card is raised, the end result follows in `fillResult`); `locked` asks the owner to unlock the vault; the text is one calm line for the live view (no values). */
export interface FillOutcome {
	outcome: "asked" | "filled" | "none" | "denied" | "expired" | "locked" | "refused";
	text: string;
}

export interface BrowserStatus {
	image: string;
	sessions: BrowserSessionInfo[];
}

/** The live view's VNC WebSocket: `/ws/browser-vnc?conversation=<id>&mode=view|control` (binary RFB, no subprotocol of its own). */
export const BROWSER_VNC_PATH = "/ws/browser-vnc";
/** Close codes of the VNC WebSocket, besides CLOSE_UNAUTHORIZED (packages/server/src/browser/vnc.ts). */
export const VNC_CLOSE = {
	noBrowser: 4404,
	noScreen: 4415,
	paused: 4423,
	busy: 4429,
	protocol: 1008,
	upstream: 1011,
} as const;
