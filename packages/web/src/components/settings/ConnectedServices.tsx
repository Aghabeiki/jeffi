/**
 * Settings → Account → Connected services: the OAuth servers each person signs in to with their own account (the
 * list is theirs alone: the `mcp_oauth` frame goes to one person). Sign in sends this tab to the provider and back; a
 * sign-in that cannot come back to this app is finished by pasting the address the provider's last page shows. Tokens
 * never reach the browser.
 */
import type { McpConnectedService } from "@jeffi/shared/protocol";
import { useState } from "react";
import { useAppState, useController, useServerNow } from "../../hooks.ts";
import { startMcpSignIn } from "../../lib/mcp-signin.ts";
import { useAuth } from "../../state/auth.ts";
import { StatusDot } from "../bits.tsx";
import { expiresNote, redirectProblem, serviceDot, serviceStatusLabel, showConnectedServices, signInLabel } from "./connected-lib.ts";

export function ConnectedServices() {
	const role = useAuth().role;
	const services = useAppState((s) => s.mcpOAuth);
	if (!showConnectedServices(role, services)) return null;
	return (
		<section className="settings-section" id="account-connected" aria-labelledby="account-connected-h" data-testid="connected-services">
			<div className="settings-section-head">
				<h3 id="account-connected-h" tabIndex={-1}>
					Connected services
				</h3>
			</div>
			<p className="settings-hint">Tools that sign in with your own account. What you connect is yours alone: the agent uses it only when it works for you, and nobody else can see or use it.</p>
			<ul className="provs">
				{services!.map((s) => (
					<ServiceRow key={s.server} service={s} />
				))}
			</ul>
		</section>
	);
}

function ServiceRow({ service }: { service: McpConnectedService }) {
	const ctl = useController();
	const connected = useAppState((s) => s.conn.phase === "connected");
	const [busy, setBusy] = useState<"in" | "out" | "paste" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [pasteOpen, setPasteOpen] = useState(service.signIn === "paste");
	const [pasted, setPasted] = useState("");
	const now = useServerNow(30_000, service.status === "signed_in" && service.expiresAt !== undefined);
	const note = expiresNote(service, now);
	const problem = pasted.trim() === "" ? undefined : redirectProblem(pasted);
	const signIn = async () => {
		const paste = pasteOpen || service.signIn === "paste";
		setBusy("in");
		setError(null);
		// A provider (or paste fallback) that cannot return to this app opens beside it, synchronously before awaiting.
		const failure = await startMcpSignIn((server, opts) => ctl.mcpSignIn(server, undefined, opts), service.server, {
			paste,
			onPasteStarted: () => setPasteOpen(true),
		});
		setBusy(null);
		if (failure) setError(failure);
	};
	const signOut = async () => {
		setBusy("out");
		setError(null);
		const r = await ctl.mcpSignOut(service.server);
		setBusy(null);
		if (!r.ok) setError(r.error);
	};
	const finish = async () => {
		const bad = redirectProblem(pasted);
		if (bad) return setError(bad);
		setBusy("paste");
		setError(null);
		const r = await ctl.mcpSignIn(service.server, pasted.trim());
		setBusy(null);
		if (r.ok) {
			setPasted("");
			setPasteOpen(false);
		} else setError(r.error);
	};
	return (
		<li className="prov connected-service" data-testid={`connected-${service.server}`} data-status={service.status}>
			<div className="prov-line">
				<StatusDot status={serviceDot(service)} label={serviceStatusLabel(service)} />
				<span className="prov-name">{service.server}</span>
				<span className={`small ${service.status === "signed_in" ? "green" : service.status === "expired" ? "amber" : "dim"}`} data-testid={`connected-status-${service.server}`}>
					{serviceStatusLabel(service)}
					{note ? ` · ${note}` : ""}
				</span>
				<span className="prov-actions">
					<button type="button" className={`btn btn-small ${service.status === "signed_in" ? "" : "btn-primary"}`} disabled={!connected || busy !== null} onClick={() => void signIn()} data-testid={`connected-signin-${service.server}`}>
						{busy === "in" ? "Opening…" : signInLabel(service)}
					</button>
					{service.status === "signed_in" && (
						<button type="button" className="btn btn-small" disabled={!connected || busy !== null} onClick={() => void signOut()} data-testid={`connected-signout-${service.server}`}>
							{busy === "out" ? "Signing out…" : "Sign out"}
						</button>
					)}
				</span>
			</div>
			{service.url && (
				<div className="prov-sub dim">
					<code>{service.url}</code>
				</div>
			)}
			{service.lastError && (
				<p className="ep-error small" role="alert">
					{service.lastError}
				</p>
			)}
			<div className="prov-sub">
				<button type="button" className="link-btn small" aria-expanded={pasteOpen} onClick={() => setPasteOpen((v) => !v)} data-testid={`connected-paste-toggle-${service.server}`}>
					{pasteOpen ? "Hide the paste step" : "Paste the address instead"}
				</button>
			</div>
			{pasteOpen && (
				<div className="connected-paste" data-testid={`connected-paste-${service.server}`}>
					<ol className="small dim">
						<li>Press “{signInLabel(service)}” and approve access. It opens in a new tab if you are not returned here.</li>
						<li>The last page may not load: it points at this device (127.0.0.1). That is fine.</li>
						<li>
							Copy the address of that page (it starts with <code>http://127.0.0.1/callback</code>) and paste it here.
						</li>
					</ol>
					<input
						type="text"
						inputMode="url"
						aria-label={`Address the ${service.server} sign-in ended on`}
						value={pasted}
						onChange={(e) => setPasted(e.target.value)}
						placeholder="http://127.0.0.1/callback?code=…"
						autoComplete="off"
						autoCapitalize="off"
						spellCheck={false}
						data-testid={`connected-paste-input-${service.server}`}
					/>
					{problem && <p className="amber small">{problem}</p>}
					<div className="account-actions">
						<button type="button" className="btn btn-small" disabled={!connected || busy !== null || pasted.trim() === "" || problem !== undefined} onClick={() => void finish()} data-testid={`connected-paste-finish-${service.server}`}>
							{busy === "paste" ? "Finishing…" : "Finish sign-in"}
						</button>
					</div>
				</div>
			)}
			{error && (
				<p className="ep-error" role="alert" data-testid={`connected-error-${service.server}`}>
					{error}
				</p>
			)}
		</li>
	);
}
