import type { ApprovalDecision, ApprovalRequest } from "@jeffi/shared/protocol";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useApprovalKeys, useAppState, useController, useServerNow } from "../hooks.ts";
import { formatCountdown, grantOfferText } from "../lib/format.ts";
import { isTextField, overlayOpen, TOGGLE_ATTR } from "../lib/focus.ts";
import { toolLabel } from "../lib/tools.ts";
import { approvalScopeKey } from "../lib/transcript.ts";
import { ApprovalChanges } from "./ApprovalChanges.tsx";
import { HostBadge, Kbd } from "./bits.tsx";
import { multiLine, RowCommand } from "./ShellCommand.tsx";

const SHOWN = 4;
const SKIPPED = "skipped in batch";

/** The call whose standing approval covers every checked call: a changing class (write, dynamic, unknown) outranks read. */
function leadOf(checked: readonly ApprovalRequest[]): ApprovalRequest | undefined {
	return checked.find((a) => a.verdict.class !== "read") ?? checked[0];
}

/**
 * One card for several parked calls that one standing approval would cover (same host, MCP server or browser origin).
 * Keys 1/2/3, ↑/↓, enter and esc follow the single prompt (ApprovalPrompt): never while the owner is typing elsewhere.
 */
export function ApprovalBatchPrompt({ approvals, active }: { approvals: readonly ApprovalRequest[]; active: boolean }) {
	const ctl = useController();
	const now = useServerNow(1000);
	const boxRef = useRef<HTMLDivElement>(null);
	const noteRef = useRef<HTMLInputElement>(null);
	const titleId = useId();
	const [unchecked, setUnchecked] = useState<ReadonlySet<string>>(new Set());
	const [expanded, setExpanded] = useState(false);
	const [openRows, setOpenRows] = useState<ReadonlySet<string>>(new Set());
	const [sel, setSel] = useState(0);
	const [noting, setNoting] = useState(false);
	const [note, setNote] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const scope = approvalScopeKey(approvals[0]!);
	const server = scope.startsWith("mcp:") ? scope.slice(4) : undefined;
	const trustable = useAppState((s) => s.mcpView?.servers.find((x) => x.name === server && x.origin === "ui" && (x.trust ?? "ask") === "ask"));
	const earliest = Math.min(...approvals.map((a) => a.expiresAt));
	const left = earliest - now;
	const expired = left <= 0;
	const checked = approvals.filter((a) => !unchecked.has(a.id));
	const skipped = approvals.filter((a) => unchecked.has(a.id));
	const lead = leadOf(checked);
	const head = approvals[0]!;
	const target = scope.startsWith("host:") ? head.host! : scope.slice(scope.indexOf(":") + 1);
	const count = checked.length === approvals.length ? `all ${approvals.length}` : `${checked.length} of ${approvals.length}`;
	// Home Assistant calls are there to be read before they are approved: none of the rows is folded away.
	const foldable = approvals.length > SHOWN && !approvals.some((a) => a.home);
	const shown = expanded || !foldable ? approvals : approvals.slice(0, SHOWN);

	const send = useCallback(
		async (run: () => Promise<{ ok: boolean; error?: string } | undefined>) => {
			if (busy || expired) return;
			setBusy(true);
			setError(null);
			const r = await run();
			if (r && !r.ok) {
				setBusy(false);
				setError(r.error === "offline" ? "Not connected — try again when the connection is back." : `Could not send: ${r.error}`);
			}
		},
		[busy, expired],
	);

	// Calls the owner unticked are denied first, so a standing approval granted next cannot run them and nothing waits forever.
	const skipUnchecked = useCallback(async () => (skipped.length > 0 ? ctl.approveBatch(skipped.map((a) => a.id), "deny", SKIPPED) : { ok: true as const }), [ctl, skipped]);
	const answer = useCallback(
		async (decision: Exclude<ApprovalDecision, "deny">) => {
			if (checked.length === 0 || !lead) return ctl.approveBatch(approvals.map((a) => a.id), "deny", SKIPPED);
			const skip = await skipUnchecked();
			if (!skip.ok) return skip;
			// The lead goes first: its standing approval is the one that covers the rest.
			return ctl.approveBatch([lead.id, ...checked.filter((a) => a !== lead).map((a) => a.id)], decision);
		},
		[checked, lead, ctl, approvals, skipUnchecked],
	);
	const allow = useCallback((decision: Exclude<ApprovalDecision, "deny">) => send(() => answer(decision)), [send, answer]);
	const deny = useCallback((withNote?: string) => send(() => ctl.approveBatch(approvals.map((a) => a.id), "deny", withNote?.trim() || undefined)), [send, ctl, approvals]);
	const trustAndAllow = useCallback(
		() =>
			send(async () => {
				if (!trustable) return undefined;
				const saved = await ctl.mcpSetTrust(trustable.name, "readonly-hints");
				return saved.ok ? answer("allow_conversation") : saved;
			}),
		[send, ctl, trustable, answer],
	);

	const choices = [
		{ num: 1, id: "allow_once", label: <>Yes — run {count} once</>, run: () => void allow("allow_once") },
		...(lead?.grant ? [{ num: 2, id: "allow_conversation", label: <>Yes — allow on <b>{target}</b> {grantOfferText(lead.grant)}</>, run: () => void allow("allow_conversation") }] : []),
		{ num: 3, id: "deny", label: <>No — deny all and tell the agent what to do differently</>, run: () => { setNoting(true); requestAnimationFrame(() => noteRef.current?.focus()); } },
	];

	useApprovalKeys(boxRef, {
		live: active && !busy && !expired,
		noting,
		nums: choices.map((c) => c.num),
		selected: sel,
		onPick: (i) => {
			setSel(i);
			choices[i]?.run();
		},
		onMove: (delta) => setSel((s) => Math.max(0, Math.min(choices.length - 1, s + delta))),
		onDeny: () => void deny(),
		onEndNote: () => setNoting(false),
	});

	useEffect(() => {
		if (!active || overlayOpen()) return;
		const el = document.activeElement;
		if (boxRef.current?.contains(el) || (isTextField(el) && el.value.trim() !== "")) return;
		if (!el || el === document.body) boxRef.current?.focus({ preventScroll: true });
	}, [active, head.id]);

	const toggleRow = (id: string) => setOpenRows((o) => { const n = new Set(o); if (!n.delete(id)) n.add(id); return n; });
	const toggle = (id: string) => setUnchecked((u) => { const n = new Set(u); if (!n.delete(id)) n.add(id); return n; });

	return (
		<div ref={boxRef} className={`approval approval-batch ${active ? "approval-active" : ""} ${expired ? "approval-expired" : ""}`} tabIndex={-1} role="group" aria-labelledby={titleId} data-testid="approval-batch" data-conversation-id={approvals[0]?.conversationId}>
			<div className="approval-head">
				<span id={titleId} className="approval-title">Approval needed · {approvals.length} calls</span>
				{scope.startsWith("host:") ? <HostBadge name={head.host!} tier={head.tier} /> : <code>{scope.startsWith("mcp:") ? scope : target}</code>}
				<span className={`approval-timer ${left < 60_000 ? "urgent" : ""}`}>{expired ? "expired" : `expires in ${formatCountdown(left)}`}</span>
			</div>
			<ul className="batch-calls">
				{shown.map((a) => {
					const fmt = multiLine(a.formatted);
					const open = openRows.has(a.id);
					const cmdId = `${titleId}-cmd-${a.id}`;
					return (
						<li key={a.id}>
							<label className="batch-check">
								<input type="checkbox" checked={!unchecked.has(a.id)} onChange={() => toggle(a.id)} disabled={busy || expired} aria-label={`Run ${a.home?.line ?? `${toolLabel(a.tool)}: ${a.summary}`}`} />
								<span className="batch-tool">{toolLabel(a.tool)}</span>
								{a.home ? (
									<span className="batch-summary">
										{a.home.line && <span className="batch-line">{a.home.line}</span>}
										{!a.changes && <code className="batch-call">{`${a.tool} ${JSON.stringify(a.arguments)}`}</code>}
									</span>
								) : fmt && open ? <span className="batch-summary" /> : <code className={`batch-summary ${fmt ? "batch-summary-one" : ""}`}>{a.summary}</code>}
								<span className={`cls cls-${a.verdict.class}`}>{a.verdict.class}</span>
							</label>
							{fmt && (
								<button type="button" className="sh-toggle batch-row-toggle" {...{ [TOGGLE_ATTR]: "" }} aria-expanded={open} aria-controls={open ? cmdId : undefined} onClick={() => toggleRow(a.id)}>
									{open ? "Hide command" : `Show command (${fmt.lines.length} lines)`}
								</button>
							)}
							{open && a.formatted && <RowCommand formatted={a.formatted} id={cmdId} />}
							{a.changes && (
								<>
									<ApprovalChanges changes={a.changes} cut={a.changesCut === true} />
									<details className="approval-call">
										<summary {...{ [TOGGLE_ATTR]: "" }}>Whole call</summary>
										<pre className="approval-cmd"><code>{`${a.tool} ${JSON.stringify(a.arguments)}`}</code></pre>
									</details>
								</>
							)}
						</li>
					);
				})}
			</ul>
			{foldable && (
				<button type="button" className="btn batch-more" {...{ [TOGGLE_ATTR]: "" }} onClick={() => setExpanded((x) => !x)}>
					{expanded ? "show fewer" : `+${approvals.length - SHOWN} more calls`}
				</button>
			)}
			{expired ? (
				<div className="approval-q dim">This approval expired; the calls were not run.</div>
			) : (
				<>
					<div className="approval-q">Do you want to proceed?</div>
					<div className="approval-choices" role="listbox" aria-label="Decision">
						{choices.map((c, i) => (
							<button key={c.id} type="button" role="option" aria-selected={sel === i} className={`choice choice-${c.id} ${sel === i ? "sel" : ""}`} disabled={busy} onClick={() => { setSel(i); c.run(); }} onMouseEnter={() => setSel(i)} onFocus={() => setSel(i)}>
								<span className="choice-cursor" aria-hidden="true">{sel === i ? "❯" : " "}</span>
								<span className="choice-num">{c.num}.</span>
								<span className="choice-label">{c.label}</span>
							</button>
						))}
					</div>
					{trustable && (
						<button type="button" className="btn batch-trust" data-testid="batch-trust-mcp" disabled={busy || checked.length === 0} onClick={() => void trustAndAllow()}>
							Always auto-allow read-only tools on {server}
						</button>
					)}
					{noting && (
						<form className="approval-note" onSubmit={(e) => { e.preventDefault(); void deny(note); }}>
							<span className="caret">&gt;</span>
							<input ref={noteRef} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What should the agent do instead? (optional, enter to deny)" aria-label="Note for the agent" enterKeyHint="send" disabled={busy} />
							<button type="submit" className="btn btn-deny" disabled={busy}>Deny</button>
						</form>
					)}
					<div className="approval-hint">
						<Kbd>1</Kbd>
						{choices.length > 2 && <Kbd>2</Kbd>}
						<Kbd>3</Kbd> choose · <Kbd>↑↓</Kbd> <Kbd>enter</Kbd> select · <Kbd>esc</Kbd> {noting ? "back" : "deny"}
					</div>
				</>
			)}
			{error && <div className="approval-error" role="alert">{error}</div>}
		</div>
	);
}
