/**
 * Settings → Hosts: the inventory, stored in the server's hosts database (no config file). Phone-first.
 *
 * - List: each host with its tier, where it came from, and its connection state; tap one to edit it.
 * - Add host: name, address, port, user, tier (prod by default), identity (the server's own key, or a vault SSH-key item
 *   — picked from the vault while it is unlocked, typed otherwise) → the server scans the host key → you compare the
 *   fingerprint here → saved and live at once.
 * - Edit: address/port/user/tier/identity/notes; a new address or port is scanned and confirmed again.
 * - Remove: takes it out and forgets its host key.
 * - A machine approved on a first-contact card joins the list ("approved in chat"): same row, same editor, same Remove.
 * - Trusted host keys: confirmed keys of machines that are not on the list; forget one and the next command there asks again.
 * The list is optional and yours: the agent cannot change it.
 */
import type { HostAgentKeyAckData, HostInfo, HostKeyInfo, HostVaultItemsAckData, TrustedTargetInfo } from "@jeffi/shared/protocol";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import { copyText } from "../../lib/clipboard.ts";
import { hostLabel } from "../../lib/tools.ts";
import { FingerprintList, StatusDot, TierBadge } from "../bits.tsx";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { Field, SettingsSheet } from "./SettingsSheet.tsx";
import "./settings.css";
import "./hosts.css";
import { emptyForm, type FormErrors, formFromHost, type HostForm, identityLabel, needsScan, sourceLabel, statusLabel, TIERS, tierHint, toFields, validateForm, vaultItemFor, withIdentityKind } from "./hosts-lib.ts";


/** What the screen shows: the list, or the add/edit form for one host. */
type View = { kind: "list" } | { kind: "add" } | { kind: "edit"; name: string };

export function HostsScreen() {
	const connected = useAppState((s) => s.conn.phase === "connected");
	const focus = useAppState((s) => s.hostsFocus);
	const hosts = useAppState((s) => s.hosts);
	const [view, setView] = useState<View>(() => (focus !== undefined ? { kind: "edit", name: focus } : { kind: "list" }));

	const editing = view.kind === "edit" ? hosts.find((h) => h.name === view.name) : undefined;
	const crumb = view.kind === "add" ? "add host" : view.kind === "edit" ? view.name : "hosts";

	return (
		<SettingsSheet testId="hosts-screen" offline={!connected} trail={view.kind === "list" ? undefined : { label: "hosts", onClick: () => setView({ kind: "list" }), here: crumb, testId: "hosts-back" }}>
				{view.kind === "list" && <HostList hosts={hosts} onAdd={() => setView({ kind: "add" })} onEdit={(name) => setView({ kind: "edit", name })} />}
				{view.kind === "add" && <HostEditor key="add" taken={hosts.map((h) => h.name)} onDone={() => setView({ kind: "list" })} />}
				{view.kind === "edit" &&
					(editing === undefined ? (
						<p className="settings-empty dim">
							{view.name} is not in the inventory any more.{" "}
							<button type="button" className="link-btn" onClick={() => setView({ kind: "list" })}>
								Back to hosts
							</button>
						</p>
					) : (
						<HostEditor key={editing.name} original={editing} taken={hosts.map((h) => h.name)} onDone={() => setView({ kind: "list" })} />
					))}
		</SettingsSheet>
	);
}

function HostList({ hosts, onAdd, onEdit }: { hosts: HostInfo[]; onAdd: () => void; onEdit: (name: string) => void }) {
	return (
		<section className="settings-section" aria-label="Hosts">
			<div className="settings-section-head">
				<h3>
					Hosts <span className="dim">{hosts.length}</span>
				</h3>
				<button type="button" className="btn btn-small btn-primary" onClick={onAdd} data-testid="hosts-add">
					+ Add host
				</button>
			</div>
			<p className="settings-hint">
				Your own list of machines, by name (optional). The agent can also reach any other machine by <code>user@address[:port]</code>: the first time, you approve one card with its host key, and the machine joins this list.
			</p>
			<ul className="hosts-list" data-testid="hosts-list">
				{hosts.map((h) => (
					<li key={h.name}>
						<button type="button" className="hosts-row" onClick={() => onEdit(h.name)} data-testid={`hosts-row-${h.name}`} aria-label={`Edit ${h.name}`}>
							<span className="hosts-row-line">
								<StatusDot status={h.status} label={h.status} />
								<span className="hosts-row-name" title={h.name}>{hostLabel(h)}</span>
								<TierBadge tier={h.tier} />
								<span className="hosts-row-chev dim" aria-hidden="true">
									›
								</span>
							</span>
							<span className="hosts-row-sub dim">
								{h.target} · <span className={`host-status-${h.status}`}>{statusLabel(h)}</span>
							</span>
							<span className="hosts-row-sub dim">
								<span data-testid={`hosts-source-${h.name}`}>{sourceLabel(h.provenance)}</span> · {identityLabel(h.identity)}
							</span>
						</button>
					</li>
				))}
				{hosts.length === 0 && (
					<li className="settings-empty dim" data-testid="hosts-screen-empty">
						No hosts on your list. Add one here, or just ask in chat (“run uptime on ops@10.0.0.5”) and approve the first-contact card.
					</li>
				)}
			</ul>
			<AgentKey />
			<TrustedKeys />
		</section>
	);
}

/** Direct targets the owner confirmed on a first-contact card: their host keys and the logins the server remembers. */
function TrustedKeys() {
	const ctl = useController();
	const [targets, setTargets] = useState<TrustedTargetInfo[] | undefined>();
	const [error, setError] = useState<string | undefined>();
	const [busy, setBusy] = useState<string | undefined>();
	const load = useCallback(async () => {
		const r = await ctl.hostTrustList();
		if (r.ok) {
			setTargets(r.data.targets);
			setError(undefined);
		} else setError(r.error);
	}, [ctl]);
	useEffect(() => {
		void load();
	}, [load]);
	const forget = async (t: TrustedTargetInfo) => {
		const key = `${t.address}:${t.port}`;
		setBusy(key);
		const r = await ctl.hostTrustForget(t.address, t.port);
		setBusy(undefined);
		if (!r.ok) setError(r.error);
		await load();
	};
	const shown = (t: TrustedTargetInfo) => `${t.address.includes(":") ? `[${t.address}]` : t.address}:${t.port}`;
	return (
		<div className="hosts-trusted" data-testid="hosts-trusted">
			<h4>Trusted host keys</h4>
			<p className="dim small">Host keys you confirmed for machines that are not on your list. Forget one and the next command there asks again.</p>
			{targets === undefined && !error && <div className="dim small">loading…</div>}
			{targets?.length === 0 && (
				<div className="dim small" data-testid="hosts-trusted-empty">
					None yet.
				</div>
			)}
			{targets && targets.length > 0 && (
				<ul className="hosts-trusted-list">
					{targets.map((t) => (
						<li key={shown(t)} data-testid={`hosts-trusted-${shown(t)}`}>
							<div className="hosts-trusted-line">
								<code className="hosts-trusted-target">{shown(t)}</code>
								<button type="button" className="link-btn link-quiet small" disabled={busy === shown(t)} onClick={() => void forget(t)} data-testid={`hosts-trusted-forget-${shown(t)}`}>
									{busy === shown(t) ? "forgetting…" : "Forget"}
								</button>
							</div>
							{t.fingerprints.map((f) => (
								<code key={f} className="hosts-fp-inline dim small">
									{f}
								</code>
							))}
							{t.logins.map((l) => (
								<div key={l.user} className="dim small">
									{l.user} logs in with {l.label}
								</div>
							))}
						</li>
					))}
				</ul>
			)}
			{error && <div className="red small">{error}</div>}
		</div>
	);
}

/** The server's own public key, for identity "none": what to put in the machine's authorized_keys. */
function AgentKey() {
	const ctl = useController();
	const [key, setKey] = useState<HostAgentKeyAckData | undefined>();
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		let live = true;
		void ctl.hostAgentKey().then((r) => live && setKey(r.ok ? r.data : { error: r.error }));
		return () => {
			live = false;
		};
	}, [ctl]);
	return (
		<div className="hosts-agentkey" data-testid="hosts-agent-key">
			<div className="dim small">Jeffi's SSH key (identity “Jeffi key”): add it to the user's ~/.ssh/authorized_keys on the machine.</div>
			{key === undefined && <div className="dim small">loading…</div>}
			{key?.publicKey && (
				<div className="hosts-agentkey-row">
					<code className="hosts-pubkey">{key.publicKey}</code>
					<button
						type="button"
						className="btn btn-small btn-ghost"
						onClick={() => {
							void copyText(key.publicKey!).then((ok) => ok && setCopied(true));
						}}
					>
						{copied ? "Copied" : "Copy"}
					</button>
				</div>
			)}
			{key?.error && <div className="red small">{key.error}</div>}
		</div>
	);
}

type Step = { phase: "form" } | { phase: "scanning" } | { phase: "confirm"; scanId: string; target: string; keys: HostKeyInfo[] } | { phase: "saving" };

function HostEditor({ original, taken, onDone }: { original?: HostInfo; taken: string[]; onDone: () => void }) {
	const ctl = useController();
	const connected = useAppState((s) => s.conn.phase === "connected");
	const create = original === undefined;
	const [form, setForm] = useState<HostForm>(() => (original ? formFromHost(original) : emptyForm()));
	const [errors, setErrors] = useState<FormErrors>({});
	const [step, setStep] = useState<Step>({ phase: "form" });
	const [error, setError] = useState<string | undefined>();
	const [vault, setVault] = useState<HostVaultItemsAckData | undefined>();
	const [removing, setRemoving] = useState(false);
	const firstField = useRef<HTMLInputElement>(null);
	const sectionRef = useRef<HTMLElement>(null);
	const confirmRef = useRef<HTMLDivElement>(null);
	// The fingerprint box appears below the form: bring it (and its button) into view on a phone.
	useEffect(() => {
		if (step.phase === "confirm") confirmRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}, [step.phase]);

	// The editor opens at its top: the list's scroll position must not carry over (the header and what the host is stay in view).
	useLayoutEffect(() => {
		sectionRef.current?.closest(".sheet-body")?.scrollTo?.({ top: 0 });
	}, []);

	useEffect(() => {
		let live = true;
		void ctl.hostVaultItems().then((r) => live && r.ok && setVault(r.data));
		// Focus the first field only where a keyboard is not about to cover the screen (a touch screen opens it on focus).
		if (window.matchMedia?.("(pointer: fine)").matches) requestAnimationFrame(() => firstField.current?.focus());
		return () => {
			live = false;
		};
	}, [ctl]);

	const set = <K extends keyof HostForm>(key: K, value: HostForm[K]) => {
		setForm((f) => ({ ...f, [key]: value }));
		setErrors((e) => ({ ...e, [key]: undefined }));
		// Changing what was scanned invalidates the scan.
		if (key === "address" || key === "port") setStep((s) => (s.phase === "confirm" ? { phase: "form" } : s));
	};

	const pickIdentityKind = (kind: HostForm["identityKind"]) => {
		setForm((f) => withIdentityKind(f, kind));
		setErrors((e) => ({ ...e, identityKind: undefined, vaultItem: undefined }));
	};

	const scanFirst = needsScan(form, original);

	const submit = async () => {
		setError(undefined);
		const found = validateForm(form, { create, taken });
		setErrors(found);
		if (Object.values(found).some(Boolean)) return;
		if (!scanFirst) {
			setStep({ phase: "saving" });
			const r = await ctl.hostSave(original!.name, toFields(form));
			if (!r.ok) {
				setStep({ phase: "form" });
				return setError(r.error);
			}
			return onDone();
		}
		setStep({ phase: "scanning" });
		const fields = toFields(form);
		const r = await ctl.hostScan(fields.address, fields.port, fields.user, create ? form.name.trim() : original!.name);
		if (!r.ok) {
			setStep({ phase: "form" });
			return setError(r.error);
		}
		const data = r.data;
		setStep({ phase: "confirm", scanId: data.scanId, target: data.target, keys: data.keys });
	};

	const confirm = async (scanId: string, fingerprint: string) => {
		setError(undefined);
		setStep({ phase: "saving" });
		const name = create ? form.name.trim() : original!.name;
		const r = await ctl.hostSave(name, toFields(form), { ...(create ? { create: true } : {}), scanId, fingerprint });
		if (!r.ok) {
			setStep({ phase: "form" });
			return setError(r.error);
		}
		onDone();
	};

	const remove = async () => {
		if (!original) return;
		setError(undefined);
		setRemoving(true);
		const r = await ctl.hostRemove(original.name);
		setRemoving(false);
		if (!r.ok) return setError(r.error);
		onDone();
	};

	const busy = step.phase === "scanning" || step.phase === "saving" || !connected;
	const items = vault?.state === "unlocked" ? vault.items : [];
	const kindItems = items.filter((i) => i.kind === (form.identityKind === "password" ? "password" : "key"));
	const stored = vaultItemFor(form.vaultItem, kindItems);

	return (
		<section ref={sectionRef} className="settings-section hosts-editor" aria-label={create ? "Add host" : `Edit ${original!.name}`} data-testid="hosts-editor">
			{original && (
				<p className="settings-hint" data-testid="hosts-editor-meta">
					{original.target} · <span className={`host-status-${original.status}`}>{statusLabel(original)}</span> · {sourceLabel(original.provenance)}
					{original.fingerprints && original.fingerprints.length > 0 && (
						<>
							<br />
							host key <code className="hosts-fp-inline">{original.fingerprints[0]}</code>
						</>
					)}
				</p>
			)}
			<form
				className="hosts-form"
				onSubmit={(e) => {
					e.preventDefault();
					if (!busy && step.phase === "form") void submit();
				}}
			>
				{create && (
					<Field label="Name" error={errors.name} hint="what the agent calls it, e.g. web-1">
						<input ref={firstField} value={form.name} onChange={(e) => set("name", e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} data-testid="host-name" disabled={busy} />
					</Field>
				)}
				<div className="hosts-pair">
					<Field label="Address" error={errors.address}>
						<input
							ref={create ? undefined : firstField}
							value={form.address}
							onChange={(e) => set("address", e.target.value)}
							inputMode="url"
							autoCapitalize="off"
							autoCorrect="off"
							spellCheck={false}
							placeholder="10.0.0.5 or web-1.lan"
							data-testid="host-address"
							disabled={busy}
						/>
					</Field>
					<Field label="Port" error={errors.port} narrow>
						<input value={form.port} onChange={(e) => set("port", e.target.value)} inputMode="numeric" data-testid="host-port" disabled={busy} />
					</Field>
				</div>
				<Field label="User" error={errors.user} hint="the SSH login, e.g. ops or ubuntu">
					<input value={form.user} onChange={(e) => set("user", e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} data-testid="host-user" disabled={busy} />
				</Field>
				<Field group label="Tier" hint={tierHint(form.tier)}>
					<div className="hosts-tiers" role="radiogroup" aria-label="Tier">
						{TIERS.map((t) => (
							<label key={t} className={`hosts-tier ${form.tier === t ? "on" : ""}`}>
								<input type="radio" name="tier" value={t} checked={form.tier === t} onChange={() => set("tier", t)} disabled={busy} data-testid={`host-tier-${t}`} />
								{t}
							</label>
						))}
					</div>
				</Field>
				<Field group label="Identity" error={errors.vaultItem}>
					<select aria-label="Identity" value={form.identityKind} onChange={(e) => pickIdentityKind(e.target.value as HostForm["identityKind"])} data-testid="host-identity" disabled={busy}>
						<option value="none">Jeffi's own SSH key</option>
						<option value="vault">a vault SSH-key item</option>
						<option value="password">a vault login's password</option>
					</select>
					{form.identityKind !== "none" && (
						<div className="hosts-vault">
							{kindItems.length > 0 ? (
								<select value={stored?.id ?? form.vaultItem} onChange={(e) => set("vaultItem", e.target.value)} data-testid="host-vault-item" disabled={busy} aria-label={form.identityKind === "password" ? "Vault login item" : "Vault item"}>
									<option value="">pick an item…</option>
									{form.vaultItem !== "" && stored === undefined && <option value={form.vaultItem}>{form.vaultItem} (not in the vault's folders)</option>}
									{kindItems.map((i) => (
										<option key={i.id} value={i.id}>
											{i.name}
										</option>
									))}
								</select>
							) : (
								<input
									value={form.vaultItem}
									onChange={(e) => set("vaultItem", e.target.value)}
									placeholder={form.identityKind === "password" ? "vault login item name" : "vault item name"}
									autoCapitalize="off"
									autoCorrect="off"
									spellCheck={false}
									data-testid="host-vault-item"
									aria-label={form.identityKind === "password" ? "Vault login item" : "Vault item"}
									disabled={busy}
								/>
							)}
							<div className="dim small" data-testid="host-vault-state">
								{vault?.state === "unlocked"
									? kindItems.length === 0
										? `No ${form.identityKind === "password" ? "login items" : "SSH-key items"} in the vault's folders; type the name.`
										: "From the unlocked vault."
									: vault?.state === "locked"
										? "Vault locked: type the item name (unlock to pick)."
										: "The vault is off: set it up in Settings → Vault."}
								{form.identityKind === "password" && " Its password signs in as the user above."}
							</div>
							{form.identityKind === "vault" && (
								<>
									<input value={form.privilegedUser} onChange={(e) => set("privilegedUser", e.target.value)} placeholder="privileged user (default: user)" aria-label="Privileged user" autoCapitalize="off" autoCorrect="off" spellCheck={false} disabled={busy} />
									{errors.privilegedUser && <div className="red small">{errors.privilegedUser}</div>}
									<label className="hosts-check">
										<input type="checkbox" checked={form.agentKeyReads} onChange={(e) => set("agentKeyReads", e.target.checked)} disabled={busy} /> reads use Jeffi's own key (writes use the vault key)
									</label>
								</>
							)}
						</div>
					)}
				</Field>
				<Field label="Notes">
					<textarea value={form.notes} onChange={(e) => set("notes", e.target.value)} rows={2} data-testid="host-notes" disabled={busy} />
				</Field>
				{step.phase === "form" && (
					<div className="hosts-actions">
						<button type="submit" className="btn btn-primary" disabled={busy} data-testid="host-submit">
							{scanFirst ? "Scan host key" : "Save"}
						</button>
						<button type="button" className="btn btn-ghost" onClick={onDone}>
							Cancel
						</button>
					</div>
				)}
			</form>
			{step.phase === "scanning" && (
				<p className="dim hosts-progress" data-testid="host-scanning">
					scanning {form.address.trim()}:{form.port.trim() || "22"}…
				</p>
			)}
			{step.phase === "saving" && <p className="dim hosts-progress">saving…</p>}
			{step.phase === "confirm" && (
				<div className="trust-box hosts-confirm" data-testid="host-confirm" ref={confirmRef}>
					<div>
						{step.target} presented {step.keys.length === 1 ? "this host key" : "these host keys"}:
					</div>
					<FingerprintList keys={step.keys} testId="host-fingerprint" />
					<div className="dim small">
						Compare with <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> on the machine's console. Only trust it if it matches.
					</div>
					<div className="trust-actions">
						<button type="button" className="btn btn-small btn-amber" onClick={() => void confirm(step.scanId, step.keys[0]!.fingerprint)} data-testid="host-trust">
							Fingerprint matches: {create ? "add host" : "save"}
						</button>
						<button type="button" className="btn btn-small btn-ghost" onClick={() => setStep({ phase: "form" })}>
							Cancel
						</button>
					</div>
				</div>
			)}
			{error && (
				<p className="red hosts-error" role="alert" data-testid="host-error">
					✗ {error}
				</p>
			)}
			{original && step.phase === "form" && (
				<div className="hosts-danger">
					<ConfirmButton question={`Remove ${original.name} from the inventory and forget its host key?`} verb="Yes, remove" disabled={removing || !connected} onConfirm={() => void remove()} testId="host-remove">
						{removing ? "Removing…" : "Remove host"}
					</ConfirmButton>
					<span className="dim small">forgets its host key</span>
				</div>
			)}
		</section>
	);
}
