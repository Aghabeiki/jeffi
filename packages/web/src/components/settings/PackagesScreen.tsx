/**
 * Settings → Packages: install Pi packages from npm or git, switch them on and off, update and remove them. A package
 * brings Agent Skills (read with `skill_read`), model providers (they show in Settings → Models) and tools (deferred
 * behind `tool_search`, gated by policy like any other tool).
 */
import type { InstalledPackageInfo, Json } from "@jeffi/shared/protocol";
import { useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import type { AckResult } from "../../state/client.ts";
import { Loaded, Section } from "./owner-ui.tsx";
import { INSTALL_PHASE_LABELS } from "./mcp-lib.ts";
import { mcpServerFromPackage, packageContributions, packageOffersMcp, type PackagesSettings, packageStatus, togglePackageValues, validatePackageSource } from "./packages-lib.ts";
import { Field, SettingsSheet } from "./SettingsSheet.tsx";
import "./owner.css";
import "./settings.css";
import "./mcp.css";

const DOT = { ok: "connected", warn: "untrusted", off: "idle" } as const;

export function PackagesScreen() {
	const connected = useAppState((s) => s.conn.phase === "connected");
	const view = useAppState((s) => s.settingsViews.packages) as PackagesSettings | undefined;
	return (
		<SettingsSheet testId="packages-screen" offline={!connected}>
			<Loaded section="packages" what="the Packages" view={view?.meta === undefined ? undefined : view}>{(v) => <PackagesBody view={v} connected={connected} />}</Loaded>
		</SettingsSheet>
	);
}

function PackagesBody({ view, connected }: { view: PackagesSettings; connected: boolean }) {
	const ctl = useController();
	const [source, setSource] = useState("");
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<{ ok: boolean; text: string } | undefined>(undefined);
	const problem = source.trim() === "" ? undefined : validatePackageSource(source);
	const install = () => {
		const s = source.trim();
		setBusy(true);
		setStatus(undefined);
		void ctl.packageInstall(s).then((r) => {
			setBusy(false);
			if (r.ok) {
				setSource("");
				setStatus({ ok: true, text: `Installed ${s}.` });
			} else setStatus({ ok: false, text: r.error });
		});
	};
	const packages = view.meta?.packages ?? [];
	return (
		<>
			<Section
				title="Install"
				testId="packages-install"
				hint={
					<>
						A package can bring Agent Skills (each <code>SKILL.md</code>, read with <code>skill_read</code>) and Pi extensions: <code>registerProvider</code> adds a model provider to Settings → Models, <code>registerTool</code> adds a tool that stays deferred behind <code>tool_search</code> and is gated by policy. CLI-backed providers such as <code>pi-claude-code</code> use the <code>claude</code> CLI with its config in <code>{view.meta?.claudeConfigDir}</code> (<code>CLAUDE_CONFIG_DIR</code>): log in there once.
					</>
				}
			>
				<Field label="Source" hint="npm:<package>[@version], git:<host>/<path>[@ref] or an https:// git repository" error={problem} id="package-source">
					<input
						id="package-source"
						type="text"
						value={source}
						onChange={(e) => setSource(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !busy && source.trim() !== "" && problem === undefined) install();
						}}
						spellCheck={false}
						autoComplete="off"
						placeholder="npm:pkg or git:github.com/owner/repo"
						data-testid="package-source-input"
					/>
				</Field>
				<div className="owner-actions">
					<button type="button" className="btn btn-primary" disabled={!connected || busy || source.trim() === "" || problem !== undefined} onClick={install} data-testid="package-install-btn">
						{busy ? "Installing…" : "Install"}
					</button>
					<button type="button" className="btn" onClick={() => ctl.settingsOpen("terminal")} data-testid="packages-open-terminal">
						Open runtime terminal
					</button>
				</div>
				{status && (
					<p className={`small ${status.ok ? "green" : "red"}`} role={status.ok ? "status" : "alert"} data-testid="package-install-status">
						{status.ok ? "✓" : "✗"} {status.text}
					</p>
				)}
			</Section>
			<Section title="Installed" testId="packages-installed">
				{packages.length === 0 ? (
					<p className="settings-empty dim">No packages installed.</p>
				) : (
					<ul className="provs">
						{packages.map((pkg) => (
							<PackageRow key={pkg.id} pkg={pkg} connected={connected} toggle={() => ctl.saveSettings("packages", view.revision, { values: togglePackageValues(view.values, pkg.id, !pkg.enabled) as unknown as Json })} />
						))}
					</ul>
				)}
			</Section>
		</>
	);
}

function PackageRow({ pkg, connected, toggle }: { pkg: InstalledPackageInfo; connected: boolean; toggle: () => Promise<AckResult> }) {
	const ctl = useController();
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | undefined>(undefined);
	const st = packageStatus(pkg);
	const run = (what: string, fn: () => Promise<AckResult>) => {
		setBusy(what);
		setError(undefined);
		void fn().then((r) => {
			setBusy(null);
			if (!r.ok) setError(r.error);
		});
	};
	const off = !connected || busy !== null;
	const asMcp = mcpServerFromPackage(pkg);
	const phase = useAppState((s) => (busy === "mcp" && asMcp ? s.mcpView?.servers.find((x) => x.name === asMcp.name)?.installPhase : undefined));
	// The package is an MCP server, not a Pi extension: install it as one, then drop the Pi entry that cannot load it.
	const installAsMcp = async () => {
		if (!asMcp) return;
		setBusy("mcp");
		setError(undefined);
		const saved = await ctl.mcpSave(asMcp);
		if (!saved.ok) {
			setBusy(null);
			return setError(saved.error);
		}
		const removed = await ctl.packageRemove(pkg.id);
		setBusy(null);
		if (!removed.ok) setError(`Installed as the MCP server ${asMcp.name}, but removing this package failed: ${removed.error}`);
		ctl.settingsOpen("mcp");
	};
	return (
		<li className="prov" data-testid={`package-${pkg.id}`} data-status={st.label}>
			<div className="prov-line">
				<span className={`dot dot-${DOT[st.dot]}`} role="img" aria-label={st.label} title={st.label} />
				<span className="prov-name">{pkg.name}</span>
				{pkg.version !== undefined && <span className="dim small">v{pkg.version}</span>}
				<span className={`small ${st.dot === "warn" ? "amber" : "dim"}`} data-testid={`package-status-${pkg.id}`}>
					{st.label}
				</span>
				<span className="prov-actions">
					{pkg.providers.some((p) => !p.ready) && (
						<button type="button" className="btn btn-small" onClick={() => ctl.settingsOpen("terminal")} data-testid={`package-terminal-${pkg.id}`}>
							Log in via terminal
						</button>
					)}
					<button type="button" className="btn btn-small btn-ghost" disabled={off} onClick={() => run("toggle", toggle)} data-testid={`package-toggle-${pkg.id}`}>
						{pkg.enabled ? "Disable" : "Enable"}
					</button>
					<button type="button" className="btn btn-small btn-ghost" disabled={off} onClick={() => run("update", () => ctl.packageUpdate(pkg.id))} data-testid={`package-update-${pkg.id}`}>
						{busy === "update" ? "Updating…" : "Update"}
					</button>
					<button type="button" className="btn btn-small btn-ghost" disabled={off} onClick={() => run("remove", () => ctl.packageRemove(pkg.id))} data-testid={`package-remove-${pkg.id}`}>
						{busy === "remove" ? "Removing…" : "Remove"}
					</button>
				</span>
			</div>
			<div className="prov-sub dim">
				<code>{pkg.source}</code>
			</div>
			<div className="prov-sub dim" data-testid={`package-contrib-${pkg.id}`}>
				{packageContributions(pkg)}
			</div>
			{pkg.description && <div className="prov-sub dim small">{pkg.description}</div>}
			{(pkg.skills.length > 0 || pkg.providers.length > 0 || pkg.tools.length > 0) && (
				<ul className="prov-sub small">
					{pkg.skills.length > 0 && <li>Skills: {pkg.skills.join(", ")}</li>}
					{pkg.providers.map((p) => (
						<li key={p.id}>
							Provider {p.name} (<code>{p.id}</code>): <span className={p.ready ? "green" : "amber"}>{p.ready ? "ready" : "CLI not logged in"}</span>
						</li>
					))}
					{pkg.tools.length > 0 && <li>Tools: {pkg.tools.join(", ")}</li>}
				</ul>
			)}
			{pkg.error && (
				<p className="ep-error" role="alert" data-testid={`package-error-${pkg.id}`}>
					{pkg.error}
				</p>
			)}
			{packageOffersMcp(pkg) && (
				<div className="package-mcp" data-testid={`package-mcp-${pkg.id}`}>
					<p className="small">
						This package is an MCP server (it ships <code>{pkg.mcpBin}</code>), not a Pi extension, so it cannot run here as a package. {asMcp ? "Install it as an MCP server instead: it runs as its own program, apart from Jeffi, and this entry is removed." : "Add it in Settings → MCP servers."}
					</p>
					<div className="owner-actions">
						{asMcp ? (
							<button type="button" className="btn btn-small" disabled={off} onClick={() => void installAsMcp()} data-testid={`package-install-mcp-${pkg.id}`}>
								{busy === "mcp" ? "Installing…" : "Install as MCP server"}
							</button>
						) : (
							<button type="button" className="btn btn-small" onClick={() => ctl.settingsOpen("mcp")} data-testid={`package-open-mcp-${pkg.id}`}>
								Open MCP servers
							</button>
						)}
						{busy === "mcp" && (
							<span className="dim small" role="status" data-testid={`package-mcp-progress-${pkg.id}`}>
								Installing {pkg.source}: {INSTALL_PHASE_LABELS[phase ?? "queued"]}…
							</span>
						)}
					</div>
				</div>
			)}
			{error && (
				<p className="ep-error" role="alert">
					{error}
				</p>
			)}
		</li>
	);
}
