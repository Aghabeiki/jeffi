/** "Fill from vault" in the live view: what its button says and shows (components/browser/LiveNotes.tsx draws it). */
import type { BrowserSessionInfo, FillOutcome } from "@jeffi/shared/protocol";

const HINT = "Fill a saved login for this site from your vault. You approve each fill, and the agent never sees it.";

export interface FillButton {
	label: string;
	/** Not pressable now (waiting, or off). Drawn with `aria-disabled`, never `disabled`: it still takes a tap, which explains itself. */
	disabled: boolean;
	/** A card waits for the owner's answer: drawn at full contrast (the text must stay readable). */
	busy: boolean;
	/** The tooltip: the reason when the button is off, else what it does. */
	title: string;
}

/** Off (with the reason) while the vault is off or no fill is possible (an http page asks with a not-encrypted card); "Waiting for approval…" while a fill's card is up. */
export function fillButton(session: Pick<BrowserSessionInfo, "fill" | "fillUnavailable">, sending: boolean): FillButton {
	const waiting = sending || session.fill === "approval";
	return { label: waiting ? "Waiting for approval…" : "Fill from vault", disabled: waiting || session.fillUnavailable !== undefined, busy: waiting && session.fillUnavailable === undefined, title: session.fillUnavailable ?? HINT };
}

/** A card waits for the owner's answer: the fill's, or a page's passkey request. */
export function awaitsOwner(session: Pick<BrowserSessionInfo, "fill" | "passkey">): boolean {
	return session.fill === "approval" || session.passkey === "approval";
}

/**
 * What the live view does about folding itself back in after "Show the card": `resume` is the conversation whose view was
 * folded away. Only that conversation's own session, once nothing waits for the owner, brings it back; a stopped browser or
 * another chat drops it.
 */
export function resumeStep(resume: string | null, session: Pick<BrowserSessionInfo, "conversationId" | "fill" | "passkey"> | undefined): "idle" | "drop" | "wait" | "watch" {
	if (resume === null) return "idle";
	if (session === undefined || session.conversationId !== resume) return "drop";
	return awaitsOwner(session) ? "wait" : "watch";
}

/** The line under the toolbar while the card waits: in the chat, which is out of sight in full screen. */
export const WAITING_LINE = "Waiting for approval in the chat…";

/** What a tap on the button does: ask, say why it is off (a tooltip is no use on touch or keyboard), or jump to the waiting card. */
export type FillTap = { kind: "ask" } | { kind: "explain"; text: string } | { kind: "review" };
export function fillTap(session: Pick<BrowserSessionInfo, "fill" | "fillUnavailable">, sending: boolean): FillTap {
	if (session.fillUnavailable !== undefined) return { kind: "explain", text: session.fillUnavailable };
	return sending || session.fill === "approval" ? { kind: "review" } : { kind: "ask" };
}

/** The result line's colour: green once filled, amber when something is in the way (vault off or locked, no form, a failure), plain otherwise. */
export function fillTone(outcome: FillOutcome["outcome"]): "ok" | "warn" | "" {
	if (outcome === "filled") return "ok";
	return outcome === "refused" || outcome === "locked" ? "warn" : "";
}

/** The result line: a local problem (could not send, or the request ended at once) wins, else how the last fill ended (`fillResult` of the browser state). */
export function fillLine(session: Pick<BrowserSessionInfo, "fillResult">, problem: string | null): { text: string | undefined; tone: "ok" | "warn" | "" } {
	if (problem !== null) return { text: problem, tone: "warn" };
	const result = session.fillResult;
	return { text: result?.text, tone: result === undefined ? "" : fillTone(result.outcome) };
}

/** "No" on a card asks what the agent should do instead, except on the owner's own login fill: there is no agent request to answer, so "No" is the whole answer. */
export const denyTakesNote = (vaultAction: string | undefined): boolean => vaultAction !== "login";
