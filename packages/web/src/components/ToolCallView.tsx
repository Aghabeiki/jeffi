import { drawingBox } from "@jeffi/shared/drawing-size";
import type { HostInfo, Json } from "@jeffi/shared/protocol";
import { lazy, memo, Suspense, useState } from "react";
import { useAppState, useController, useServerNow } from "../hooks.ts";
import { countLines, formatClock, formatDuration, formatElapsed } from "../lib/format.ts";
import { firstLine, isSubagentTool, toolHost, toolLabel, toolSummary } from "../lib/tools.ts";
import type { ToolRow } from "../lib/transcript.ts";
import { ApprovalBatchPrompt } from "./ApprovalBatchPrompt.tsx";
import { useAuth } from "../state/auth.ts";
import { ApprovalPrompt } from "./ApprovalPrompt.tsx";
import { DraftCard } from "./applets/DraftCard.tsx";
import { HostBadge } from "./bits.tsx";
import { DrawingWait } from "./DrawingSize.tsx";
import { DiffView, OutputBlock, diffSummary } from "./Output.tsx";
import { McpBadge, McpSignIn, MemoryBody, mcpOutput, RoleBadge, roleOf, SubagentBody } from "./ToolExtras.tsx";
import { HaToolBody } from "./ha/HaToolViews.tsx";
import { BrowserBody, BrowserOriginBadge } from "./browser/BrowserViews.tsx";

/** Loads with the first drawing a chat shows. A chunk that is gone (an upgrade) or out of reach costs the drawing only. */
const DrawingCard = lazy(() => import("./Drawing.tsx").catch(() => ({ default: (_: { args: unknown }) => <div className="tool-note dim">Reload the page to see this drawing.</div> })));

const selectHosts = (s: { hosts: HostInfo[] }) => s.hosts;

function Elapsed({ since }: { since: number }) {
	const now = useServerNow(1000);
	return <>{formatElapsed(now - since)}</>;
}

function prettyArgs(args: Json): string {
	try {
		return JSON.stringify(args, null, 2);
	} catch {
		return String(args);
	}
}

const DIAG_TEXT: Record<string, string> = {
	blocked: "Blocked",
	interrupted: "Interrupted",
	aborted: "Interrupted by user",
	invalid: "Invalid call",
	restart_limit: "Gave up after restarts",
};

export const ToolCallView = memo(function ToolCallView({ row, activeApprovalId }: { row: ToolRow; activeApprovalId?: string }) {
	const ctl = useController();
	const hosts = useAppState(selectHosts);
	const [details, setDetails] = useState(false);
	const [readOpen, setReadOpen] = useState(false);
	const { call, result, live, approval, phase } = row;
	const host = toolHost(call.arguments, row.host);
	const tier = hosts.find((h) => h.name === host)?.tier ?? approval?.tier;
	const summary = toolSummary(call.name, call.arguments);
	const { line, more } = firstLine(summary);
	// A call that waits for the person to sign in to its server is not a failure: amber, no red.
	const waitingSignIn = result?.info?.mcp?.authRequired === true;
	const failed = !!result && !waitingSignIn && (result.isError || (result.exitCode !== undefined && result.exitCode !== 0));
	const state = phase === "done" ? (waitingSignIn ? "sleeping" : failed ? "error" : "ok") : phase;
	const subagent = isSubagentTool(call.name);
	const info = result?.info ?? live?.info;
	const role = subagent ? roleOf(call.arguments, info) : undefined;
	const childId = result?.childConversationId ?? live?.childConversationId;
	const vaultWait = useAppState((s) => s.vault?.waiting.some((w) => w.callId === call.callId) ?? false);
	const conversationId = useAppState((s) => s.currentId) ?? "";
	// Drafts are an admin's to review; anyone else sees the tool's result alone.
	const admin = useAuth().role === "admin";
	const draft = admin && result && !result.isError ? result.info?.applet : undefined;

	let body: React.ReactNode;
	if (phase === "streaming") {
		body = <div className="tool-note dim">preparing…</div>;
	} else if (phase === "pending") {
		body = <div className="tool-note dim">waiting…</div>;
	} else if (subagent && !approval && (phase === "sleeping" || phase === "running")) {
		body = <SubagentBody childId={childId} info={info} parked={phase === "sleeping"} />;
	} else if (phase === "sleeping") {
		body = row.batchedUnder ? (
			<div className="tool-note dim" data-testid="tool-batched-note">parked — grouped in approval card above</div>
		) : row.batch ? (
			<ApprovalBatchPrompt approvals={row.batch} active={row.batch.some((a) => a.id === activeApprovalId)} />
		) : approval ? (
			<ApprovalPrompt approval={approval} active={approval.id === activeApprovalId} />
		) : (
			<div className="tool-note amber">{vaultWait ? "parked — waiting for the vault to be unlocked" : "parked — waiting for a signal"}</div>
		);
	} else if (phase === "running" && live) {
		body = (
			<>
				{live.output ? <OutputBlock text={live.output} preview={5} tail /> : null}
				<div className="tool-note dim">
					running… <Elapsed since={live.startedAt} />
				</div>
			</>
		);
	} else if (result) {
		const diag = result.diagnostic ? DIAG_TEXT[result.diagnostic] ?? result.diagnostic : null;
		const parts: React.ReactNode[] = [];
		if (diag) {
			const stopped = result.diagnostic === "aborted" || result.diagnostic === "interrupted";
			// An interrupted command keeps the output it printed: show it as output, not squashed into one line.
			// A denial the owner made is shown below with their note; the text written for the model only repeats it.
			const ownDenial = result.approval?.decision === "deny";
			const message = stopped || ownDenial ? "" : result.output.replace(/^Tool call blocked:\s*/, "");
			parts.push(
				<div key="diag" className={`tool-diag ${stopped ? "amber" : "red"}`}>
					{diag}
					{message ? <span className="tool-diag-text"> — {message}</span> : null}
				</div>,
			);
			if (stopped && result.output.trim()) parts.push(<OutputBlock key="out" text={result.output} preview={5} tail />);
		} else if (call.name === "show" && !failed) {
			parts.push(
				<Suspense key="drawing" fallback={<DrawingWait box={drawingBox(call.arguments)} />}>
					<DrawingCard args={call.arguments} />
				</Suspense>,
			);
		} else if (result.info?.ha && !failed) {
			parts.push(<HaToolBody key="ha" result={result} info={result.info.ha} />);
		} else if (result.diff) {
			const d = diffSummary(result.diff);
			parts.push(
				<div key="diffsum" className="tool-note">
					Updated <span className="path">{d.path ?? summary}</span> with <span className="green">{d.added}</span> addition{d.added === 1 ? "" : "s"} and{" "}
					<span className="red">{d.removed}</span> removal{d.removed === 1 ? "" : "s"}
				</div>,
				<DiffView key="diff" diff={result.diff} />,
			);
		} else if (subagent && result.output.trim() !== "") {
			parts.push(<SubagentBody key="sub" childId={childId} info={info} result={result} />);
		} else if (result.info?.browser) {
			parts.push(<BrowserBody key="browser" result={result} info={result.info.browser} conversationId={conversationId} />);
		} else if (result.info?.memory && !failed) {
			parts.push(<MemoryBody key="mem" result={result} info={result.info.memory} />);
		} else if (result.info?.mcp) {
			parts.push(<OutputBlock key="out" text={mcpOutput(result)} error={failed} preview={4} />);
			if (waitingSignIn) parts.push(<McpSignIn key="signin" server={result.info.mcp.server} />);
		} else if (call.name === "read" && !failed) {
			const n = countLines(result.output);
			parts.push(
				<button key="read" type="button" className="tool-note link-like" onClick={() => setReadOpen((o) => !o)} aria-expanded={readOpen}>
					Read <b>{n}</b> line{n === 1 ? "" : "s"} {readOpen ? "" : <span className="dim">(click to show)</span>}
				</button>,
			);
			if (readOpen) parts.push(<OutputBlock key="out" text={result.output} preview={40} />);
		} else {
			parts.push(<OutputBlock key="out" text={result.output} error={failed} preview={4} />);
		}
		if (result.exitCode !== undefined && result.exitCode !== 0 && !diag) {
			parts.push(
				<div key="exit" className="tool-exit red">
					✗ exit code {result.exitCode}
				</div>,
			);
		}
		if (result.truncated) parts.push(<div key="trunc" className="tool-note dim">output truncated</div>);
		if (result.childConversationId && !(subagent && !diag && result.output.trim() !== "")) {
			parts.push(
				<button key="child" type="button" className="tool-child" onClick={() => ctl.select(result.childConversationId!)}>
					↳ open subagent conversation
				</button>,
			);
		}
		if (result.approval) {
			const a = result.approval;
			parts.push(
				<div key="appr" className={`tool-approval ${a.decision === "deny" ? "red" : "green"}`}>
					{a.decision === "deny" ? "✗ Denied" : a.decision === "allow_conversation" ? "✓ Allowed (standing approval)" : "✓ Allowed once"} by you · {formatClock(a.at)}
					{a.note ? <span className="dim"> — “{a.note}”</span> : null}
				</div>,
			);
		}
		body = parts;
	}

	const verdict = result?.verdict ?? live?.verdict ?? approval?.verdict;

	return (
		<div className={`tool tool-${state} ${row.depth ? "tool-nested" : ""}`} data-tier={tier}>
			<button type="button" className="tool-head" onClick={() => setDetails((d) => !d)} aria-expanded={details} title="Show call details">
				<span className={`marker marker-${state}`} aria-hidden="true">
					●
				</span>
				<span className="tool-name">{toolLabel(call.name)}</span>
				{host || subagent ? (
					<span className="tool-paren">
						(
						{host ? <HostBadge name={host} tier={tier} /> : role ? <RoleBadge role={role} /> : <span className="dim">subagent</span>})
					</span>
				) : null}
				<McpBadge name={call.name} info={info} />
				{call.name === "browser" ? <BrowserOriginBadge info={info?.browser} args={call.arguments} /> : null}
				<span className="tool-summary">
					{line}
					{more > 0 && <span className="dim"> +{more} lines</span>}
				</span>
				<span className="tool-meta">
					{result?.durationMs !== undefined && <span className="dim">{formatDuration(result.durationMs)}</span>}
				</span>
				<span className="sr-only">{state}</span>
			</button>
			{details && (
				<div className="tool-details">
					<pre>{prettyArgs(call.arguments)}</pre>
					{verdict && (
						<div className="dim">
							guard: <span className={`cls cls-${verdict.class}`}>{verdict.class}</span> → {verdict.action} · {verdict.rule} · {verdict.reason}
						</div>
					)}
				</div>
			)}
			{body ? (
				<div className={`tool-body ${phase === "sleeping" && approval ? "tool-body-approval" : ""}`}>
					<span className="connector" aria-hidden="true">
						⎿
					</span>
					<div className="tool-body-inner">{body}</div>
				</div>
			) : null}
			{draft && <DraftCard draft={draft} />}
		</div>
	);
});
