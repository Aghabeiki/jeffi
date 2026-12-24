/** What a saved MCP server's row says beyond its name: the install (source, version, progress, "not installed", Update), its config folder, and OAuth sign-in. */
import type { McpServerView } from "@jeffi/shared/protocol";
import { INSTALL_PHASE_LABELS } from "./mcp-lib.ts";
import "./mcp.css";

export function McpServerNotes({ server, admin, busy, onReinstall, onTerminal }: { server: McpServerView; admin: boolean; busy: boolean; onReinstall: () => void; onTerminal: () => void }) {
	const signedIn = server.oauth?.signedIn;
	const configDir = server.transport === "stdio" && server.origin === "ui" ? (server.configDir ?? `mcp/config/${server.name}`) : undefined;
	const updating = busy || Boolean(server.installPhase);
	return (
		<>
			{server.installPhase && (
				<div className="prov-sub dim" role="status" data-testid={`mcp-install-${server.name}`}>
					Installing {server.source?.source ?? ""}: {INSTALL_PHASE_LABELS[server.installPhase]}…
				</div>
			)}
			{server.notInstalled && !server.installPhase && (
				<div className="prov-sub prov-sub-row amber" data-testid={`mcp-not-installed-${server.name}`}>
					<span>Not installed on this machine (the settings came from an import).</span>
					{server.origin === "ui" && (
						<button type="button" className="btn btn-small" disabled={updating} onClick={onReinstall} data-testid={`mcp-reinstall-${server.name}`}>
							Install it
						</button>
					)}
				</div>
			)}
			{server.source && !server.notInstalled && (
				<div className="prov-sub prov-sub-row dim" data-testid={`mcp-source-${server.name}`}>
					<span>
						Installed from <code>{server.source.source}</code>
						{server.installed?.version ? ` · v${server.installed.version}` : ""}
						{server.source.bin ? ` · runs ${server.source.bin}` : ""}
					</span>
					{server.origin === "ui" && (
						<button type="button" className="btn btn-small btn-ghost" disabled={updating} onClick={onReinstall} data-testid={`mcp-update-${server.name}`}>
							Update
						</button>
					)}
				</div>
			)}
			{configDir && (
				<div className="prov-sub prov-sub-row dim" data-testid={`mcp-config-dir-${server.name}`}>
					<span>
						Its own config folder: <code>{configDir}</code>
					</span>
					{admin && (
						<button type="button" className="link-btn small" onClick={onTerminal} data-testid={`mcp-terminal-${server.name}`}>
							Open runtime terminal
						</button>
					)}
				</div>
			)}
			{server.auth === "oauth" && (
				<div className="prov-sub dim" data-testid={`mcp-oauth-${server.name}`}>
					Each person signs in with their own account
					{signedIn !== undefined ? ` · ${signedIn} signed in` : ""}.
					{server.status === "needs_auth" && " Nobody has signed in yet, so its tools are not known."}
				</div>
			)}
		</>
	);
}
