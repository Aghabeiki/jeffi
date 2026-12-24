/** Parts of the MCP server editor (McpEditor.tsx): installing from a package source, OAuth settings, and suggested variables. */
import type { EditorState } from "./mcp-lib.ts";
import "./mcp.css";

type Setter = (patch: Partial<EditorState>) => void;

/** stdio "install from a package": the source, the executable, the Python build switch and a short warning. */
export function SourceFields({ formId, state, set }: { formId: string; state: EditorState; set: Setter }) {
	const trimmed = state.source.trim();
	const python = trimmed.startsWith("pypi:") || trimmed.startsWith("git:") || trimmed.startsWith("https://");
	return (
		<>
			<label className="ep-field" htmlFor={`${formId}-source`}>
				Package
			</label>
			<input
				id={`${formId}-source`}
				type="text"
				value={state.source}
				onChange={(e) => {
					const source = e.target.value;
					set({ source });
				}}
				placeholder="npm:pkg, pypi:pkg, git:host/o/repo"
				autoComplete="off"
				autoCapitalize="off"
				spellCheck={false}
				data-testid="mcp-source"
			/>
			<label className="ep-field" htmlFor={`${formId}-bin`}>
				Program
			</label>
			<input id={`${formId}-bin`} type="text" value={state.bin} onChange={(e) => set({ bin: e.target.value })} placeholder="optional (if package has several)" autoComplete="off" autoCapitalize="off" spellCheck={false} data-testid="mcp-bin" />
			{python && (
				<label className="ep-check mcp-allow-build">
					<input type="checkbox" checked={state.allowBuild} onChange={(e) => set({ allowBuild: e.target.checked })} data-testid="mcp-allow-build" /> Allow Python build scripts
					<span className="dim small"> Only when the install fails for lack of a ready-made build: the package then runs its own build code here.</span>
				</label>
			)}
		</>
	);
}

export function SourceWarning() {
	return (
		<p className="mcp-hint dim" data-testid="mcp-source-warning">
			Installing downloads the package and runs its code on this machine. Install packages you trust.
		</p>
	);
}

/** OAuth: each person signs in with their own account; every field is optional. */
export function OAuthFields({ formId, state, set }: { formId: string; state: EditorState; set: Setter }) {
	const secretStored = state.oauthSecretStored && !state.oauthClearSecret;
	return (
		<>
			<label className="ep-field" htmlFor={`${formId}-oauth-client-id`}>
				Client ID
			</label>
			<input id={`${formId}-oauth-client-id`} type="text" value={state.oauthClientId} onChange={(e) => set({ oauthClientId: e.target.value })} placeholder="optional (auto-registered)" autoComplete="off" autoCapitalize="off" spellCheck={false} data-testid="mcp-oauth-client-id" />
			<label className="ep-field" htmlFor={`${formId}-oauth-client-secret`}>
				Client secret
			</label>
			<div className="mcp-oauth-secret">
				<input
					id={`${formId}-oauth-client-secret`}
					type="password"
					value={state.oauthClientSecret}
					onChange={(e) => set({ oauthClientSecret: e.target.value, oauthClearSecret: false })}
					placeholder={secretStored ? "set •••• (type to replace)" : "optional"}
					autoComplete="new-password"
					autoCapitalize="off"
					spellCheck={false}
					data-testid="mcp-oauth-client-secret"
				/>
				{state.oauthSecretStored && (
					<button type="button" className="link-btn link-quiet" onClick={() => set({ oauthClearSecret: !state.oauthClearSecret, oauthClientSecret: "" })} data-testid="mcp-oauth-clear-secret">
						{state.oauthClearSecret ? "Keep the saved secret" : "Remove the saved secret"}
					</button>
				)}
			</div>
			<label className="ep-field" htmlFor={`${formId}-oauth-scope`}>
				Scopes
			</label>
			<input id={`${formId}-oauth-scope`} type="text" value={state.oauthScope} onChange={(e) => set({ oauthScope: e.target.value })} placeholder="optional, space-separated" autoComplete="off" autoCapitalize="off" spellCheck={false} data-testid="mcp-oauth-scope" />
			<label className="ep-field" htmlFor={`${formId}-oauth-metadata`}>
				Metadata URL
			</label>
			<input
				id={`${formId}-oauth-metadata`}
				type="text"
				inputMode="url"
				value={state.oauthMetadataUrl}
				onChange={(e) => set({ oauthMetadataUrl: e.target.value })}
				placeholder="optional: metadata URL"
				autoComplete="off"
				autoCapitalize="off"
				spellCheck={false}
				data-testid="mcp-oauth-metadata"
			/>
		</>
	);
}

export function OAuthHint() {
	return (
		<p className="mcp-hint dim" data-testid="mcp-oauth-hint">
			Each person signs in with their own account, under Settings → Account → Connected services (or from the button the agent shows in chat). Nothing is stored for someone who has not signed in. The client secret is write-only.
		</p>
	);
}

/** Variables the installed package asks for: one tap adds a (secret) row for it. */
export function EnvChips({ names, onAdd }: { names: readonly string[]; onAdd: (name: string) => void }) {
	if (names.length === 0) return null;
	return (
		<div className="mcp-chips" data-testid="mcp-env-chips">
			<span className="dim small">The package mentions:</span>
			{names.map((n) => (
				<button key={n} type="button" className="btn btn-small btn-ghost mcp-chip" onClick={() => onAdd(n)} data-testid={`mcp-env-chip-${n}`}>
					+ {n}
				</button>
			))}
		</div>
	);
}
