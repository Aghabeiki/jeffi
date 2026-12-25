/**
 * Settings → MCP servers. Same sheet as Settings → Models: a list of servers (fixed ones read-only), an inline editor
 * for UI servers (McpEditor.tsx), Test, enable/disable, Update (reinstall a package), remove, and a guard class per tool.
 * Token, header and env values are typed into password fields, sent once and never come back: the server only says
 * whether one is set.
 */
import type { McpServerView, McpTestResult, McpToolView, McpTrustMode } from "@jeffi/shared/protocol";
import { useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import { StatusDot } from "../bits.tsx";
import { OfflineNote } from "./SettingsSheet.tsx";
import { LoadState, useLoad } from "./owner-ui.tsx";
import { Pane } from "./Pane.tsx";
import "./settings.css";
import { useAuth } from "../../state/auth.ts";
import { savedServerDraft } from "../../lib/mcp-draft.ts";
import { statusDot, statusLabel, TRUST_OPTIONS, toolClassLabel } from "./mcp-lib.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { McpEditor } from "./McpEditor.tsx";
import { McpServerNotes } from "./McpServerNotes.tsx";
import { McpTestView } from "./McpTestView.tsx";


export function McpScreen() {
	const view = useAppState((s) => s.mcpView);
	const connected = useAppState((s) => s.conn.phase === "connected");
	const ctl = useController();
	const load = useLoad(() => ctl.loadMcp(), view !== undefined, connected);
	const [editing, setEditing] = useState<string | "new" | null>(null);

	return (
		<Pane testId="mcp-screen">
			<div className="settings-main">
				<OfflineNote connected={connected} stale />
				<section className="settings-section" aria-labelledby="sec-mcp-h">
					<div className="settings-section-head">
						<h3 id="sec-mcp-h" tabIndex={-1}>
							Servers
						</h3>
						{editing !== "new" && (
							<button type="button" className="btn btn-small btn-primary" onClick={() => setEditing("new")} data-testid="mcp-add">
								+ Add server
							</button>
						)}
					</div>
					<p className="settings-hint">
						Tools become <code>mcp__&lt;server&gt;__&lt;tool&gt;</code>. Each tool shows the class Settings → Policy → Tools gives it (set it there); a tool without one asks you and is refused in unattended runs. A server's instructions go into the agent's prompt as that server's guidance. Changes apply at once.
					</p>
					{editing === "new" && <McpEditor onDone={() => setEditing(null)} />}
					{!view ? (
						<LoadState what="the MCP servers" error={load.error} onRetry={load.retry} />
					) : view.servers.length === 0 && editing !== "new" ? (
						<p className="settings-empty dim">No MCP servers yet.</p>
					) : (
						<ul className="provs">
							{view.servers.map((s) => (
								<McpServerRow key={s.name} server={s} editing={editing === s.name} onEdit={(on) => setEditing(on ? s.name : null)} />
							))}
						</ul>
					)}
				</section>
				<p className="settings-nav-note">Only you can change MCP servers, here; the agent has no tool for it. Header, env and OAuth client secrets are stored in the settings database (an owner-only file), write-only and redacted: never shown again.</p>
			</div>
		</Pane>
	);
}

function McpServerRow({ server, editing, onEdit }: { server: McpServerView; editing: boolean; onEdit: (on: boolean) => void }) {
	const ctl = useController();
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [test, setTest] = useState<McpTestResult | "busy" | undefined>(undefined);
	const [showTools, setShowTools] = useState(false);
	const ui = server.origin === "ui";
	const admin = useAuth().role === "admin";
	const switchToOAuth = async () => {
		const r = await ctl.mcpSave(savedServerDraft(server, { auth: "oauth", headers: Object.fromEntries(server.headers.map((h) => [h.name, null])) }));
		if (r.ok) setTest(undefined);
		return r;
	};
	const run = async (what: string, action: () => Promise<{ ok: boolean; error?: string }>) => {
		setBusy(what);
		setError(null);
		const r = await action();
		setBusy(null);
		if (!r.ok) setError(r.error ?? "failed");
	};
	return (
		<li className="prov mcp-server" data-testid={`mcp-server-${server.name}`} data-status={server.status}>
			<div className="prov-line">
				<StatusDot status={statusDot(server.status)} label={statusLabel(server.status)} />
				<span className="prov-name">{server.name}</span>
				{!ui && <span className="mcp-badge dim">fixed in code</span>}
				<code className="prov-key">{server.transport === "http" ? server.url : [server.command, ...(server.args ?? [])].join(" ")}</code>
				<span className="prov-count dim">
					{server.tools.length} tool{server.tools.length === 1 ? "" : "s"}
					{server.instructions ? " · instructions" : ""}
				</span>
				<span className="prov-actions">
					<button type="button" className="btn btn-small btn-ghost" onClick={() => setShowTools((v) => !v)} aria-expanded={showTools} data-testid={`mcp-tools-${server.name}`}>
						Tools
					</button>
					<button
						type="button"
						className="btn btn-small btn-ghost"
						disabled={test === "busy"}
						onClick={async () => {
							setTest("busy");
							const r = await ctl.mcpTest({ name: server.name });
							setTest(r.ok ? r.data : { ok: false, error: r.error, tools: [] });
						}}
						data-testid={`mcp-test-${server.name}`}
					>
						Test
					</button>
					{ui && (
						<>
							<button type="button" className="btn btn-small btn-ghost" disabled={busy !== null} onClick={() => void run("enable", () => ctl.mcpEnable(server.name, !server.enabled))} data-testid={`mcp-enable-${server.name}`}>
								{server.enabled ? "Disable" : "Enable"}
							</button>
							<button type="button" className="btn btn-small btn-ghost" onClick={() => onEdit(!editing)} data-testid={`mcp-edit-${server.name}`}>
								Edit
							</button>
							<ConfirmButton className="btn btn-small btn-ghost" question={`Remove the MCP server ${server.name}? Its stored header/env values and tool classes are deleted.`} verb="Yes, remove" disabled={busy !== null} onConfirm={() => void run("remove", () => ctl.mcpRemove(server.name))} testId={`mcp-remove-${server.name}`}>
								Remove
							</ConfirmButton>
						</>
					)}
				</span>
			</div>
			{ui && !editing && (
				<div className="prov-sub dim">
					<label>
						Trust{" "}
						<select value={server.trust ?? "ask"} disabled={busy !== null} onChange={(e) => void run("trust", () => ctl.mcpSetTrust(server.name, e.target.value as McpTrustMode))} data-testid={`mcp-trust-${server.name}`}>
							{TRUST_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
						</select>
					</label>
				</div>
			)}
			{ui && !editing && server.auth !== "oauth" && (
				<div className="prov-sub mcp-household">
					<label>
						<input type="checkbox" checked={server.household === true} disabled={busy !== null} onChange={(e) => void run("household", () => ctl.mcpEnable(server.name, e.target.checked, "household"))} data-testid={`mcp-household-${server.name}`} />
						Available in household chats
					</label>
					<span className="dim">Everyone who can open household chats can use this server with its stored credentials, and approve the calls they ask for.</span>
				</div>
			)}
			{(server.status !== "connected" || server.lastError) && !(server.status === "needs_auth" && !server.lastError) && !server.installPhase && (
				<div className="prov-sub dim">
					{statusLabel(server.status)}
					{server.lastError ? ` · ${server.lastError}` : ""}
				</div>
			)}
			<McpServerNotes server={server} admin={admin} busy={busy !== null} onReinstall={() => void run("update", () => ctl.mcpSave(savedServerDraft(server, { reinstall: true })))} onTerminal={() => ctl.settingsOpen("terminal")} />
			{(server.headers.length > 0 || server.env.length > 0) && (
				<div className="prov-sub dim">
					{[...server.headers.map((h) => `header ${h.name}`), ...server.env.map((e) => `env ${e.name}`)].map((f) => (
						<span key={f}>
							{f}: {"set ••••"}
						</span>
					))}
				</div>
			)}
			{error && (
				<p role="alert" className="ep-error">
					{error}
				</p>
			)}
			{editing && <McpEditor server={server} onDone={() => onEdit(false)} />}
			{test !== undefined && <McpTestView result={test} onSwitchToOAuth={() => void run("oauth", switchToOAuth)} />}
			{showTools && <McpToolsTable server={server.name} tools={server.tools} />}
		</li>
	);
}

/** Each tool's class as Settings → Policy gives it: read-only here, set in the policy's tools table (one place). */
function McpToolsTable({ server, tools }: { server: string; tools: McpToolView[] }) {
	const ctl = useController();
	if (tools.length === 0) return <p className="dim small">No tools right now (connect the server to see them).</p>;
	return (
		<div className="mcp-tools" data-testid={`mcp-tools-table-${server}`}>
			{tools.map((t) => (
				<div key={t.name} className="mcp-tool-row">
					<code className="mcp-tool-name" title={t.registered}>
						{t.name}
					</code>
					<span className="dim small mcp-tool-hints">
						{t.readOnlyHint ? "read-only hint" : t.destructiveHint ? "destructive hint" : "no hint"}
					</span>
					<span className="small" data-testid={`mcp-class-${t.name}`}>
						{toolClassLabel(t)}
					</span>
				</div>
			))}
			<button
				type="button"
				className="link-btn small"
				onClick={() => ctl.settingsOpen("policy")}
				data-testid={`mcp-set-classes-${server}`}
			>
				Set tool classes in Settings → Policy → Tools
			</button>
		</div>
	);
}
