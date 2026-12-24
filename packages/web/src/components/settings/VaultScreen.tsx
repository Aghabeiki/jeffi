/**
 * Settings → Vault. Same sheet as Settings → Models / MCP servers: Status (on/off, Bitwarden CLI, account, locked or
 * unlocked), Server (bitwarden.com, bitwarden.eu or self-hosted), Log in (email + master password + two-step code, like
 * `bw login`, or a personal API key) / Log out, Unlock /
 * Lock now, and Policy (folders the agent may see, idle auto-lock, SSH key lifetime). *
 * Secrets: the API key (client_id + client_secret), the master password and two-step codes live only in this component's state while
 * typed, are sent once and cleared right after sending (success or not), and are dropped when the screen closes. Never
 * stored, never put in a URL, never logged.
 */
import type { VaultServerKind, VaultSettingsView } from "@jeffi/shared/protocol";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useAppState, useController, useServerNow } from "../../hooks.ts";
import { formatCountdown } from "../../lib/format.ts";
import { OfflineNote } from "./SettingsSheet.tsx";
import { Pane } from "./Pane.tsx";
import { LoadState, Section, useSectionLoad } from "./owner-ui.tsx";
import "./settings.css";
import "./vault.css";
import { accountLine, loggedIn, SERVER_LABELS, sameServer, serverChoice, vaultViewOf } from "./vault-lib.ts";
import { AccountSection } from "./VaultLogin.tsx";
import { PolicySection } from "./VaultPolicySection.tsx";
import { Row, useAction } from "./vault-ui.tsx";

export function VaultScreen() {
	const stored = useAppState((s) => s.settingsViews.vault);
	const view = useMemo(() => vaultViewOf(stored), [stored]);
	const connected = useAppState((s) => s.conn.phase === "connected");
	const load = useSectionLoad("vault", view !== undefined, connected);

	return (
		<Pane testId="vault-screen">
			<div className="settings-main">
				<OfflineNote connected={connected} stale />
				{!view ? (
					<LoadState what="the vault settings" error={load.error} onRetry={load.retry} />
				) : (
					<>
						<StatusSection view={view} />
						<ServerSection view={view} />
						<AccountSection view={view} />
						{view.enabled && <UnlockSection view={view} />}
						<PolicySection view={view} />
						<p className="settings-nav-note">
							Only you can change the vault, here; the agent has no tool for it and never sees secret values. Changes apply to the next message, no restart. The vault always starts locked after Jeffi restarts.
						</p>
					</>
				)}
			</div>
		</Pane>
	);
}

// ------------------------------------------------------------------ status

function StatusSection({ view }: { view: VaultSettingsView }) {
	const ctl = useController();
	const vault = useAppState((s) => s.vault);
	const now = useServerNow(1000, vault?.state === "unlocked");
	const { busy, error, run } = useAction();
	const state = vault?.state ?? (view.enabled ? "locked" : "absent");
	return (
		<Section id="sec-vault-status" title="Status">
			<ul className="provs">
				<Row label="Vault" testId="vault-enabled-row">
					<span className={view.enabled ? "green" : "dim"} data-testid="vault-enabled">
						{view.enabled ? "On" : "Off"}
					</span>
					{(
						<span className="prov-actions">
							<button
								type="button"
								className={`btn btn-small${view.enabled ? "" : " btn-amber"}`}
								disabled={busy !== null}
								onClick={() => void run("toggle", () => ctl.vaultSettingsSave({ enabled: !view.enabled }))}
							>
								{busy === "toggle" ? "Saving…" : view.enabled ? "Turn off" : "Turn on"}
							</button>
						</span>
					)}
				</Row>
				<Row label="Bitwarden CLI" testId="vault-bw-row">
					{view.bw.installed ? <span className="green">Installed{view.bw.version ? ` (${view.bw.version})` : ""}</span> : <span className="red">Not found where Jeffi runs</span>}
				</Row>
				<Row label="Account" testId="vault-account-row">
					<span className={loggedIn(view) ? "green" : "dim"} data-testid="vault-account">
						{accountLine(view)}
					</span>
				</Row>
				{view.enabled && (
					<Row label="State" testId="vault-state-row">
						<span className={state === "unlocked" ? "green" : "amber"} data-testid="vault-state">
							{state === "unlocked" ? "Unlocked" : "Locked"}
						</span>
						{state === "unlocked" && vault?.lockAt !== undefined && <span className="dim">auto-locks in {formatCountdown(vault.lockAt - now)}</span>}
					</Row>
				)}
			</ul>
			{!view.enabled && (
				<p className="settings-hint">
					Off: the agent has no vault tools and tells you the vault is not set up when a task needs a secret.
				</p>
			)}
			{!view.bw.installed && <p className="ep-error vault-flat">The Bitwarden CLI (bw) is not installed where Jeffi runs. The Jeffi image ships it; on bare metal install it (npm install -g @bitwarden/cli) (it must be `bw` on PATH).</p>}
			{error && (
				<p className="ep-error vault-flat" role="alert">
					{error}
				</p>
			)}
		</Section>
	);
}

// ------------------------------------------------------------------ server

function ServerSection({ view }: { view: VaultSettingsView }) {
	const ctl = useController();
	const id = useId();
	// Only the owner's unsaved edits are held; an untouched form reads the view (a change from another tab or a settings import shows at once).
	const [edits, setEdits] = useState<{ kind: VaultServerKind; url: string } | null>(null);
	const kind = edits?.kind ?? view.server.kind;
	const url = edits?.url ?? view.server.url ?? "";
	const setKind = (next: VaultServerKind) => setEdits({ kind: next, url });
	const setUrl = (next: string) => setEdits({ kind, url: next });
	const { busy, error, setError, run } = useAction();
	const locked = loggedIn(view);
	const choice = serverChoice(kind, url);
	const dirty = !choice.ok || !sameServer(choice.server, view.server);
	const save = () => {
		if (!choice.ok) return setError(choice.error);
		void run("server", () => ctl.vaultSettingsSave({ server: choice.server })).then((ok) => ok && setEdits(null));
	};
	return (
		<Section id="sec-vault-server" title="Server" hint={locked ? "Log out to change the server: Bitwarden only switches servers while logged out." : "Which Bitwarden server bw logs in to. Use self-hosted for Vaultwarden."}>
			<fieldset className="vault-servers" disabled={locked || busy !== null} aria-label="Bitwarden server">
				{(Object.keys(SERVER_LABELS) as VaultServerKind[]).map((k) => (
					<label key={k} className="vault-radio">
						<input type="radio" name={`${id}-server`} value={k} checked={kind === k} onChange={() => setKind(k)} />
						<span>{SERVER_LABELS[k]}</span>
					</label>
				))}
				{kind === "custom" && (
					<input
						type="text"
						aria-label="Server URL"
						placeholder="https://vault.example.com"
						autoComplete="off"
						spellCheck={false}
						inputMode="url"
						value={url}
						onChange={(e) => setUrl(e.target.value)}
						onKeyDown={(e) => e.key === "Enter" && save()}
					/>
				)}
			</fieldset>
			{!locked && dirty && (
				<div className="vault-actions">
					<button type="button" className="btn btn-small" disabled={busy !== null} onClick={save}>
						{busy === "server" ? "Saving…" : "Save server"}
					</button>
				</div>
			)}
			{view.account.serverUrl && <p className="settings-hint">bw is set to {view.account.serverUrl}</p>}
			{error && (
				<p className="ep-error vault-flat" role="alert">
					{error}
				</p>
			)}
		</Section>
	);
}

// ------------------------------------------------------------------ unlock / lock

function UnlockSection({ view }: { view: VaultSettingsView }) {
	const ctl = useController();
	const vault = useAppState((s) => s.vault);
	const [password, setPassword] = useState("");
	const { busy, error, run } = useAction();
	const inputRef = useRef<HTMLInputElement>(null);
	useEffect(() => () => setPassword(""), []);
	const unlocked = vault?.state === "unlocked";
	if (!loggedIn(view) && !unlocked) return null;
	const submit = async () => {
		if (password === "") return;
		const secret = password;
		setPassword("");
		const ok = await run("unlock", () => ctl.unlockVault(secret));
		if (!ok) requestAnimationFrame(() => inputRef.current?.focus());
	};
	return (
		<Section id="sec-vault-unlock" title={unlocked ? "Lock" : "Unlock"} hint={unlocked ? `The agent can use the vault (approved per use) until it locks: after ${view.idleMinutes} min without vault use, on Lock now, or when Jeffi restarts.` : "Locked: the agent cannot use any secret. Your master password is used once to unlock and never stored."}>
			{unlocked ? (
				<div className="vault-actions">
					<button type="button" className="btn btn-small btn-amber" disabled={busy !== null} onClick={() => void run("lock", () => ctl.lockVault())}>
						{busy === "lock" ? "Locking…" : "Lock now"}
					</button>
				</div>
			) : (
				<form
					className="key-editor"
					onSubmit={(e) => {
						e.preventDefault();
						void submit();
					}}
				>
					<input ref={inputRef} type="password" autoComplete="current-password" aria-label="Bitwarden master password" placeholder="Master password" value={password} onChange={(e) => setPassword(e.target.value)} disabled={busy !== null} />
					<button type="submit" className="btn btn-small" disabled={busy !== null || password === ""}>
						{busy === "unlock" ? "Unlocking…" : "Unlock"}
					</button>
				</form>
			)}
			{(error ?? (unlocked ? undefined : vault?.lastError)) && (
				<p className="ep-error vault-flat" role="alert">
					{error ?? vault?.lastError}
				</p>
			)}
		</Section>
	);
}

