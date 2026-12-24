/** Small status pieces of the live view: the bar's badges and the note on the screen itself. */
import type { BrowserSessionInfo } from "@jeffi/shared/protocol";
import { useEffect, useState } from "react";
import { useController } from "../../hooks.ts";
import { useControlAfterFill } from "./live-hooks.ts";
import { fillButton, fillLine, fillTap, WAITING_LINE } from "../../lib/fill-vault.ts";

/** The state badges of the live view's bar. */
function LiveBadges({ session }: { session: BrowserSessionInfo }) {
	return (
		<>
			{session.ownerControl ? (
				<span className="live-badge amber" title="The agent's clicks, typing and navigation wait until you release control">
					agent paused
				</span>
			) : null}
			{session.paused ? (
				<span className="live-badge" title="A vault-filled form is on screen">
					view paused
				</span>
			) : null}
			{session.passkey ? (
				<span className="live-badge amber" title="A page asked to sign in with a vault passkey">
					passkey request
				</span>
			) : null}
			{session.passkeyProblem ? (
				<span className="live-badge amber" title={session.passkeyProblem} data-testid="live-passkey-problem">
					passkeys unavailable here
				</span>
			) : null}
		</>
	);
}

/** The live view's bar: the page's URL on a line of its own on a phone, then the tab count, badges and the two actions. */
export function LiveBar({ session, watching, onToggleWatch, onStop }: { session: BrowserSessionInfo; watching: boolean; onToggleWatch: () => void; onStop: () => void }) {
	return (
		<div className="browser-live-bar">
			<div className="browser-live-main">
				<span className="browser-action">browser</span>
				<span className="browser-live-url web-url" title={`${session.title} (untrusted page)`}>
					{session.url}
				</span>
			</div>
			<div className="browser-live-meta">
				<span className="dim small">
					{session.tabs} tab{session.tabs === 1 ? "" : "s"}
				</span>
				<LiveBadges session={session} />
				<button type="button" className="link-like live-watch" onClick={onToggleWatch} aria-pressed={watching} data-testid="browser-watch">
					{watching ? "hide" : "watch live"}
				</button>
				<button type="button" className="link-like red" onClick={onStop}>
					stop
				</button>
			</div>
		</div>
	);
}

/**
 * A page's passkey request is held: one calm line on the live view (on the screen itself, or under the bar while the
 * screen is hidden; in full screen too, where the chat's approval card is out of sight). With the vault locked the way
 * forward is the vault dialog; waiting for the answer, the way back is the chat.
 */
export function PasskeyNote({ state, fullscreen, onLeave, onShowCard, onUnlock }: { state: BrowserSessionInfo["passkey"]; fullscreen: boolean; onLeave: () => Promise<void>; onShowCard?: () => Promise<void>; onUnlock: () => void }) {
	if (state === undefined) return null;
	// The vault dialog sits behind a full-screen stage: leave full screen first, so the dialog is what the owner sees.
	const unlock = async () => {
		if (fullscreen) await onLeave();
		onUnlock();
	};
	return (
		<div className="live-passkey" role="status" data-testid="live-passkey" data-state={state}>
			<span className="live-passkey-dot" aria-hidden="true" />
			<span className="live-passkey-text">
				{state === "locked" ? "This site asked to sign in with a passkey. Unlock the vault to continue." : "This site asked to sign in with a passkey. Waiting for your approval in the chat."}
			</span>
			{state === "locked" ? (
				<button type="button" className="live-btn on" onClick={() => void unlock()} data-testid="live-passkey-unlock">
					Unlock vault
				</button>
			) : onShowCard ? (
				<button type="button" className="live-btn" onClick={() => void onShowCard()} data-testid="live-passkey-review">
					{fullscreen ? "Back to the chat" : "Show the card"}
				</button>
			) : null}
		</div>
	);
}

/** The key icon of "Fill from vault" (a stroked key with a round head, like the rest of the product's icons). */
function KeyIcon() {
	return (
		<svg className="live-fill-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			<circle cx="8" cy="15" r="4" />
			<path d="M10.85 12.15 19 4" />
			<path d="m18 5 3 3" />
			<path d="m15 8 2 2" />
		</svg>
	);
}

const PROBLEM_MS = 10_000;

/**
 * "Fill from vault": the owner asks for a saved login of the whole vault to be typed into the page they are watching.
 * The card (which account, yes or no) is in the chat, as for a passkey; this button shows that it waits, and then one
 * calm result line (never a value) that comes from the browser state (`fillResult`), not from the request's ack: the
 * ack is immediate, because the owner's answer travels on the same socket. Off, with the reason as its tooltip, while
 * the vault is off or no page is open (an http page asks with a not-encrypted card).
 */
export function FillFromVault({ session, fullscreen, onLeave, onShowCard, onFilled }: { session: BrowserSessionInfo; fullscreen: boolean; onLeave: () => Promise<void>; onShowCard: () => Promise<void>; onFilled?: () => void }) {
	const ctl = useController();
	useControlAfterFill(session.fillResult?.outcome === "filled", onFilled);
	const [sending, setSending] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);
	useEffect(() => {
		if (problem === null) return;
		const timer = setTimeout(() => setProblem(null), PROBLEM_MS);
		return () => clearTimeout(timer);
	}, [problem]);
	const button = fillButton(session, sending);
	const waiting = session.fill === "approval";
	const fill = async () => {
		const tap = fillTap(session, sending);
		if (tap.kind === "explain") return setProblem(tap.text);
		if (tap.kind === "review") return void onShowCard();
		setSending(true);
		setProblem(null);
		const r = await ctl.browserFill(session.conversationId);
		setSending(false);
		if (!r.ok) return setProblem(r.error === "offline" ? "Not connected. Try again when the connection is back." : "Could not ask for the fill. Try again.");
		const outcome = r.data;
		if (outcome.outcome === "asked") return;
		// The vault dialog sits behind a full-screen stage: leave full screen first, so the dialog is what the owner sees.
		if (outcome.outcome === "locked") {
			if (fullscreen) await onLeave();
			ctl.vaultDialog(true);
		}
		setProblem(outcome.text);
	};
	const { text, tone } = fillLine(session, problem);
	return (
		<>
			<button type="button" className="live-btn live-fill" onClick={() => void fill()} aria-disabled={button.disabled} aria-busy={button.busy} title={button.title} data-testid="live-fill-vault">
				<KeyIcon />
				{button.label}
			</button>
			{waiting ? (
				<span className="live-fill-result small warn" role="status" data-testid="live-fill-waiting">
					{WAITING_LINE}{" "}
					<button type="button" className="link-like live-fill-review" onClick={() => void onShowCard()} data-testid="live-fill-review">
						{fullscreen ? "Back to the chat" : "Show the card"}
					</button>
				</span>
			) : null}
			{text && !waiting ? (
				<span className={`live-fill-result small ${tone}`} role="status" data-testid="live-fill-result">
					{text}
				</span>
			) : null}
		</>
	);
}
