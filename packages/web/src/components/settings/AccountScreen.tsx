/**
 * Settings → Account: the one admin account (username), change password (needs the current one), sign out the other
 * sessions, sign out here. Talks to /api/auth/* over HTTP (state/auth.ts); the session itself is an HttpOnly cookie.
 */
import { useEffect, useState } from "react";
import { checkOrigin } from "@jeffi/shared/protocol";
import { appPath } from "../../lib/base-url.ts";
import { authPost, fetchAuthState, newPasswordProblem, PASSWORD_MIN, useAuth } from "../../state/auth.ts";
import { addProblem, canAddThisPage, fetchOriginsView, type OriginsView, saveOriginsView } from "./access-lib.ts";
import { exportUrl, type ImportReport, parseSettingsFile, sectionLine, sectionsSummary, sendSettingsFile } from "./backup-lib.ts";
import { ConnectedServices } from "./ConnectedServices.tsx";
import { DataExportSection } from "./DataExportSection.tsx";
import { Pane } from "./Pane.tsx";
import { LoadState, Section } from "./owner-ui.tsx";
import "./settings.css";
import "./account.css";


export function AccountScreen() {

	return (
		<Pane testId="account-screen">
			<div className="settings-main">
				<AccountBody />
			</div>
		</Pane>
	);
}

function AccountBody() {
	const auth = useAuth();
	const mock = auth.mock;
	const [sessions, setSessions] = useState<number | null>(null);
	const [othersNote, setOthersNote] = useState<string | null>(null);
	const [othersBusy, setOthersBusy] = useState(false);
	const [signingOut, setSigningOut] = useState(false);
	const isAdmin = auth.role === "admin";

	useEffect(() => {
		let live = true;
		if (mock) setSessions(1);
		else
			void fetchAuthState().then((r) => {
			if (live && r.ok && r.data.sessions !== undefined) setSessions(r.data.sessions);
		});
		return () => {
			live = false;
		};
	}, []);

	return (
		<>
			<Section id="account-user" title={auth.role === "admin" ? "Admin account" : "Your account"} hint={auth.role === "admin" ? "The first account created on the first visit is the admin; Home Assistant people are added in Settings → Household." : undefined}>
				<div className="account-line">
					<span className="dim">Name</span> <b data-testid="account-display-name">{auth.user?.displayName || auth.username || "admin"}</b> <span className="src-badge" data-testid="account-role">{auth.role}</span>
				</div>
				<div className="account-line">
					<span className="dim">Username</span> <b data-testid="account-username">{auth.username || "admin"}</b>
				</div>
				{!mock && (
					<div className="account-line">
						<span className="dim">Home Assistant</span> <span data-testid="account-ha-status">{auth.user?.haUserId ? "Linked to Home Assistant" : auth.haAuthAvailable ? "Not linked to a Home Assistant user" : "Not available"}</span>
					</div>
				)}
				{auth.role === "admin" && !auth.ingress && auth.haAuthAvailable && !auth.user?.haUserId && (
					<div className="account-actions">
						<a className="btn btn-small" href={appPath("/api/auth/ha/start?link=1")} data-testid="account-ha-link">
							Link Home Assistant account
						</a>
					</div>
				)}
				{isAdmin && !auth.ingress && <p className="settings-hint">Locked out? On the server: <code>node packages/server/src/main.ts reset-admin</code> sets a new password (or <code>--clear</code> to start over with "Create admin").</p>}
			</Section>
			<ConnectedServices />
			{!auth.ingress && (auth.user?.hasPassword !== false || isAdmin) && <PasswordSection disabled={mock} hasPassword={auth.user?.hasPassword !== false} />}
			{isAdmin && !auth.ingress && <AddressesSection disabled={mock} />}
			{isAdmin && <BackupSection disabled={mock} />}
			{isAdmin && <DataExportSection mock={mock} />}
			<Section id="account-sessions" title="Sessions" hint="Each browser you log in from has its own session; it lasts 30 days and is renewed while you use it.">
				<div className="account-line">
					<span className="dim">Signed in</span> <b data-testid="account-sessions">{sessions === null ? "…" : `${sessions} session${sessions === 1 ? "" : "s"}`}</b> <span className="dim">(this one included)</span>
				</div>
				<div className="account-actions">
					{!auth.ingress && (
					<button
						type="button"
						className="btn btn-small"
						data-testid="account-logout-others"
						disabled={othersBusy || mock || sessions === 1}
						onClick={async () => {
							setOthersBusy(true);
							const r = await authPost<{ ended: number }>("logout-others");
							setOthersBusy(false);
							if (r.ok) {
								setOthersNote(r.data.ended === 0 ? "There were no other sessions." : `Signed out ${r.data.ended} other session${r.data.ended === 1 ? "" : "s"}.`);
								setSessions(1);
							} else setOthersNote(r.error);
						}}
					>
						{othersBusy ? "Signing out…" : "Sign out other sessions"}
					</button>
					)}
					{auth.ingress ? (
						<span className="dim small" data-testid="account-ingress">Signed in automatically through Home Assistant Ingress</span>
					) : (
					<button
						type="button"
						className="btn btn-small btn-ghost"
						data-testid="account-logout"
						disabled={signingOut || mock}
						onClick={async () => {
							setSigningOut(true);
							await auth.signOut();
						}}
					>
						{signingOut ? "Signing out…" : "Sign out"}
					</button>
					)}
				</div>
				{othersNote && (
					<p className="account-note" role="status">
						{othersNote}
					</p>
				)}
			</Section>
		</>
	);
}

function PasswordSection({ disabled, hasPassword }: { disabled: boolean; hasPassword: boolean }) {
	const auth = useAuth();
	const [current, setCurrent] = useState("");
	const [password, setPassword] = useState("");
	const [repeat, setRepeat] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState<string | null>(null);
	const problem = newPasswordProblem(password, repeat);
	const ready = (current !== "" || !hasPassword) && problem === undefined && !busy && !disabled;
	return (
		<Section id="account-password" title={hasPassword ? "Change password" : "Set break-glass password"} hint={`At least ${PASSWORD_MIN} characters. Your other sessions are signed out; this one stays.`}>
			<form
				className="ep-grid account-form"
				data-testid="account-password-form"
				onSubmit={async (e) => {
					e.preventDefault();
					if (!ready) return;
					setBusy(true);
					setError(null);
					setDone(null);
					const r = await authPost<{ ended: number }>("password", hasPassword ? { current, password } : { password });
					setBusy(false);
					if (!r.ok) return setError(r.error);
					setCurrent("");
					setPassword("");
					setRepeat("");
					setDone(hasPassword ? "Password changed." : "Break-glass password set.");
					// Ask the server again so `hasPassword` turns true: the next change must then send the current password.
					auth.recheck();
				}}
			>
				<input type="text" name="username" autoComplete="username" value="" readOnly hidden />
				{hasPassword && (
					<>
						<label className="ep-field" htmlFor="account-current">
							Current
						</label>
						<input id="account-current" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} disabled={disabled} />
					</>
				)}
				<label className="ep-field" htmlFor="account-new">
					New
				</label>
				<input id="account-new" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} disabled={disabled} />
				<label className="ep-field" htmlFor="account-repeat">
					Repeat
				</label>
				<input id="account-repeat" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} disabled={disabled} />
				<span />
				<div className="account-actions account-actions-inline">
					<button type="submit" className="btn btn-small" disabled={!ready}>
						{busy ? "Saving…" : hasPassword ? "Change password" : "Set break-glass password"}
					</button>
					{password !== "" && repeat !== "" && problem && <span className="amber small">{problem}</span>}
				</div>
			</form>
			{error && (
				<p className="ep-error account-flat" role="alert">
					{error}
				</p>
			)}
			{done && (
				<p className="ep-notice account-flat" role="status">
					{done}
				</p>
			)}
		</Section>
	);
}

function AddressesSection({ disabled }: { disabled: boolean }) {
	const [view, setView] = useState<OriginsView | null>(null);
	const [draft, setDraft] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let live = true;
		if (!disabled) {
			setError(null);
			void fetchOriginsView().then((r) => {
				if (!live) return;
				if (r.ok) setView(r.view);
				else setError(r.error);
			});
		}
		return () => {
			live = false;
		};
	}, [disabled, attempt]);
	const save = async (origins: string[]) => {
		if (view === null) return;
		setBusy(true);
		setError(null);
		const r = await saveOriginsView(origins, view.revision);
		setBusy(false);
		if (r.ok) {
			setView(r.view);
			setDraft("");
		} else setError(r.error);
	};
	const page = typeof location === "undefined" ? "" : location.origin;
	const problem = view === null || draft.trim() === "" ? undefined : addProblem(draft, view.origins, view.env);
	const normalized = (() => {
		const r = checkOrigin(draft);
		return r.ok ? r.origin : undefined;
	})();
	return (
		<Section id="account-addresses" title="Addresses you open Jeffi from" hint="Jeffi accepts logins only from these addresses, so other websites can't use your login.">
			{view === null ? (
				disabled ? <p className="settings-hint">Not available in the demo.</p> : <LoadState what="the addresses" error={error} onRetry={() => setAttempt((n) => n + 1)} />
			) : (
				<>
					<div className="account-line">
						<span className="dim">Jeffi's own address</span> <code data-testid="address-own">{view.own ?? "unknown"}</code> <span className="dim">(always accepted)</span>
					</div>
					<ul className="account-list" data-testid="address-list">
						{view.env.map((o) => (
							<li key={`env-${o}`}>
								<code>{o}</code> <span className="dim">from JEFFI_ORIGINS</span>
							</li>
						))}
						{view.origins.map((o) => (
							<li key={o}>
								<code>{o}</code>{" "}
								<button type="button" className="btn btn-small btn-ghost" disabled={busy} aria-label={`Remove ${o}`} onClick={() => void save(view.origins.filter((x) => x !== o))}>
									Remove
								</button>
							</li>
						))}
						{view.env.length + view.origins.length === 0 && <li className="dim">None added.</li>}
					</ul>
					<form
						className="account-actions"
						onSubmit={(e) => {
							e.preventDefault();
							if (normalized !== undefined && problem === undefined) void save([...view.origins, normalized]);
						}}
					>
						<input type="text" aria-label="Address" data-testid="address-input" placeholder="https://jeffi.example.com" value={draft} onChange={(e) => setDraft(e.target.value)} disabled={busy} size={34} />
						<button type="submit" className="btn btn-small" data-testid="address-add" disabled={busy || draft.trim() === "" || problem !== undefined}>
							Add
						</button>
						{draft.trim() !== "" && problem && <span className="amber small">{problem}</span>}
					</form>
					{canAddThisPage(page, view) && (
						<div className="account-actions">
							<span className="small">
								You are on <code>{page}</code>, which isn't listed.
							</span>
							<button type="button" className="btn btn-small" data-testid="address-add-this" disabled={busy} onClick={() => void save([...view.origins, page])}>
								Add this address
							</button>
						</div>
					)}
					{error && (
						<p className="ep-error account-flat" role="alert">
							{error}
						</p>
					)}
				</>
			)}
		</Section>
	);
}

function BackupSection({ disabled }: { disabled: boolean }) {
	const [document, setDocument] = useState<unknown>(undefined);
	const [fileName, setFileName] = useState("");
	const [report, setReport] = useState<ImportReport | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState<ImportReport | null>(null);
	const pick = async (file: File | undefined) => {
		setReport(null);
		setDone(null);
		setError(null);
		setDocument(undefined);
		if (file === undefined) return setFileName("");
		setFileName(file.name);
		if (file.size > 8 * 1024 * 1024) return setError("This file is larger than 8 MB; it is not a Jeffi settings file.");
		const parsed = parseSettingsFile(await file.text());
		if (!parsed.ok) return setError(parsed.error);
		setBusy(true);
		const r = await sendSettingsFile(parsed.document, false);
		setBusy(false);
		if (!r.ok) return setError(r.error);
		setDocument(parsed.document);
		setReport(r.report);
	};
	return (
		<Section id="account-backup" title="Settings only" hint="Back up your settings as one file, or move them to another Jeffi. Secrets (API keys, tokens, passwords) are never in the file; the file lists which ones to enter again. Saved conversations, notes and hosts are in the data volume.">
			<div className="account-actions">
				<a className="btn btn-small" href={exportUrl()} download data-testid="export-download" aria-disabled={disabled} onClick={(e) => disabled && e.preventDefault()}>
					Download settings
				</a>
			</div>
			<div className="account-line" style={{ marginTop: 14 }}>
				<label htmlFor="import-file" className="dim">
					Import a settings file
				</label>
			</div>
			<input id="import-file" type="file" accept="application/json,.json" data-testid="import-file" disabled={disabled || busy} onChange={(e) => void pick(e.target.files?.[0])} />
			{busy && <p className="account-note">Checking {fileName}…</p>}
			{error && (
				<p className="ep-error account-flat" role="alert" data-testid="import-error">
					{error}
				</p>
			)}
			{report && (
				<div data-testid="import-report" role="status">
					<p className="account-note">
						{sectionsSummary(report)} Importing replaces those settings on this Jeffi, all together or not at all. Secrets already stored stay as they are.
					</p>
					<ul className="account-list">
						{report.sections.map((s) => (
							<li key={s.id}>{sectionLine(s)}</li>
						))}
					</ul>
					<div className="account-actions">
						<button
							type="button"
							className="btn btn-small"
							data-testid="import-apply"
							disabled={busy}
							onClick={async () => {
								setBusy(true);
								setError(null);
								const r = await sendSettingsFile(document, true);
								setBusy(false);
								if (!r.ok) return setError(r.error);
								setReport(null);
								setDocument(undefined);
								setDone(r.report);
							}}
						>
							{busy ? "Importing…" : `Import ${report.sections.length} section${report.sections.length === 1 ? "" : "s"}`}
						</button>
						<button type="button" className="btn btn-small btn-ghost" onClick={() => void pick(undefined)}>
							Cancel
						</button>
					</div>
				</div>
			)}
			{done && (
				<div data-testid="import-done" role="status">
					<p className="ep-notice account-flat">Imported {done.sections.length} section{done.sections.length === 1 ? "" : "s"}.</p>
					{done.missingSecrets.length > 0 && (
						<>
							<p className="account-note">Still to enter (this Jeffi does not hold them yet):</p>
							<ul className="account-list" data-testid="import-missing">
								{done.missingSecrets.map((m) => (
									<li key={m.name}>
										<code>{m.name}</code> <span className="dim">{m.what}</span>
									</li>
								))}
							</ul>
						</>
					)}
				</div>
			)}
		</Section>
	);
}
