/** Settings → Vault → Policy: the folders the agent may see, idle auto-lock, SSH key lifetime. */
import type { VaultSettingsView } from "@jeffi/shared/protocol";
import { useEffect, useState } from "react";
import { useController } from "../../hooks.ts";
import { Section } from "./owner-ui.tsx";
import { missingFolders, noFolders, pickableFolders, type PolicyDraft, policyDirty, policyDraft, policyPatch } from "./vault-lib.ts";
import { useAction } from "./vault-ui.tsx";

export function PolicySection({ view }: { view: VaultSettingsView }) {
	const ctl = useController();
	// Only the owner's unsaved edits are held; an untouched form reads the view, so a change from elsewhere (another tab) shows at once.
	const [edits, setEdits] = useState<PolicyDraft | null>(null);
	const { busy, error, setError, run } = useAction();
	const draft = edits ?? policyDraft(view);
	const dirty = policyDirty(view, draft);
	const edit = (patch: Partial<PolicyDraft>) => setEdits({ ...draft, ...patch });
	// The real folder names, only while the vault is unlocked (names only; they come from the owner's Bitwarden).
	const unlocked = view.account.status === "unlocked";
	const [real, setReal] = useState<{ names?: string[]; error?: string }>({});
	useEffect(() => {
		if (!unlocked) return setReal({});
		let live = true;
		void ctl.vaultFolders().then((r) => live && setReal(r.ok ? { names: r.folders } : { error: r.error }));
		return () => {
			live = false;
		};
	}, [ctl, unlocked, view.folders.join("\n")]);
	const missing = real.names === undefined ? [] : missingFolders(draft.folders, real.names);
	const pick = real.names === undefined ? [] : pickableFolders(draft, real.names);
	const save = () => {
		const r = policyPatch(draft);
		if (!r.ok) return setError(r.error);
		void run("policy", () => ctl.vaultSettingsSave(r.patch)).then((ok) => ok && setEdits(null));
	};
	return (
		<Section id="sec-vault-policy" title="Policy" hint="The agent sees only items in these Bitwarden folders; new items go into the first one.">
			<fieldset className="vault-policy" disabled={busy !== null} aria-label="Vault policy">
				<div className="vault-folders" role="group" aria-label="Folders the agent may see">
					<span className="ep-field vault-label">Folders the agent may see</span>
					{draft.folders.map((f, i) => (
						<div key={i} className="vault-folder">
							<input type="text" aria-label={`Folder ${i + 1}`} value={f} spellCheck={false} onChange={(e) => edit({ folders: draft.folders.map((x, j) => (j === i ? e.target.value : x)) })} />
							{i === 0 && f.trim() !== "" && <span className="dim vault-first">new items go here</span>}
							{(
								<button type="button" className="link-btn link-danger" aria-label={`Remove folder ${f.trim() || i + 1}`} onClick={() => edit({ folders: draft.folders.filter((_, j) => j !== i) })}>
									remove
								</button>
							)}
						</div>
					))}
					{(
						<button type="button" className="link-btn vault-add" onClick={() => edit({ folders: [...draft.folders, ""] })}>
							+ Add folder
						</button>
					)}
					{noFolders(draft) && (
						<p className="amber vault-warn" role="status" data-testid="vault-no-folders">
							⚠ Choose the folders the agent may see. Until you do, it sees nothing in the vault (never the whole vault); vault_list, vault_run and vault SSH keys need at least one.
						</p>
					)}
					{missing.map((f) => (
						<p key={f} className="red vault-warn" role="alert" data-testid="vault-folder-missing">
							⚠ The folder "{f}" does not exist in your Bitwarden vault. Pick an existing folder below, or create it in Bitwarden.
						</p>
					))}
					{!unlocked && draft.folders.some((f) => f.trim() !== "") && (
						<p className="dim small" data-testid="vault-folders-locked">
							Unlock the vault to check these folders against the ones in your Bitwarden account.
						</p>
					)}
					{real.error !== undefined && <p className="red small">Could not list the vault's folders: {real.error}</p>}
					{real.names !== undefined && (
						<div className="vault-pick" data-testid="vault-folder-picker">
							<span className="dim small">{real.names.length === 0 ? "Your Bitwarden vault has no folders yet." : "Folders in your vault:"}</span>
							{pick.map((name) => (
								<button key={name} type="button" className="link-btn vault-add" onClick={() => edit({ folders: [...draft.folders.filter((f) => f.trim() !== ""), name] })} data-testid="vault-folder-pick">
									+ {name}
								</button>
							))}
						</div>
					)}
				</div>
				<div className="ep-grid vault-numbers">
					<label className="ep-field" htmlFor="vault-idle">
						auto-lock after idle (min)
					</label>
					<input id="vault-idle" type="text" inputMode="numeric" value={draft.idle} onChange={(e) => edit({ idle: e.target.value })} />
					<label className="ep-field" htmlFor="vault-ttl">
						SSH key lifetime (min)
					</label>
					<input id="vault-ttl" type="text" inputMode="numeric" value={draft.ttl} onChange={(e) => edit({ ttl: e.target.value })} />
				</div>
			</fieldset>
			{(
				<div className="vault-actions">
					<button type="button" className="btn btn-small" disabled={busy !== null || !dirty} onClick={save}>
						{busy === "policy" ? "Saving…" : "Save policy"}
					</button>
					{dirty && (
						<button type="button" className="link-btn link-quiet" onClick={() => setEdits(null)}>
							discard
						</button>
					)}
				</div>
			)}
			{error && (
				<p className="ep-error vault-flat" role="alert">
					{error}
				</p>
			)}
		</Section>
	);
}
