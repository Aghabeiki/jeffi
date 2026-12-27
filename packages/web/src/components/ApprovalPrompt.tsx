import type { ApprovalDecision, ApprovalRequest } from "@jeffi/shared/protocol";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useApprovalKeys, useController, useServerNow } from "../hooks.ts";
import { formatCountdown, grantOfferText } from "../lib/format.ts";
import { denyTakesNote } from "../lib/fill-vault.ts";
import { isTextField, overlayOpen, TOGGLE_ATTR } from "../lib/focus.ts";
import { toolLabel } from "../lib/tools.ts";
import { ApprovalChanges } from "./ApprovalChanges.tsx";
import { FingerprintList, HostBadge, Kbd, TierBadge } from "./bits.tsx";
import { BrowserApprovalLine } from "./browser/BrowserViews.tsx";
import { ShellCommand } from "./ShellCommand.tsx";

interface Choice {
	/** Its key and shown number, fixed whether or not option 2 is offered: 1 = once, 2 = standing, 3 = deny. */
	num: 1 | 2 | 3;
	decision: ApprovalDecision;
	label: React.ReactNode;
}

/** Format inline `code` spans inside plain verdict strings without altering textContent. */
function renderInlineCode(text: string): React.ReactNode {
	if (!text.includes("`")) return text;
	return text.split(/(`[^`]+`)/g).map((part, i) =>
		part.startsWith("`") && part.endsWith("`") && part.length > 2 ? <code key={i}>{part.slice(1, -1)}</code> : part,
	);
}

/** A Home Assistant call that is asked about every time: its class word and the sentence that replaces the policy's. */
const ALWAYS = {
	security: { word: "Always asks", sentence: "Locks, alarms and doors are asked about every time." },
	delete: { word: "Deletes", sentence: "Deletions are asked about every time." },
	message: { word: "Always asks", sentence: "Messages to phones are asked about every time." },
} as const;

/**
 * The permission prompt, inline at the parked tool call. Keys 1/2/3, ↑/↓,
 * enter and esc work when focus is inside the prompt, or when nothing is being
 * typed (focus on the page or an empty composer) and this is the active prompt.
 */
export function ApprovalPrompt({ approval, active }: { approval: ApprovalRequest; active: boolean }) {
	const ctl = useController();
	const now = useServerNow(1000);
	const boxRef = useRef<HTMLDivElement>(null);
	const noteRef = useRef<HTMLInputElement>(null);
	const [sel, setSel] = useState(0);
	const [noting, setNoting] = useState(false);
	const [note, setNote] = useState("");
	const [busy, setBusy] = useState<ApprovalDecision | null>(null);
	const [error, setError] = useState<string | null>(null);
	const titleId = useId();
	const lineId = useId();

	const left = approval.expiresAt - now;
	const expired = left <= 0;
	const urgent = left < 60_000;
	// A Home Assistant call: what it does in words, and the whole call (the summary is shortened).
	const home = approval.home;
	const command = home ? `${approval.tool} ${JSON.stringify(approval.arguments)}` : approval.summary;
	const always = home?.always ? ALWAYS[home.always] : undefined;
	const tool = toolLabel(approval.tool);
	// The changes are the whole runbook: the call itself would only repeat them.
	const runbook = approval.tool === "runbook_save" && approval.changes !== undefined;

	// "Don't ask again" is offered only where the server allows a standing approval (never destructive calls or per-use
	// vault secrets); it is bounded in time, or to this run (privileged identity).
	const grant = approval.vault?.perUse === true ? undefined : approval.grant;
	// First contact with a direct target (user@address[:port]): one card with the host key, the credentials the server
	// will try, and the command. Approving trusts exactly the keys shown, and the machine becomes a host of the owner's list (source `owner-chat`, tier unclassified).
	const first = approval.firstContact;
	// A page asked to sign in with a vault passkey (not a tool call): the owner may pick which item's passkey is used.
	const passkey = approval.vault?.action === "passkey";
	// The owner asked, from the live view, for a saved login to be filled into the page: same card, same pick.
	const login = approval.vault?.action === "login";
	const picks = first?.choices ?? approval.vault?.choices;
	const [credential, setCredential] = useState<string | undefined>(picks?.[0]?.id);
	const choices: Choice[] = first ? [
		{ num: 1, decision: "allow_once", label: first.keyKnown ? <>Yes, log in and run it</> : <>Yes, trust this key, log in and run it</> },
		{ num: 3, decision: "deny", label: <>No, and tell the agent what to do differently</> },
	] : passkey || login ? [
		{ num: 1, decision: "allow_once", label: passkey ? <>Yes, sign in with this passkey, this once</> : <>Yes, fill this login, this once</> },
		{ num: 3, decision: "deny", label: passkey ? <>No, don't sign in</> : <>No, don't fill</> },
	] : [
		{ num: 1, decision: "allow_once", label: "Yes" },
		...(grant === undefined ? [] : [{
			num: 2 as const,
			decision: "allow_conversation" as const,
			label: (
				<>
					Yes, and don't ask again for <b>{tool}</b> {approval.host ? <>on <b>{approval.host}</b> </> : approval.browser ? <>on <b>{approval.browser.origin}</b> </> : null}({approval.verdict.class}){" "}
					{grantOfferText(grant)}
				</>
			),
		}]),
		{ num: 3, decision: "deny", label: <>No, and tell the agent what to do differently</> },
	];

	const decide = useCallback(
		async (decision: ApprovalDecision, withNote?: string) => {
			if (busy || expired) return;
			setBusy(decision);
			setError(null);
			const r = await ctl.approve(approval.id, decision, withNote?.trim() || undefined, decision === "deny" ? undefined : credential);
			if (!r.ok) {
				setBusy(null);
				setError(r.error === "offline" ? "Not connected — try again when the connection is back." : `Could not send: ${r.error}`);
			}
		},
		[busy, expired, ctl, approval.id, credential],
	);

	const pick = (index: number) => {
		const c = choices[index];
		if (!c) return;
		setSel(index);
		// The owner asked for a login fill themselves: "No" is the whole answer, there is no agent to tell what to do instead.
		if (c.decision === "deny" && denyTakesNote(approval.vault?.action)) {
			setNoting(true);
			requestAnimationFrame(() => {
				noteRef.current?.focus();
				noteRef.current?.closest(".approval-note")?.scrollIntoView({ block: "center" });
			});
		} else void decide(c.decision);
	};

	// Take focus when the prompt appears, unless the owner is typing something. The list may mount the row before it
	// is visible (measuring), where focus() silently does nothing, so retry for a few frames until it sticks.
	useEffect(() => {
		if (!active) return;
		let frame = 0;
		let tries = 0;
		const attempt = () => {
			// Never behind an overlay (it would steal focus from a dialog's field); focus returns to the overlay's opener and
			// the owner moves to the card with a click or Tab.
			if (overlayOpen()) return;
			const box = boxRef.current;
			const el = document.activeElement;
			if (!box || box.contains(el)) return;
			if (isTextField(el) && el.value.trim() !== "") return;
			if (el && el !== document.body && !isTextField(el) && tries > 0) return; // the owner moved focus elsewhere
			box.focus({ preventScroll: true });
			if (document.activeElement === box) {
				box.scrollIntoView({ block: "nearest", behavior: "smooth" });
				return;
			}
			if (++tries < 30) frame = requestAnimationFrame(attempt);
		};
		attempt();
		return () => cancelAnimationFrame(frame);
	}, [active, approval.id]);

	// Live only while this is the active card, not sending and not expired: an expired card gives its keys back to the page.
	useApprovalKeys(boxRef, {
		live: active && busy === null && !expired,
		noting,
		nums: choices.map((c) => c.num),
		selected: sel,
		onPick: pick,
		onMove: (delta) => setSel((s) => Math.max(0, Math.min(choices.length - 1, s + delta))),
		onDeny: () => void decide("deny"),
		onEndNote: () => setNoting(false),
	});

	return (
		<div
			ref={boxRef}
			data-vault-action={approval.vault?.action}
			data-conversation-id={approval.conversationId}
			className={`approval ${home ? "approval-home" : ""} ${active ? "approval-active" : ""} ${expired ? "approval-expired" : ""}`}
			tabIndex={-1}
			role="group"
			aria-labelledby={home?.line ? `${lineId} ${titleId}` : titleId}
		>
			{home?.line && <div id={lineId} className="approval-line" data-testid="approval-line">{home.line}</div>}
			<div className="approval-head">
				<span id={titleId} className="approval-title">
					{first ? "First contact" : passkey ? "Passkey sign-in" : login ? "Fill from vault" : runbook ? tool : <>{tool} {approval.tool === "bash" ? "command" : "call"}</>}
				</span>
				{approval.host && <HostBadge name={approval.host} tier={approval.tier} />}
				{approval.subagent && (
					<span className="approval-subagent" title="Asked by a subagent working for you">
						from the <b>{approval.subagent.role}</b> subagent
					</span>
				)}
				<span className={`approval-timer ${urgent ? "urgent" : ""}`} aria-live={urgent ? "polite" : "off"}>
					{expired ? "expired" : `expires in ${formatCountdown(left)}`}
				</span>
			</div>
			{first ? (
				<div className="approval-first" data-testid="approval-first-contact">
					<div className="first-line">
						<code className="first-target" data-testid="first-contact-target">{first.target}</code> <TierBadge tier={first.tier} />
					</div>
					{first.agentCredential && (
						<div className="small" data-testid="first-contact-agent-credential">
							credential: <code>{first.agentCredential}</code> <span className="dim">(named by the agent)</span>
						</div>
					)}
					{first.keyKnown ? (
						<div className="dim small" data-testid="first-contact-key-known">Its host key is already trusted; Jeffi has no login for {first.user} there yet.</div>
					) : (
						<>
							<div className="dim small">Host key{first.keys.length > 1 ? "s" : ""} it presented:</div>
							<FingerprintList keys={first.keys} testId="first-contact-fingerprint" />
							{first.sameKeyAs && first.sameKeyAs.length > 0 && (
								<div className="amber small" data-testid="first-contact-same-key">
									Same server key as {first.sameKeyAs.map((s, i) => <span key={s}>{i > 0 ? ", " : ""}<code>{s}</code></span>)} (trusted already): the address probably changed.
								</div>
							)}
							<div className="dim small">
								Compare with <code>ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub</code> on the machine's console. Approving trusts exactly these keys.
							</div>
						</>
					)}
					<div className="first-creds small" data-testid="first-contact-credentials">
						<span className="dim">Logs in as <b>{first.user}</b> with, in order: </span>
						{first.credentials.map((c, i) => <span key={c.id}>{i > 0 ? ", then " : ""}{c.label}</span>)}
						{first.choices && first.choices.length > 0 && <span>{first.credentials.length > 0 ? ", then " : ""}the vault item you pick:</span>}
					</div>
					{first.choices && first.choices.length > 0 && (
						<div className="first-choices" role="radiogroup" aria-label="Vault item to log in with" data-testid="first-contact-choices">
							{first.choices.map((c) => (
								<label key={c.id} className="owner-check small">
									<input type="radio" name={`cred-${approval.id}`} value={c.id} checked={credential === c.id} onChange={() => setCredential(c.id)} />
									<span>{c.label}</span>
								</label>
							))}
						</div>
					)}
					{first.vaultNote && <div className="dim small" data-testid="first-contact-vault-note">{first.vaultNote}</div>}
					<ShellCommand command={command} formatted={approval.formatted} />
				</div>
			) : passkey || login ? (
				<div className="approval-summary" data-testid="approval-summary">{command}</div>
			) : runbook ? (
				<>
					<div className="approval-summary" data-testid="approval-summary">{command}</div>
					<ApprovalChanges changes={approval.changes!} cut={false} />
				</>
			) : home && approval.changes ? (
				<>
					<ApprovalChanges changes={approval.changes} cut={approval.changesCut === true} />
					<details className="approval-call">
						<summary {...{ [TOGGLE_ATTR]: "" }}>Whole call</summary>
						<ShellCommand command={command} />
					</details>
				</>
			) : (
				<>
					{approval.changes && <ApprovalChanges changes={approval.changes} cut={approval.changesCut === true} />}
					<ShellCommand command={command} formatted={approval.formatted} />
				</>
			)}
			{approval.identity && (
				<div className={`approval-identity identity-${approval.identity.kind}`} data-testid="approval-identity">
					{approval.identity.kind === "privileged" ? (
						<>
							<span className="identity-tag">privileged</span> runs as <b>{approval.identity.user ?? "the host's user"}</b> with the vault SSH key
							{approval.identity.item ? <> <code>{approval.identity.item}</code></> : null}, not the observer identity
						</>
					) : (
						<>
							<span className="identity-tag">observer</span> runs as <b>{approval.identity.user ?? "the host's user"}</b> with the everyday on-disk key
						</>
					)}
				</div>
			)}
			{approval.browser && <BrowserApprovalLine browser={approval.browser} standing={grant !== undefined} />}
			{approval.vault && (
				<div className="approval-vault">
					<div>
						<span className="vault-tag">vault</span> {approval.vault.text}
					</div>
					{approval.vault.choices && approval.vault.choices.length > 0 && (
						<div className="first-choices" role="radiogroup" aria-label={passkey ? "Vault item whose passkey to use" : "Saved login to fill"} data-testid={passkey ? "passkey-choices" : "login-choices"}>
							{approval.vault.choices.map((c) => (
								<label key={c.id} className="owner-check small">
									<input type="radio" name={`pick-${approval.id}`} value={c.id} checked={credential === c.id} onChange={() => setCredential(c.id)} />
									<span>{c.label}</span>
								</label>
							))}
						</div>
					)}
					{approval.vault.fields && approval.vault.fields.length > 0 && (
						<ul className="approval-vault-fields">
							{approval.vault.fields.map((f) => (
								<li key={f}>
									<code>{f}</code>
								</li>
							))}
						</ul>
					)}
					{approval.vault?.perUse === true && <div className="dim small">Vault secrets are approved one use at a time.</div>}
				</div>
			)}
			<div className="approval-why">
				<span className={`cls cls-${approval.verdict.class}`}>{always?.word ?? approval.verdict.class}</span>
				<span className="approval-reason">{always?.sentence ?? renderInlineCode(approval.verdict.reason)}</span>
				<span className="approval-rule">{approval.verdict.rule}</span>
			</div>
			{expired ? (
				<div className="approval-q dim">This approval expired; the call was not run.</div>
			) : (
				<>
					<div className="approval-q">Do you want to proceed?</div>
					<div className="approval-choices" role="listbox" aria-label="Decision" aria-activedescendant={`${titleId}-c${sel}`}>
						{choices.map((c, i) => (
							<button
								key={c.decision}
								id={`${titleId}-c${i}`}
								type="button"
								role="option"
								aria-selected={sel === i}
								className={`choice choice-${c.decision} ${sel === i ? "sel" : ""}`}
								disabled={busy !== null}
								onClick={() => pick(i)}
								onMouseEnter={() => setSel(i)}
								onFocus={() => setSel(i)}
							>
								<span className="choice-cursor" aria-hidden="true">
									{sel === i ? "❯" : " "}
								</span>
								<span className="choice-num">{c.num}.</span>
								<span className="choice-label">{c.label}</span>
								{busy === c.decision && <span className="choice-busy">sending…</span>}
							</button>
						))}
					</div>
					{noting && (
						<form
							className="approval-note"
							onSubmit={(e) => {
								e.preventDefault();
								void decide("deny", note);
							}}
						>
							<span className="caret">&gt;</span>
							<input
								ref={noteRef}
								value={note}
								onChange={(e) => setNote(e.target.value)}
								placeholder="What should the agent do instead? (optional, enter to deny)"
								aria-label="Note for the agent"
								enterKeyHint="send"
								disabled={busy !== null}
							/>
							<button type="submit" className="btn btn-deny" disabled={busy !== null}>
								Deny
							</button>
						</form>
					)}
					<div className="approval-hint">
						{choices.map((c) => (
							<Kbd key={c.num}>{c.num}</Kbd>
						))}{" "}
						choose · <Kbd>↑↓</Kbd> <Kbd>enter</Kbd> select · <Kbd>esc</Kbd> {noting ? "back" : "deny"}
					</div>
				</>
			)}
			{error && (
				<div className="approval-error" role="alert">
					{error}
				</div>
			)}
		</div>
	);
}
