/**
 * JavaScript dialogs (`alert`/`confirm`/`prompt`) of the browser's tabs. The foreground tab's dialog is kept for the agent
 * to answer; one in a background tab would block it forever and is dismissed. The same dialog is reported to every CDP
 * session attached to its page (the passkey guard attaches a second one), so only the tab's own session decides.
 */
import type { CdpConnection } from "./cdp.ts";

export interface OpenDialog {
	type: string;
	message: string;
}

export function watchDialogs(conn: CdpConnection, tabs: ReadonlyMap<string, { sessionId: string }>, current: () => string, set: (dialog: OpenDialog | undefined) => void): void {
	/** Sessions beyond a tab's own: session -> the target it is attached to. */
	const attached = new Map<string, string>();
	/** The session whose dialog is kept: only its own close (or its detach) clears it, whichever tab is in front by then. */
	let owner: string | undefined;
	const clearOf = (sessionId: string | undefined) => {
		if (owner === undefined || sessionId !== owner) return;
		owner = undefined;
		set(undefined);
	};
	conn.on("Target.attachedToTarget", ({ sessionId, targetInfo }) => {
		if (typeof sessionId === "string" && typeof targetInfo?.targetId === "string") attached.set(sessionId, targetInfo.targetId);
	});
	conn.on("Target.detachedFromTarget", ({ sessionId }) => {
		attached.delete(sessionId);
		clearOf(sessionId);
	});
	conn.on("Page.javascriptDialogOpening", ({ type, message }, sessionId) => {
		const tab = tabs.get(attached.get(sessionId ?? "") ?? "");
		if (tab !== undefined && tab.sessionId !== sessionId) return; // a second session of a tab: the tab's own answers
		if (tabs.get(current())?.sessionId !== sessionId) {
			void conn.send("Page.handleJavaScriptDialog", { accept: false }, sessionId).catch(() => undefined);
			return;
		}
		owner = sessionId;
		set({ type: String(type), message: String(message ?? "").slice(0, 500) });
	});
	// A background tab's (auto-dismissed) or another session's close must not wipe the dialog the agent is still to answer.
	conn.on("Page.javascriptDialogClosed", (_params, sessionId) => clearOf(sessionId));
}
