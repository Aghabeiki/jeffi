import { useRef, useState } from "react";
import { useAppState, useBackLayer, useController, useModalKeys, useServerNow } from "../hooks.ts";
import { formatCountdown, grantEndsText } from "../lib/format.ts";
import { reviewHeading } from "./settings/memory-lib.ts";
import { foldHelpNote, slashCommandsFor } from "../lib/slash.ts";
import { useAuth } from "../state/auth.ts";
import { isCurrentPrimary, primaryConvId } from "../state/store.ts";
import { toolLabel } from "../lib/tools.ts";
import { HostBadge, Kbd } from "./bits.tsx";
import { useShell } from "./shell-context.ts";

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
	const ref = useRef<HTMLDivElement>(null);
	useBackLayer(true, onClose, 60);
	useModalKeys(ref, onClose);
	return (
		<div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
			<div className="dialog" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
				<div className="dialog-head">
					<h2>{title}</h2>
					<button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
						✕
					</button>
				</div>
				<div className="dialog-body">{children}</div>
			</div>
		</div>
	);
}

export function HelpDialog({ onClose, mock }: { onClose: () => void; mock: boolean }) {
	const onPrimary = useAppState(isCurrentPrimary);
	// Help is a reference: /fold is listed for everyone who has a primary chat, not only while it is open.
	const hasPrimary = useAppState((s) => primaryConvId(s) !== undefined);
	const primaryTitle = useAppState((s) => s.conversations.find((c) => c.id === primaryConvId(s))?.title);
	const isAdmin = useAuth().role === "admin";
	const commands = slashCommandsFor(isAdmin, hasPrimary);
	const foldNote = foldHelpNote(isAdmin, onPrimary, primaryTitle);
	const keys: [string, string][] = [
		["⏎", "send"],
		["⇧ ⏎", "new line"],
		["↑ / ↓", "prompt history (on the first / last line)"],
		["esc", "close menu · interrupt the run · deny a focused approval"],
		["1 2 3", "answer the approval prompt"],
		["/", "focus the input"],
		["?", "this help"],
	];
	return (
		<Dialog title="Help" onClose={onClose}>
			<h3 className="dlg-h">Commands</h3>
			<ul className="help-list">
				{commands.map((c) => (
					<li key={c.name}>
						<code>/{c.name}</code>
						{c.args && <span className="dim"> {c.args}</span>}
						{c.name === "fold" && foldNote && <span className="dim"> {foldNote}</span>}
						<span className="help-desc">{c.description}</span>
					</li>
				))}
			</ul>
			<h3 className="dlg-h">Keys</h3>
			<ul className="help-list">
				{keys.map(([k, d]) => (
					<li key={k}>
						<Kbd>{k}</Kbd>
						<span className="help-desc">{d}</span>
					</li>
				))}
			</ul>
			{mock && (
				<>
					<h3 className="dlg-h">Mock agent</h3>
					<p className="dim">
						Send <code>help</code> for the list of scripted scenarios: investigate, edit, fail, approve, expire, queue, retry, untrusted, subagent, long, vault, disconnect.
					</p>
				</>
			)}
		</Dialog>
	);
}

/** Standing approvals with their remaining time and a revoke action. */
function StandingApprovals() {
	const ctl = useController();
	const grants = useAppState((s) => s.grants);
	const conversations = useAppState((s) => s.conversations);
	const now = useServerNow(1000);
	const [error, setError] = useState<string | null>(null);
	const live = grants.filter((g) => g.expiresAt > now);
	return (
		<section aria-label="Standing approvals">
			<h3>Standing approvals ({live.length})</h3>
			{live.length === 0 ? (
				<p className="dim">None. "Don't ask again" lasts a limited time and ends early when you are away.</p>
			) : (
				<ul className="standing-list" data-testid="standing-list">
					{live.map((g) => (
						<li key={g.id}>
							<div>
								<b>{toolLabel(g.tool)}</b> {g.host && <HostBadge name={g.host} />} <span className="dim">({g.class})</span>
								<div className="dim small">
									in “{conversations.find((c) => c.id === g.conversationId)?.title ?? g.conversationId}” · {g.runOnly ? "this run only, " : ""}{grantEndsText(g, now)}
								</div>
							</div>
							<button
								type="button"
								className="btn"
								onClick={async () => {
									const r = await ctl.revokeGrant(g.id);
									setError(r.ok ? null : `Could not revoke: ${r.error}`);
								}}
							>
								Revoke
							</button>
						</li>
					))}
				</ul>
			)}
			{error && <p className="red small">{error}</p>}
		</section>
	);
}

/** Unverified memory written by unattended runs: promote it to trusted memory, or discard it. */
function MemoryReview() {
	const ctl = useController();
	const review = useAppState((s) => s.review);
	const [error, setError] = useState<string | null>(null);
	if (review.length === 0) return null;
	const act = async (id: string, action: "promote" | "discard") => {
		const r = await ctl.reviewMemory(id, action);
		setError(r.ok ? null : `Could not ${action}: ${r.error}`);
	};
	return (
		<section aria-label="Unverified memory">
			<h3>Unverified memory ({review.length})</h3>
			<p className="dim small">Written by unattended runs. The agent sees notes and incidents only as untrusted data until you keep them.</p>
			<ul className="review-list" data-testid="review-list">
				{review.map((r) => (
					<li key={r.id}>
						<div>
							<b>{reviewHeading(r).label}</b> {r.host && <HostBadge name={r.host} />} {reviewHeading(r).title}
							<pre className="review-text">{r.text}</pre>
						</div>
						<span>
							<button type="button" className="btn" onClick={() => void act(r.id, "promote")}>
								Keep
							</button>{" "}
							<button type="button" className="btn" onClick={() => void act(r.id, "discard")}>
								Discard
							</button>
						</span>
					</li>
				))}
			</ul>
			{error && <p className="red small">{error}</p>}
		</section>
	);
}

export function ApprovalsDialog({ onClose }: { onClose: () => void }) {
	const shell = useShell();
	const approvals = useAppState((s) => s.approvals);
	const conversations = useAppState((s) => s.conversations);
	const now = useServerNow(1000);
	return (
		<Dialog title={`Pending approvals (${approvals.length})`} onClose={onClose}>
			<StandingApprovals />
			<MemoryReview />
			<h3>Waiting for you</h3>
			{approvals.length === 0 ? (
				<p className="dim">Nothing is waiting for you.</p>
			) : (
				<ul className="appr-list">
					{[...approvals]
						.sort((a, b) => a.expiresAt - b.expiresAt)
						.map((a) => (
							<li key={a.id}>
								<button
									type="button"
									className="appr-item"
									onClick={() => {
										onClose();
										shell.showApproval(a.conversationId);
									}}
								>
									<div className="appr-line">
										<span className="amber">⚠</span> <b>{toolLabel(a.tool)}</b>
										{a.host && <HostBadge name={a.host} tier={a.tier} />}
										<span className="appr-exp dim">{formatCountdown(a.expiresAt - now)}</span>
									</div>
									<code className="appr-cmd">{a.summary}</code>
									<div className="dim small">
										in “{conversations.find((c) => c.id === a.conversationId)?.title ?? a.conversationId}” · {a.verdict.reason}
									</div>
								</button>
							</li>
						))}
				</ul>
			)}
		</Dialog>
	);
}
