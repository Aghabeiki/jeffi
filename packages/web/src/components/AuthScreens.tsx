/**
 * Before the app: "Create admin" (first visit, no account yet) and the login screen. Same card, phone-first.
 */
import { useEffect, useState } from "react";
import { appPath } from "../lib/base-url.ts";
import { type AuthState, authPost, newPasswordProblem, noAnswerCard, PASSWORD_MIN } from "../state/auth.ts";
import { Mark } from "./bits.tsx";

function Brand() {
	return (
		<div className="auth-brand">
			<Mark size={40} animated />
			<div>
				<h1>Jeffi</h1>
				<p className="dim">your home and homelab agent</p>
			</div>
		</div>
	);
}

function Field(props: { id: string; label: string; type: "text" | "password"; value: string; onChange: (v: string) => void; autoComplete: string; autoFocus?: boolean; show?: boolean; onToggleShow?: () => void }) {
	return (
		<>
			<label htmlFor={props.id} className="auth-label">
				{props.label}
			</label>
			<div className="auth-input-row">
				<span className="caret">&gt;</span>
				<input
					id={props.id}
					name={props.id}
					type={props.type === "password" && !props.show ? "password" : "text"}
					autoComplete={props.autoComplete}
					autoCapitalize="off"
					autoCorrect="off"
					spellCheck={false}
					value={props.value}
					onChange={(e) => props.onChange(e.target.value)}
					autoFocus={props.autoFocus}
				/>
				{props.onToggleShow && (
					<button type="button" className="btn btn-small btn-ghost" onClick={props.onToggleShow} aria-pressed={props.show} aria-label={props.show ? "Hide password" : "Show password"}>
						{props.show ? "hide" : "show"}
					</button>
				)}
			</div>
		</>
	);
}

/** First visit: the person who opens the server first creates the one admin account. */
export function CreateAdminScreen({ onCreated, onExists }: { onCreated: (username: string) => void; onExists: () => void }) {
	const [username, setUsername] = useState("admin");
	const [password, setPassword] = useState("");
	const [repeat, setRepeat] = useState("");
	const [show, setShow] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const problem = newPasswordProblem(password, repeat);
	const valid = username.trim() !== "" && problem === undefined;
	return (
		<main className="auth-screen">
			<form
				className="auth-card"
				data-testid="create-admin"
				onSubmit={async (e) => {
					e.preventDefault();
					if (!valid || busy) return;
					setBusy(true);
					setError(null);
					const r = await authPost<{ user: { username: string } }>("setup", { username: username.trim(), password });
					setBusy(false);
					if (r.ok) onCreated(r.data.user.username);
					else if (r.status === 409) onExists();
					else setError(r.error);
				}}
			>
				<Brand />
				<h2 className="auth-title">Create the admin account</h2>
				<p className="dim small">This is the first visit: whoever creates the account here is Jeffi's admin. There is one account; you log in with it from every device.</p>
				{error && (
					<p className="auth-warn" role="alert">
						{error}
					</p>
				)}
				<Field id="username" label="Username" type="text" value={username} onChange={setUsername} autoComplete="username" autoFocus />
				<Field id="new-password" label={`Password (at least ${PASSWORD_MIN} characters)`} type="password" value={password} onChange={setPassword} autoComplete="new-password" show={show} onToggleShow={() => setShow((s) => !s)} />
				<Field id="repeat-password" label="Repeat the password" type="password" value={repeat} onChange={setRepeat} autoComplete="new-password" show={show} />
				{password !== "" && repeat !== "" && problem !== undefined && <p className="dim small amber">{problem}</p>}
				<button type="submit" className="btn btn-primary" disabled={!valid || busy}>
					{busy ? "Creating…" : "Create admin"}
				</button>
				<p className="dim small">Forgot it later? On the server: <code>node packages/server/src/main.ts reset-admin</code> (see the README).</p>
			</form>
		</main>
	);
}

export function LoginScreen({ notice, username: initialUsername, haAuthAvailable, onDone }: { notice?: string; username?: string; haAuthAvailable?: boolean; onDone: (state: AuthState) => void }) {
	const [username, setUsername] = useState(initialUsername ?? "");
	const [password, setPassword] = useState("");
	const [show, setShow] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const valid = username.trim() !== "" && password !== "";
	const localFields = (
		<>
			<Field id="username" label="Username" type="text" value={username} onChange={setUsername} autoComplete="username" autoFocus={!initialUsername && !haAuthAvailable} />
			<Field id="current-password" label="Password" type="password" value={password} onChange={setPassword} autoComplete="current-password" autoFocus={Boolean(initialUsername)} show={show} onToggleShow={() => setShow((s) => !s)} />
			<button type="submit" className="btn btn-primary" disabled={!valid || busy}>
				{busy ? "Logging in…" : "Log in"}
			</button>
		</>
	);
	return (
		<main className="auth-screen">
			<form
				className="auth-card"
				data-testid="login"
				onSubmit={async (e) => {
					e.preventDefault();
					if (!valid || busy) return;
					setBusy(true);
					setError(null);
					const r = await authPost<{ user: { username: string } }>("login", { username: username.trim(), password });
					setBusy(false);
					if (r.ok) onDone({ needsSetup: false, user: r.data.user });
					else if (r.status === 409) onDone({ needsSetup: true });
					else {
						setError(r.error);
						setPassword("");
					}
				}}
			>
				<Brand />
				<h2 className="auth-title">Log in</h2>
				{notice && !error && (
					<p className="auth-note" role="status">
						{notice}
					</p>
				)}
				{error && (
					<p className="auth-warn" role="alert">
						{error}
					</p>
				)}
				{haAuthAvailable ? (
					<>
						<a className="btn btn-primary auth-ha-btn" href={appPath("/api/auth/ha/start")} data-testid="ha-login-btn">
							Sign in with Home Assistant
						</a>
						<details className="auth-local-details" open={Boolean(initialUsername || error)}>
							<summary>Sign in with admin password</summary>
							{localFields}
						</details>
					</>
				) : (
					localFields
				)}
				<p className="dim small">Signed in for 30 days on this browser, renewed while you use it.</p>
			</form>
		</main>
	);
}

/** While the auth check waits. Empty at first, so an answer that comes at once flashes nothing. */
export function ConnectingScreen() {
	const [waiting, setWaiting] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setWaiting(true), 500);
		return () => clearTimeout(timer);
	}, []);
	return (
		<main className="auth-screen">
			<p className="dim" role="status">
				{waiting ? "Connecting…" : ""}
			</p>
		</main>
	);
}

/** The auth check was refused or got no answer, and waiting did not help. */
export function UnreachableScreen({ failure, ingress, onRetry }: { failure: { status: number; error: string }; ingress: boolean; onRetry: () => void }) {
	const card = noAnswerCard(failure, ingress);
	return (
		<main className="auth-screen">
			<div className="auth-card" data-testid="auth-unreachable">
				<Brand />
				<p className="auth-warn" role="alert">
					{card.text}
				</p>
				<button type="button" className="btn btn-primary" onClick={card.reload ? () => location.reload() : onRetry}>
					{card.reload ? "Reload the page" : "Try again"}
				</button>
			</div>
		</main>
	);
}
