/**
 * The vault unlock dialog. The master password lives only in this component's state while the dialog is open: it is
 * sent once in a `vault_unlock` frame, cleared right after sending (success or not), and dropped when the dialog
 * closes. Never stored, never put in a URL, never logged.
 *
 * Opens from the footer, from `/vault`, and by itself when a call is parked waiting for the locked vault.
 */
import { useEffect, useRef, useState } from "react";
import { useAppState, useBackLayer, useController, useModalKeys, useServerNow } from "../hooks.ts";
import { formatCountdown } from "../lib/format.ts";
import { toolLabel } from "../lib/tools.ts";
import { HostBadge } from "./bits.tsx";

export function VaultDialogHost() {
	const ctl = useController();
	const open = useAppState((s) => s.vaultDialog === true);
	const vault = useAppState((s) => s.vault);
	// Auto-open once for every new call that starts waiting while the vault is locked.
	const seen = useRef(new Set<string>());
	useEffect(() => {
		if (!vault || vault.state !== "locked") return;
		const fresh = vault.waiting.filter((w) => !seen.current.has(w.id));
		for (const w of vault.waiting) seen.current.add(w.id);
		if (fresh.length > 0) ctl.vaultDialog(true);
	}, [vault, ctl]);
	// Close by itself once unlocked.
	useEffect(() => {
		if (open && vault?.state === "unlocked") ctl.vaultDialog(false);
	}, [open, vault?.state, ctl]);
	if (!open || !vault || vault.state === "absent") return null;
	return <VaultDialog onClose={() => ctl.vaultDialog(false)} />;
}

function VaultDialog({ onClose }: { onClose: () => void }) {
	const ctl = useController();
	const vault = useAppState((s) => s.vault)!;
	const now = useServerNow(1000);
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const boxRef = useRef<HTMLDivElement>(null);

	// Focus trap, Escape and focus back on close (useModalKeys), the phone's Back button (useBackLayer); the password never outlives the dialog.
	useBackLayer(true, onClose, 60);
	useModalKeys(boxRef, onClose);
	useEffect(() => {
		const frame = requestAnimationFrame(() => inputRef.current?.focus());
		return () => {
			cancelAnimationFrame(frame);
			setPassword("");
		};
	}, []);

	const submit = async () => {
		if (busy || password === "") return;
		const secret = password;
		setPassword("");
		setBusy(true);
		setError(null);
		const r = await ctl.unlockVault(secret);
		setBusy(false);
		if (!r.ok) {
			setError(r.error === "offline" ? "Not connected — try again when the connection is back." : r.error);
			requestAnimationFrame(() => inputRef.current?.focus());
		}
	};

	const unlocked = vault.state === "unlocked";
	return (
		<div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
			<div className="dialog vault-dialog" role="dialog" aria-modal="true" aria-label="Vault" tabIndex={-1} ref={boxRef}>
				<div className="dialog-head">
					<h2>{unlocked ? "Vault unlocked" : "Unlock the vault"}</h2>
					<button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
						✕
					</button>
				</div>
				<div className="dialog-body">
					{vault.waiting.length > 0 && (
						<>
							<p>
								{vault.waiting.length === 1 ? "A call is" : `${vault.waiting.length} calls are`} waiting for the vault:
							</p>
							<ul className="vault-waits">
								{vault.waiting.map((w) => (
									<li key={w.id}>
										<b>{toolLabel(w.tool)}</b> {w.host && <HostBadge name={w.host} />} <code className="vault-wait-sum">{w.summary}</code>{" "}
										<span className="dim small">gives up in {formatCountdown(w.expiresAt - now)}</span>
									</li>
								))}
							</ul>
						</>
					)}
					{unlocked ? (
						<>
							<p className="dim">The agent can use items in: {vault.folders.join(", ")}.{vault.lockAt ? ` Locks by itself in ${formatCountdown(vault.lockAt - now)} of no use.` : ""}</p>
							<div className="vault-actions">
								<button
									type="button"
									className="btn btn-deny"
									onClick={async () => {
										await ctl.lockVault();
										onClose();
									}}
								>
									Lock now
								</button>
							</div>
						</>
					) : (
						<form
							className="vault-form"
							onSubmit={(e) => {
								e.preventDefault();
								void submit();
							}}
						>
							<label htmlFor="vault-password">Bitwarden master password</label>
							<input
								id="vault-password"
								ref={inputRef}
								type="password"
								autoComplete="off"
								spellCheck={false}
								value={password}
								onChange={(e) => setPassword(e.target.value)}
								disabled={busy}
								aria-describedby="vault-help"
							/>
							<button type="submit" className="btn" disabled={busy || password === ""}>
								{busy ? "Unlocking…" : "Unlock"}
							</button>
							<p id="vault-help" className="dim small">
								Sent once to Jeffi over this connection and used to unlock <code>bw serve</code>; never stored. The vault locks again after
								idle time and whenever Jeffi restarts. The agent sees only the vault {vault.folders.length === 1 ? "folder" : "folders"}{" "}
								{vault.folders.map((f, i) => (
									<span key={f}>
										{i > 0 && ", "}
										<code>{f}</code>
									</span>
								))}
								.
							</p>
							{error && (
								<div className="approval-error" role="alert">
									{error}
								</div>
							)}
						</form>
					)}
				</div>
			</div>
		</div>
	);
}
