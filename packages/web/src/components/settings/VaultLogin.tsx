/** Settings → Vault → Log in: email + master password, personal API key, and the two-step / new-device code step. */
import { VAULT_TWO_FACTOR_METHODS, type VaultPendingLogin, type VaultSettingsView, type VaultTwoFactorMethod } from "@jeffi/shared/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { useController } from "../../hooks.ts";
import { Section } from "./owner-ui.tsx";
import { API_KEY_HELP, apiKeyProblem, codeHint, codeInput, loggedIn, loginCode, passwordLoginProblem } from "./vault-lib.ts";
import { Row, useAction } from "./vault-ui.tsx";

// ------------------------------------------------------------------ account

export function AccountSection({ view }: { view: VaultSettingsView }) {
	const ctl = useController();
	const { busy, error, run } = useAction();
	// How to log in; the email and two-step method survive a failed attempt (the password and codes never do).
	const [mode, setMode] = useState<"password" | "apikey">("password");
	const [email, setEmail] = useState("");
	const [method, setMethod] = useState<VaultTwoFactorMethod>(0);
	const id = useId();
	if (loggedIn(view)) {
		return (
			<Section id="sec-vault-account" title="Account">
				<ul className="provs">
					<Row label="Logged in as" testId="vault-logged-in">
						<span>{view.account.email ?? "(unknown account)"}</span>
						<span className="prov-actions">
							<button type="button" className="btn btn-small" disabled={busy !== null} onClick={() => void run("logout", () => ctl.vaultLogout())}>
								{busy === "logout" ? "Logging out…" : "Log out"}
							</button>
						</span>
					</Row>
				</ul>
				{error && (
					<p className="ep-error vault-flat" role="alert">
						{error}
					</p>
				)}
			</Section>
		);
	}
	if (view.pendingLogin) return <CodeStep pending={view.pendingLogin} />;
	return (
		<Section
			id="sec-vault-account"
			title="Log in"
			hint={
				mode === "password" ? (
					<>
						Log bw in like <code>bw login</code>: your Bitwarden email and <b>master password</b>, then the two-step code if your account has one. The password is passed to bw once and never stored; unlocking afterwards asks for it again.
					</>
				) : (
					<>
						Log bw in with your Bitwarden <b>personal API key</b>: {API_KEY_HELP}. It is used once to log in and is never stored. Unlocking still needs your master password.
					</>
				)
			}
		>
			<fieldset className="vault-servers vault-modes" disabled={busy !== null} aria-label="Log in with">
				<label className="vault-radio">
					<input type="radio" name={`${id}-mode`} checked={mode === "password"} onChange={() => setMode("password")} />
					<span>Email + master password</span>
				</label>
				<label className="vault-radio">
					<input type="radio" name={`${id}-mode`} checked={mode === "apikey"} onChange={() => setMode("apikey")} />
					<span>API key</span>
				</label>
			</fieldset>
			{mode === "password" ? <PasswordLoginForm view={view} email={email} setEmail={setEmail} method={method} setMethod={setMethod} /> : <ApiKeyForm view={view} />}
			{error && (
				<p className="ep-error vault-flat" role="alert">
					{error}
				</p>
			)}
		</Section>
	);
}

function PasswordLoginForm({ view, email, setEmail, method, setMethod }: { view: VaultSettingsView; email: string; setEmail: (v: string) => void; method: VaultTwoFactorMethod; setMethod: (m: VaultTwoFactorMethod) => void }) {
	const ctl = useController();
	const [password, setPassword] = useState("");
	const { busy, error, setError, run } = useAction();
	useEffect(() => () => setPassword(""), []);
	const submit = async () => {
		const problem = passwordLoginProblem(email, password);
		if (problem) return setError(problem);
		const secret = password;
		setPassword("");
		await run("login", () => ctl.vaultLoginPassword(email.trim(), secret, method));
	};
	const off = busy !== null || !view.bw.installed;
	const shown = error ?? view.lastError;
	return (
		<>
			<form
				className="ep-grid vault-login"
				onSubmit={(e) => {
					e.preventDefault();
					void submit();
				}}
			>
				<label className="ep-field" htmlFor="vault-login-email">
					Email
				</label>
				<input id="vault-login-email" type="email" autoComplete="username" spellCheck={false} autoCapitalize="none" inputMode="email" placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} disabled={off} />
				<label className="ep-field" htmlFor="vault-login-password">
					Master password
				</label>
				<input id="vault-login-password" type="password" autoComplete="current-password" spellCheck={false} value={password} onChange={(e) => setPassword(e.target.value)} disabled={off} />
				<label className="ep-field" htmlFor="vault-login-method">
					Two-step method
				</label>
				<select id="vault-login-method" value={method} onChange={(e) => setMethod(Number(e.target.value) as VaultTwoFactorMethod)} disabled={off}>
					{VAULT_TWO_FACTOR_METHODS.map((m) => (
						<option key={m.value} value={m.value}>
							{m.label}
						</option>
					))}
				</select>
				<span />
				<p className="settings-hint vault-flat-hint">Used only if your account has two-step login{method === 1 ? "; Bitwarden then emails you a code" : ""}.</p>
				<span />
				<div className="vault-actions vault-actions-inline">
					<button type="submit" className="btn btn-small" disabled={off || email.trim() === "" || password === ""}>
						{busy === "login" ? "Logging in…" : "Log in"}
					</button>
				</div>
			</form>
			{shown && (
				<p className="ep-error vault-flat" role="alert">
					{shown}
				</p>
			)}
		</>
	);
}

/** bw waits at its two-step or new-device prompt: the owner types the code here. */
function CodeStep({ pending }: { pending: VaultPendingLogin }) {
	const ctl = useController();
	const [code, setCode] = useState("");
	const { busy, error, setError, run } = useAction();
	const inputRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		requestAnimationFrame(() => inputRef.current?.focus());
		return () => setCode("");
	}, []);
	const field = codeInput(pending);
	const submit = async () => {
		const r = loginCode(code, pending);
		if (!r.ok) return setError(r.error);
		setCode("");
		await run("code", () => ctl.vaultLoginCode(r.code));
	};
	return (
		<Section id="sec-vault-account" title={pending.kind === "new_device" ? "Verify this device" : "Two-step login"} hint={codeHint(pending)}>
			<form
				className="key-editor"
				onSubmit={(e) => {
					e.preventDefault();
					void submit();
				}}
				autoComplete="off"
			>
				<input
					ref={inputRef}
					type="text"
					aria-label={pending.kind === "new_device" ? "Verification code" : "Two-step code"}
					autoComplete="one-time-code"
					inputMode={field.inputMode}
					spellCheck={false}
					autoCapitalize="none"
					placeholder={field.placeholder}
					value={code}
					onChange={(e) => setCode(e.target.value)}
					disabled={busy !== null}
				/>
				<button type="submit" className="btn btn-small" disabled={busy !== null || code.trim() === ""}>
					{busy === "code" ? "Verifying…" : "Verify"}
				</button>
			</form>
			<div className="vault-actions">
				<button type="button" className="link-btn link-quiet" disabled={busy !== null} onClick={() => void run("cancel", () => ctl.vaultLoginCancel())}>
					cancel log in
				</button>
				<span className="dim vault-note">Logging in as {pending.email}</span>
			</div>
			{error && (
				<p className="ep-error vault-flat" role="alert">
					{error}
				</p>
			)}
		</Section>
	);
}

function ApiKeyForm({ view }: { view: VaultSettingsView }) {
	const ctl = useController();
	const [clientId, setClientId] = useState("");
	const [clientSecret, setClientSecret] = useState("");
	const { busy, error, setError, run } = useAction();
	// Drop anything typed when the form closes.
	useEffect(
		() => () => {
			setClientId("");
			setClientSecret("");
		},
		[],
	);
	const submit = async () => {
		const problem = apiKeyProblem(clientId, clientSecret);
		if (problem) return setError(problem);
		const id = clientId.trim();
		const secret = clientSecret.trim();
		setClientId("");
		setClientSecret("");
		await run("login", () => ctl.vaultLogin(id, secret));
	};
	return (
		<>
			<form
				className="ep-grid vault-login"
				onSubmit={(e) => {
					e.preventDefault();
					void submit();
				}}
				autoComplete="off"
			>
				<label className="ep-field" htmlFor="vault-client-id">
					client_id
				</label>
				<input id="vault-client-id" type="password" autoComplete="off" spellCheck={false} placeholder="user.xxxxxxxx-…" value={clientId} onChange={(e) => setClientId(e.target.value)} disabled={busy !== null || !view.bw.installed} />
				<label className="ep-field" htmlFor="vault-client-secret">
					client_secret
				</label>
				<input id="vault-client-secret" type="password" autoComplete="off" spellCheck={false} value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} disabled={busy !== null || !view.bw.installed} />
				<span />
				<div className="vault-actions vault-actions-inline">
					<button type="submit" className="btn btn-small" disabled={busy !== null || !view.bw.installed || clientId === "" || clientSecret === ""}>
						{busy === "login" ? "Logging in…" : "Log in"}
					</button>
				</div>
			</form>
			{(error ?? view.lastError) && (
				<p className="ep-error vault-flat" role="alert">
					{error ?? view.lastError}
				</p>
			)}
		</>
	);
}
