/**
 * The editor of one MCP server (Settings → MCP servers → Add / Edit): transport, address or command (or a package to
 * install), name, how it authenticates (None, a token or headers, or OAuth where each person signs in), environment
 * (write-only values), trust, and "Paste config". A new server is tested first, except one that installs from a package
 * (the server installs it, then tests it) or uses OAuth (nobody has signed in yet).
 */
import type { McpServerView, McpTestResult, McpTrustMode } from "@jeffi/shared/protocol";
import { useId, useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import {
	type AuthMode,
	draftFromView,
	type EditorState,
	editorFromParsed,
	editorToDraft,
	emptyEditor,
	hasStoredAuthorization,
	INSTALL_PHASE_LABELS,
	nameFromSource,
	nameFromUrl,
	TRUST_OPTIONS,
	unusedSuggestions,
	validateEditor,
} from "./mcp-lib.ts";
import { describeParsed, type ParsedServer, parsePastedConfig } from "./mcp-paste.ts";
import { EnvChips, OAuthFields, OAuthHint, SourceFields, SourceWarning } from "./McpEditorFields.tsx";
import { McpTestView } from "./McpTestView.tsx";

const AUTH_LABELS: Record<AuthMode, string> = { none: "None", bearer: "Headers: a token", custom: "Headers: custom (advanced)", oauth: "OAuth: each person signs in" };

export function McpEditor({ server, onDone }: { server?: McpServerView; onDone: () => void }) {
	const ctl = useController();
	const formId = useId();
	const [state, setState] = useState<EditorState>(() => (server ? draftFromView(server) : emptyEditor()));
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [test, setTest] = useState<McpTestResult | "busy" | undefined>(undefined);
	/** The automatic test on Add failed; the next Add saves anyway (reset by any change). */
	const [failed, setFailed] = useState(false);
	const [notes, setNotes] = useState<string[]>([]);
	const [pasteOpen, setPasteOpen] = useState(false);
	const [pasteText, setPasteText] = useState("");
	const [pasteError, setPasteError] = useState<string | null>(null);
	/** Several servers in the pasted config: the owner picks one. Held in memory only, never rendered with values. */
	const [choices, setChoices] = useState<ParsedServer[] | null>(null);
	const http = state.transport === "http";
	const fromSource = !http && state.program === "source";
	const oauth = http && state.auth === "oauth";
	/** Where a running install is, as the server reports it in `mcp_view`. */
	const phase = useAppState((s) => (busy && fromSource ? s.mcpView?.servers.find((x) => x.name === state.name.trim())?.installPhase : undefined));
	const set = (patch: Partial<EditorState>) => {
		setState((s) => ({ ...s, ...patch }));
		setFailed(false);
	};
	const focus = (field: string) => requestAnimationFrame(() => document.getElementById(`${formId}-${field}`)?.focus());
	/** After rejected credentials: the token field (switching None to Bearer), or the first custom header value. */
	const focusCredentials = () => {
		if (!http) return;
		if (state.auth === "none") set({ auth: "bearer" });
		focus(state.auth === "custom" ? "pair-value-0" : "token");
	};
	const pairs = http ? state.headers : state.env;
	const setPairs = (next: EditorState["headers"]) => (http ? set({ headers: next }) : set({ env: next }));
	const suggestions = unusedSuggestions(server?.installed?.suggestedEnv ?? [], state.env);
	const check = (): boolean => {
		const problem = validateEditor(state);
		if (problem === null) return true;
		setError(problem.message);
		focus(problem.field);
		return false;
	};
	const runTest = async (): Promise<McpTestResult> => {
		setTest("busy");
		const r = await ctl.mcpTest({ draft: editorToDraft(state, server?.name) });
		const result: McpTestResult = r.ok ? r.data : { ok: false, ...(r.error ? { error: r.error } : {}), tools: [] };
		setTest(result);
		if (!result.ok && result.authError === "credentials") focusCredentials();
		return result;
	};
	const applyParsed = (parsed: ParsedServer, skipped: readonly string[] = []) => {
		setState(editorFromParsed(parsed));
		setNotes([...parsed.notes, ...skipped.map((s) => `Skipped: ${s}`)]);
		setChoices(null);
		setPasteOpen(false);
		setTest(undefined);
		setFailed(false);
		setError(null);
		focus(parsed.transport === "http" && !parsed.oauth && !Object.keys(parsed.headers).length ? "token" : "name");
	};
	return (
		<form
			className="ep-editor"
			data-testid="mcp-editor"
			noValidate
			onSubmit={async (e) => {
				e.preventDefault();
				setError(null);
				if (!check()) return;
				setBusy(true);
				try {
					// A new server is tested first; a failure keeps the form (the next Add saves anyway). An install is
					// tested by the server after it installs, and an OAuth server cannot be tested before someone signs in.
					if (!server && !failed && !fromSource && !oauth) {
						const result = await runTest();
						if (!result.ok) {
							setFailed(true);
							return;
						}
					}
					const r = await ctl.mcpSave(editorToDraft(state, server?.name));
					if (r.ok) onDone();
					else setError(r.error ?? "failed");
				} finally {
					setBusy(false);
				}
			}}
		>
			{!server && (
				<div className="mcp-paste">
					<div className="mcp-paste-head">
						<button type="button" className="btn btn-small" aria-expanded={pasteOpen} onClick={() => setPasteOpen((v) => !v)} data-testid="mcp-paste-toggle">
							Paste config
						</button>
						<span className="dim small">JSON from Claude Desktop, Cursor or VS Code, a <code>claude mcp add …</code> line, or a URL</span>
					</div>
					{pasteOpen && (
						<>
							<textarea
								id={`${formId}-paste`}
								aria-label="Config to paste"
								value={pasteText}
								onChange={(e) => setPasteText(e.target.value)}
								rows={5}
								spellCheck={false}
								autoComplete="off"
								autoCapitalize="off"
								autoCorrect="off"
								placeholder={'{"mcpServers": {"name": {"url": "https://…/mcp", "headers": {"Authorization": "Bearer …"}}}}'}
								data-testid="mcp-paste-text"
							/>
							<div>
								<button
									type="button"
									className="btn btn-small"
									onClick={() => {
										const r = parsePastedConfig(pasteText);
										if (!r.ok) {
											setPasteError(r.error);
											return;
										}
										// The pasted text may hold tokens: it goes as soon as it is read.
										setPasteText("");
										setPasteError(null);
										if (r.servers.length === 1) applyParsed(r.servers[0]!, r.skipped);
										else {
											setChoices(r.servers);
											setNotes(r.skipped.map((s) => `Skipped: ${s}`));
										}
									}}
									data-testid="mcp-paste-apply"
								>
									Fill form
								</button>
							</div>
						</>
					)}
					{pasteError && (
						<p role="alert" className="ep-error" data-testid="mcp-paste-error">
							{pasteError}
						</p>
					)}
					{choices && (
						<div className="mcp-paste-picks" role="group" aria-label="Pick a server" data-testid="mcp-paste-picks">
							<span className="dim small">The config has {choices.length} servers — pick one:</span>
							{choices.map((c, i) => (
								<button key={`${c.name}-${i}`} type="button" className="btn btn-small btn-ghost mcp-paste-pick" onClick={() => applyParsed(c)} data-testid={`mcp-paste-pick-${i}`}>
									<span>{c.name || "(unnamed)"}</span> <span className="dim">{describeParsed(c)}</span>
								</button>
							))}
						</div>
					)}
				</div>
			)}
			{notes.length > 0 && (
				<ul className="mcp-notes amber" data-testid="mcp-paste-notes">
					{notes.map((n) => (
						<li key={n}>{n}</li>
					))}
				</ul>
			)}
			<div className="ep-grid">
				<label className="ep-field" htmlFor={`${formId}-transport`}>
					Transport
				</label>
				<select id={`${formId}-transport`} value={state.transport} onChange={(e) => set({ transport: e.target.value as "http" | "stdio" })} data-testid="mcp-transport">
					<option value="http">HTTP (streamable)</option>
					<option value="stdio">stdio (a program on this machine)</option>
				</select>
				{http ? (
					<>
						<label className="ep-field" htmlFor={`${formId}-url`}>
							URL
						</label>
						<input
							id={`${formId}-url`}
							type="text"
							inputMode="url"
							value={state.url}
							onChange={(e) => {
								const url = e.target.value;
								set({ url, ...(state.nameAuto || state.name.trim() === "" ? { name: nameFromUrl(url), nameAuto: true } : {}) });
							}}
							placeholder="https://inventory.example/mcp"
							autoComplete="off"
							autoCapitalize="off"
							spellCheck={false}
							data-testid="mcp-url"
						/>
					</>
				) : (
					<>
						<label className="ep-field" htmlFor={`${formId}-program`}>
							From
						</label>
						<select id={`${formId}-program`} value={state.program} onChange={(e) => set({ program: e.target.value === "source" ? "source" : "command" })} data-testid="mcp-program">
							<option value="command">a command on this machine</option>
							<option value="source">a package (npm, PyPI or git)</option>
						</select>
						{fromSource ? (
							<SourceFields
								formId={formId}
								state={state}
								set={(patch) => set({ ...patch, ...(patch.source !== undefined && (state.nameAuto || state.name.trim() === "") ? { name: nameFromSource(patch.source), nameAuto: true } : {}) })}
							/>
						) : (
							<>
								<label className="ep-field" htmlFor={`${formId}-command`}>
									Command
								</label>
								<input id={`${formId}-command`} type="text" value={state.command} onChange={(e) => set({ command: e.target.value })} placeholder="npx" autoComplete="off" autoCapitalize="off" spellCheck={false} data-testid="mcp-command" />
								<label className="ep-field" htmlFor={`${formId}-args`}>
									Arguments
								</label>
								<input id={`${formId}-args`} type="text" value={state.args} onChange={(e) => set({ args: e.target.value })} placeholder="space-separated" autoComplete="off" autoCapitalize="off" spellCheck={false} data-testid="mcp-args" />
							</>
						)}
					</>
				)}
				<label className="ep-field" htmlFor={`${formId}-name`}>
					Name
				</label>
				<input
					id={`${formId}-name`}
					type="text"
					value={state.name}
					onChange={(e) => set({ name: e.target.value, nameAuto: e.target.value.trim() === "" })}
					placeholder={http ? "filled from the URL" : fromSource ? "filled from the package" : "cmdb"}
					autoComplete="off"
					autoCapitalize="off"
					spellCheck={false}
					data-testid="mcp-name"
				/>
				{http && (
					<>
						<label className="ep-field" htmlFor={`${formId}-auth`}>
							Auth
						</label>
						<select id={`${formId}-auth`} value={state.auth} onChange={(e) => set({ auth: e.target.value as AuthMode })} data-testid="mcp-auth">
							{(["none", "bearer", "custom", "oauth"] as const).map((m) => (
								<option key={m} value={m}>
									{AUTH_LABELS[m]}
								</option>
							))}
						</select>
						{state.auth === "bearer" && (
							<>
								<label className="ep-field" htmlFor={`${formId}-token`}>
									Token
								</label>
								<input
									id={`${formId}-token`}
									type="password"
									value={state.token}
									onChange={(e) => set({ token: e.target.value })}
									placeholder={hasStoredAuthorization(state) ? "set •••• (type to replace)" : "paste the token — empty if none"}
									autoComplete="new-password"
									autoCapitalize="off"
									spellCheck={false}
									data-testid="mcp-token"
								/>
							</>
						)}
						{oauth && <OAuthFields formId={formId} state={state} set={set} />}
					</>
				)}
				<label className="ep-field" htmlFor={`${formId}-trust`}>
					Tool trust
				</label>
				<select id={`${formId}-trust`} value={state.trust} onChange={(e) => set({ trust: e.target.value as McpTrustMode })} data-testid="mcp-edit-trust">
					{TRUST_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
				</select>
			</div>
			{fromSource && <SourceWarning />}
			{oauth && <OAuthHint />}
			{http && state.auth === "bearer" && (
				<p className="mcp-hint dim">
					Sent as <code>Authorization: Bearer &lt;token&gt;</code> (a pasted "Bearer …" is fine). Write-only: stored in the settings database (an owner-only file) and redacted; never shown again.
				</p>
			)}
			{(!http || state.auth === "custom") && (
				<div className="mcp-pairs">
					<div className="dim small">{http ? "Headers" : "Environment"} — values are write-only (stored in the settings database, redacted); leave a stored one empty to keep it</div>
					{pairs.map((p, i) => (
						<div key={i} className="mcp-pair">
							<input
								id={`${formId}-pair-name-${i}`}
								type="text"
								aria-label={`${http ? "Header" : "Variable"} ${i + 1} name`}
								value={p.name}
								disabled={p.stored}
								onChange={(e) => setPairs(pairs.map((q, j) => (j === i ? { ...q, name: e.target.value } : q)))}
								placeholder={http ? "Header name, e.g. X-Api-Key" : "API_TOKEN"}
								autoComplete="off"
								autoCapitalize="off"
								spellCheck={false}
								data-testid={`mcp-pair-name-${i}`}
							/>
							<input
								id={`${formId}-pair-value-${i}`}
								type="password"
								aria-label={`${http ? "Header" : "Variable"} ${i + 1} value`}
								value={p.value}
								onChange={(e) => setPairs(pairs.map((q, j) => (j === i ? { ...q, value: e.target.value } : q)))}
								placeholder={p.stored ? "set •••• (type to replace)" : "value"}
								autoComplete="new-password"
								autoCapitalize="off"
								spellCheck={false}
								data-testid={`mcp-pair-value-${i}`}
							/>
							<button type="button" className="btn btn-small btn-ghost" onClick={() => setPairs(p.stored ? pairs.map((q, j) => (j === i ? { ...q, removed: !q.removed } : q)) : pairs.filter((_, j) => j !== i))}>
								{p.removed ? "Keep" : "Remove"}
							</button>
						</div>
					))}
					<button type="button" className="btn btn-small mcp-pair-add" onClick={() => setPairs([...pairs, { name: "", value: "", stored: false }])} data-testid="mcp-pair-add">
						+ {http ? "header" : "variable"}
					</button>
					{!http && <EnvChips names={suggestions} onAdd={(name) => setPairs([...pairs, { name, value: "", stored: false }])} />}
					{fromSource && !server && <p className="dim small">If the program needs a key to start, add it here before you install.</p>}
				</div>
			)}
			<label className="ep-check">
				<input type="checkbox" checked={state.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> Enabled
			</label>
			<div className="ep-actions">
				<button type="submit" className="btn btn-small btn-primary" disabled={busy} data-testid="mcp-save">
					{server ? (busy && fromSource ? "Installing…" : "Save") : busy && fromSource ? "Installing…" : busy && test === "busy" ? "Testing…" : failed ? "Add anyway" : fromSource ? "Install" : "Add"}
				</button>
				{!fromSource && !oauth && (
					<button
						type="button"
						className="btn btn-small"
						disabled={test === "busy"}
						onClick={() => {
							setError(null);
							if (check()) void runTest();
						}}
						data-testid="mcp-editor-test"
					>
						Test
					</button>
				)}
				<button type="button" className="btn btn-small btn-ghost" onClick={onDone} disabled={busy && fromSource}>
					Cancel
				</button>
			</div>
			{busy && fromSource && (
				<p className="dim small" role="status" data-testid="mcp-install-progress">
					Installing {state.source.trim()}: {INSTALL_PHASE_LABELS[phase ?? "queued"]}… this can take a few minutes.
				</p>
			)}
			{error && (
				<p role="alert" className="ep-error" data-testid="mcp-editor-error">
					{error}
				</p>
			)}
			{test !== undefined && <McpTestView result={test} onSwitchToOAuth={() => { set({ auth: "oauth" }); setTest(undefined); }} />}
			{!server && failed && test !== undefined && test !== "busy" && !test.ok && (
				<p className="dim small" data-testid="mcp-add-anyway-note">
					Not added. Fix it and press Add, or press Add anyway to save it as is (it keeps retrying).
				</p>
			)}
		</form>
	);
}
