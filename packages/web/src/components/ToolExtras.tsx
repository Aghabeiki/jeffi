/**
 * Tool-specific bodies for the brain extensions: subagent calls (role, live child status, report, link), web
 * search/fetch results, MCP server badges, and compact notes/runbook/incident rows.
 */
import type { ConversationSummary, Json, ToolInfo, ToolResultItem } from "@jeffi/shared/protocol";
import { useState } from "react";
import { useAppState, useController } from "../hooks.ts";
import { countLines } from "../lib/format.ts";
import { startMcpSignIn } from "../lib/mcp-signin.ts";
import { parseMcpName, stripFence } from "../lib/tools.ts";
import { useAuth } from "../state/auth.ts";
import { OutputBlock } from "./Output.tsx";

const selectConversations = (s: { conversations: ConversationSummary[] }) => s.conversations;

export function McpBadge({ name, info }: { name: string; info?: ToolInfo }) {
	const server = info?.mcp?.server ?? parseMcpName(name)?.server;
	if (!server) return null;
	return (
		<span className="mcp-badge" title={`MCP server ${server}`}>
			mcp:{server}
		</span>
	);
}

/** "Sign in to <server>" under a tool call that needs the person's own sign-in (calm: the call is not an error to fix, it waits for them). */
export function McpSignIn({ server }: { server: string }) {
	const ctl = useController();
	const role = useAuth().role;
	const paste = useAppState((s) => s.mcpOAuth?.find((x) => x.server === server)?.signIn === "paste");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | undefined>();
	if (role === "restricted") return null;
	return (
		<div className="tool-note" data-testid="mcp-signin">
			<button
				type="button"
				className="btn btn-small"
				disabled={busy}
				onClick={() => {
					setBusy(true);
					setError(undefined);
					void startMcpSignIn((name, opts) => ctl.mcpSignIn(name, undefined, opts), server, {
						paste,
						onPasteStarted: () => ctl.settingsOpen("account"),
					}).then((failure) => {
						setBusy(false);
						setError(failure);
					});
				}}
				data-testid="mcp-signin-button"
			>
				{busy ? "Opening…" : `Sign in to ${server}`}
			</button>
			<span className="dim small"> It uses your own account; then ask again.</span>
			{error && (
				<span className="red small" role="alert">
					{" "}
					{error}
				</span>
			)}
		</div>
	);
}

export function RoleBadge({ role }: { role: string }) {
	return (
		<span className={`role-badge role-${role}`} title={`subagent role: ${role}`}>
			{role}
		</span>
	);
}

export function roleOf(args: Json, info?: ToolInfo): string | undefined {
	if (info?.subagent?.role) return info.subagent.role;
	if (args && typeof args === "object" && !Array.isArray(args) && typeof args.role === "string") return args.role;
	return undefined;
}

const CHILD_STATUS: Record<ConversationSummary["status"], string> = {
	idle: "finished",
	running: "working",
	waiting_approval: "waiting for your approval",
	failed: "failed",
};

/** The subagent call's body: the child's live status, its report (collapsed), and the link to its conversation. */
export function SubagentBody({ childId, info, result, parked }: { childId?: string; info?: ToolInfo; result?: ToolResultItem; parked?: boolean }) {
	const ctl = useController();
	const conversations = useAppState(selectConversations);
	const [open, setOpen] = useState(false);
	const child = childId ? conversations.find((c) => c.id === childId) : undefined;
	const status = info?.subagent?.status;
	const parts: React.ReactNode[] = [];
	if (!result) {
		const text =
			status === "queued"
				? "queued — waiting for a free subagent slot"
				: child
					? CHILD_STATUS[child.status]
					: parked
						? "working"
						: "starting…";
		const tone = child?.status === "waiting_approval" ? "amber" : child?.status === "failed" ? "red" : "dim";
		parts.push(
			<div key="status" className={`tool-note ${tone}`} data-child-status={child?.status ?? status ?? "starting"}>
				{text}
				{info?.subagent?.model ? <span className="dim"> · {info.subagent.model}</span> : null}
			</div>,
		);
	} else {
		const report = result.output.replace(/^Report from the [\w-]+ subagent \(conversation \d+\):\s*/, "");
		const first = report.split("\n").find((l) => l.trim() !== "") ?? "";
		parts.push(
			<button key="sum" type="button" className="tool-note link-like subagent-summary" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
				<span className={result.isError ? "red" : ""}>{first.replace(/\*\*/g, "")}</span> {open ? "" : <span className="dim">(click for the full report)</span>}
			</button>,
		);
		if (open) parts.push(<OutputBlock key="report" text={report} preview={60} error={result.isError} />);
	}
	if (childId) {
		parts.push(
			<button key="child" type="button" className="tool-child" onClick={() => ctl.select(childId)}>
				↳ open subagent conversation{child ? <span className="dim"> · {child.title}</span> : null}
			</button>,
		);
	}
	return <>{parts}</>;
}

const MEMORY_TEXT: Record<string, (info: NonNullable<ToolInfo["memory"]>) => string> = {
	"notes:read": (m) => `Read the notes for ${m.host}`,
	"notes:append": (m) => `Added to the notes for ${m.host}`,
	"notes:rewrite": (m) => `Rewrote the notes for ${m.host}`,
	"skill:read": (m) => `Loaded runbook ${m.skill}`,
	"incident:record": () => "Recorded in the incident log",
	"incident:search": () => "Searched the incident log",
	"memory:search": (m) => `Searched memory (${m.count ?? 0} found)`,
	"episode:recall": (m) => (m.id ? `Recalled episode ${m.id}` : m.count !== undefined ? `Recalled episodes (${m.count} found)` : "Recalled episode"),
};

export function memoryCardView(result: ToolResultItem, info: NonNullable<ToolInfo["memory"]>): { label: string; content: string; showable: boolean } {
	const content = stripFence(result.output);
	const label = MEMORY_TEXT[`${info.kind}:${info.action ?? ""}`]?.(info) ?? content.split("\n")[0] ?? "";
	const showable = info.action === "read" || info.action === "search" || info.action === "recall";
	return { label, content, showable };
}

/** notes / runbooks / incidents / episodes: one line, the text on demand. */
export function MemoryBody({ result, info }: { result: ToolResultItem; info: NonNullable<ToolInfo["memory"]> }) {
	const [open, setOpen] = useState(false);
	const { label, content, showable } = memoryCardView(result, info);
	if (!showable) return <div className="tool-note">{label}{info.action === "record" ? <span className="dim"> — {content}</span> : null}</div>;
	const n = countLines(content);
	return (
		<>
			<button type="button" className="tool-note link-like" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
				{label} <span className="dim">({n} line{n === 1 ? "" : "s"}{open ? ")" : ", click to show)"}</span>
			</button>
			{open ? <OutputBlock text={content} preview={40} /> : null}
		</>
	);
}

/** MCP results: the fence becomes a badge; the text is shown as output. */
export function mcpOutput(result: ToolResultItem): string {
	return stripFence(result.output);
}
