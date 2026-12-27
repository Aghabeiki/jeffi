/**
 * Settings → General, Browser, Notifications and Policy (Web search: SearchForm.tsx): forms in the same sheet as the other settings
 * screens. Each is built on the view the server last sent (with its revision), saves with that revision (a stale screen is
 * refused), and applies at once on the server: no restart. Secrets (the notification token) are typed
 * once, sent once and cleared; the view only says whether one is set and its last four characters.
 */
import type { BrowserMeta, BrowserValues, GeneralValues, Json, NotifyMeta, NotifyValues, SettingsView } from "@jeffi/shared/protocol";
import { useEffect, useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import { disablePush, enablePush, onPushChange, type PushState, pushState } from "../../lib/push.ts";
import type { OwnerScreenId } from "../../state/store.ts";
import { Loaded, SaveBar, Section, useDraft, useSaver } from "./owner-ui.tsx";
import { PolicyForm } from "./PolicyScreen.tsx";
import { copyText } from "../../lib/clipboard.ts";
import {
	type BrowserDraft, browserDirty, browserDraft, browserProblems, browserValues, capsNote, generalDirty, generalDraft, generalProblems, generalValues, type GeneralDraft, type GeneralTextField, type NotifyDraft, notifyDirty, notifyDraft, notifyProblems, notifyValues,
} from "./owner-lib.ts";
import { SearchForm } from "./SearchForm.tsx";
import { Field, SettingsSheet } from "./SettingsSheet.tsx";
import "./owner.css";

export function OwnerScreen({ screen }: { screen: OwnerScreenId }) {
	const connected = useAppState((s) => s.conn.phase === "connected");
	return (
		<SettingsSheet testId={`${screen}-screen`} offline={!connected}>
			{screen === "general" && <GeneralForm />}
			{screen === "search" && <SearchForm />}
			{screen === "browser" && <BrowserForm />}
			{screen === "notify" && <NotifyForm />}
			{screen === "policy" && <PolicyForm />}
		</SettingsSheet>
	);
}

// ------------------------------------------------------------------ General

function GeneralForm() {
	const view = useAppState((s) => s.settingsViews.general as SettingsView<GeneralValues> | undefined);
	return <Loaded section="general" what="the General settings" view={view}>{(v) => <GeneralBody view={v} />}</Loaded>;
}

function GeneralBody({ view }: { view: SettingsView<GeneralValues> }) {
	const ctl = useController();
	const saver = useSaver();
	const [d, setD, reset, adopt] = useDraft(view, (v) => generalDraft(v.values), (v, x) => generalDirty(v.values, x));
	const problems = generalProblems(d);
	const dirty = generalDirty(view.values, d);
	const set = (patch: Partial<GeneralDraft>) => setD((x) => ({ ...x, ...patch }));
	const field = (key: GeneralTextField, label: string, hint: string) => (
		<Field label={label} hint={hint} error={dirty ? problems[key] : undefined} id={`general-${key}`}>
			<input id={`general-${key}`} type="text" inputMode={key === "name" ? "text" : "numeric"} value={d[key]} onChange={(e) => set({ [key]: e.target.value })} spellCheck={false} data-testid={`general-${key}`} />
		</Field>
	);
	return (
		<>
			<Section title="Agent" hint="Everything here applies as soon as you save.">
				{field("name", "Name", `What the app calls itself (title, header). Default: ${view.defaults!.name}.`)}
				{field("maxTurns", "Steps per reply", `How many tool rounds one reply may take before the agent stops and waits for “continue”. Default ${view.defaults!.maxTurns}.`)}
				{field("approvalTimeoutMinutes", "Approval timeout (minutes)", `A card nobody answers expires after this long and nothing runs. Default ${view.defaults!.approvalTimeoutMinutes}.`)}
				{field("subagentsMaxConcurrent", "Sub-agents at once", `Helpers running together across all chats; more wait their turn. Default ${view.defaults!.subagentsMaxConcurrent}.`)}
			</Section>
			<Section title="Idle compaction" hint="When a long chat has been idle for a while, its older part is summarised to free context. Main and Home are handled separately." testId="general-idle">
				<label className="owner-check">
					{/* Off hides the two numbers and puts their saved values back: a hidden wrong one can't keep Save off. */}
					<input type="checkbox" checked={d.compactIdle} onChange={(e) => set(e.target.checked ? { compactIdle: true } : { compactIdle: false, compactIdlePercent: String(view.values.compactIdlePercent), compactIdleMinutes: String(view.values.compactIdleMinutes) })} data-testid="general-compactIdle" />
					<span>Compact idle chats</span>
				</label>
				{d.compactIdle && (
					<div className="owner-pair">
						{field("compactIdlePercent", "At least % full", `Of the room left beside the prompt and tools. Default ${view.defaults!.compactIdlePercent}.`)}
						{field("compactIdleMinutes", "Minutes idle", `Time since its last run ended. Default ${view.defaults!.compactIdleMinutes}.`)}
					</div>
				)}
			</Section>
			<SaveBar
				{...saver}
				problem={Object.values(problems)[0]}
				dirty={dirty}
				onReset={reset}
				onSave={() => { const rev = view.revision; void saver.run(() => ctl.saveSettings("general", rev, { values: generalValues(d) as unknown as Json })).then((ok) => ok && adopt(rev)); }}
			/>
		</>
	);
}

// ------------------------------------------------------------------ Browser

function BrowserForm() {
	const view = useAppState((s) => s.settingsViews.browser as SettingsView<BrowserValues> | undefined);
	return <Loaded section="browser" what="the Browser settings" view={view}>{(v) => <BrowserBody view={v} />}</Loaded>;
}

function BrowserBody({ view }: { view: SettingsView<BrowserValues> }) {
	const ctl = useController();
	const saver = useSaver();
	const meta = view.meta as unknown as BrowserMeta;
	const [d, setD, reset, adopt] = useDraft(view, (v) => browserDraft(v.values), (v, x) => browserDirty(v.values, x));
	const problems = browserProblems(d, meta.caps);
	const dirty = browserDirty(view.values, d);
	const set = (patch: Partial<BrowserDraft>) => setD((x) => ({ ...x, ...patch }));
	const [copied, setCopied] = useState(false);
	const text = (key: "remoteHost" | "remotePort" | "remoteUser" | "remoteHostKey", label: string, placeholder?: string) => (
		<Field label={label} error={dirty ? problems[key] : undefined} id={`browser-${key}`}>
			<input id={`browser-${key}`} type="text" value={d[key]} onChange={(e) => set({ [key]: e.target.value })} spellCheck={false} autoComplete="off" {...(placeholder ? { placeholder } : {})} data-testid={`browser-${key}`} />
		</Field>
	);
	const num = (key: "maxSessions" | "idleMinutes" | "maxLifetimeMinutes" | "width" | "height" | "downloadMaxMB", label: string, hint?: string) => (
		<Field label={label} {...(hint ? { hint } : {})} error={dirty ? problems[key] : undefined} id={`browser-${key}`}>
			<input id={`browser-${key}`} type="text" inputMode="numeric" value={d[key]} onChange={(e) => set({ [key]: e.target.value })} data-testid={`browser-${key}`} />
		</Field>
	);
	return (
		<>
			<Section title="Browser" hint="A sandboxed browser the agent can drive for web UIs. It starts on demand; switching it off stops running browsers.">
				<label className="owner-check">
					<input type="checkbox" checked={d.enabled} onChange={(e) => set({ enabled: e.target.checked })} data-testid="browser-enabled" />
					<span>Let the agent use a browser</span>
				</label>
				<label className="owner-check">
					<input type="checkbox" checked={d.allowUnattended} onChange={(e) => set({ allowUnattended: e.target.checked })} data-testid="browser-allowUnattended" />
					<span>Also in unattended runs</span>
				</label>
			</Section>
			<Section title="Where browsers run" hint="Run browser containers on this host, or over SSH on a separate Docker host running the remote gatekeeper.">
				<div className="owner-choices" role="radiogroup" aria-label="Where browsers run">
					{(["local", "remote"] as const).map((mode) => (
						<label key={mode} className={`owner-choice ${d.mode === mode ? "owner-choice-on" : ""}`}>
							<input type="radio" name="browser-mode" checked={d.mode === mode} onChange={() => set({ mode })} data-testid={`browser-mode-${mode}`} />
							<span className="owner-choice-label">{mode === "local" ? "This host (local gatekeeper / Docker)" : "Remote gatekeeper (SSH)"}</span>
						</label>
					))}
				</div>
				{d.mode === "remote" && (
					<>
						<Field label="Jeffi's SSH public key" hint="Set this as AUTHORIZED_KEY on the remote gatekeeper container." id="browser-agentPublicKey">
							<div className="hosts-agentkey-row">
								<code className="hosts-pubkey" id="browser-agentPublicKey" data-testid="browser-agentPublicKey">{meta.agentPublicKey ?? "Jeffi's SSH key could not be created"}</code>
								{meta.agentPublicKey && (
									<button type="button" className="btn btn-small btn-ghost" onClick={() => void copyText(meta.agentPublicKey!).then(setCopied)} data-testid="browser-copy-agentPublicKey">
										{copied ? "Copied" : "Copy"}
									</button>
								)}
							</div>
						</Field>
						{text("remoteHost", "Host or IP", "browser-host.local")}
						{text("remotePort", "SSH port")}
						{text("remoteUser", "SSH user")}
						{text("remoteHostKey", "Host public key", "ssh-ed25519 AAAA…")}
					</>
				)}
			</Section>
			<Section title="Limits" hint={<span data-testid="browser-caps">{capsNote(meta)}</span>}>
				{num("maxSessions", "Browsers at once", `1 to ${meta.caps.maxSessions}`)}
				{num("idleMinutes", "Close after idle (minutes)")}
				{num("maxLifetimeMinutes", "Longest life (minutes)", `1 to ${meta.caps.maxLifetimeMinutes}`)}
				{num("downloadMaxMB", "Largest download (MB)")}
				<div className="owner-pair">
					{num("width", "Viewport width")}
					{num("height", "Viewport height")}
				</div>
			</Section>
			<SaveBar
				{...saver}
				problem={Object.values(problems)[0]}
				dirty={dirty}
				onReset={reset}
				onSave={() => { const rev = view.revision; void saver.run(() => ctl.saveSettings("browser", rev, { values: browserValues(d) as unknown as Json })).then((ok) => ok && adopt(rev)); }}
			/>
		</>
	);
}

// ------------------------------------------------------------------ Notifications

function NotifyForm() {
	const view = useAppState((s) => s.settingsViews.notify as SettingsView<NotifyValues> | undefined);
	return <Loaded section="notify" what="the Notifications settings" view={view}>{(v) => <NotifyBody view={v} />}</Loaded>;
}

const PUSH_LABEL: Record<PushState, string> = {
	unsupported: "not supported in this browser",
	needs_install: "add Jeffi to the home screen first",
	denied: "blocked in browser settings",
	off: "off",
	on: "on",
};

function PushRow({ devices }: { devices: number }) {
	const ctl = useController();
	const connected = useAppState((s) => s.conn.phase === "connected");
	const [state, setState] = useState<PushState | "busy" | undefined>();
	const [error, setError] = useState<string | undefined>();
	useEffect(() => {
		const read = () =>
			void pushState()
				.then(setState)
				.catch(() => setState("unsupported"));
		read();
		return onPushChange(read);
	}, []);
	const on = state === "on";
	const toggle = async () => {
		setError(undefined);
		setState("busy");
		try {
			setState(on ? await disablePush(ctl) : await enablePush(ctl));
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
			setState(await pushState().catch(() => "off" as const));
		}
	};
	return (
		<Section title="This device" hint={`Approvals, failed runs and reports as push notifications. ${devices} device${devices === 1 ? " is" : "s are"} subscribed.`} testId="notify-push">
			{state === undefined ? null : state === "unsupported" ? (
				<p className="dim small">Push is not supported in this browser.</p>
			) : (
				<button type="button" className={`btn ${on ? "" : "btn-ghost"}`} role="switch" aria-checked={on} disabled={state === "busy" || state === "denied" || state === "needs_install" || !connected} onClick={() => void toggle()} data-testid="notify-push-toggle">
					Push on this device: {state === "busy" ? "…" : PUSH_LABEL[state]}
				</button>
			)}
			{error && <div className="red small">✗ {error}</div>}
		</Section>
	);
}

function NotifyBody({ view }: { view: SettingsView<NotifyValues> }) {
	const ctl = useController();
	const saver = useSaver();
	const token = view.secrets?.token ?? { set: false };
	const meta = view.meta as NotifyMeta | undefined;
	const [d, setD, reset, adopt] = useDraft(view, (v) => notifyDraft(v.values), (v, x) => notifyDirty(v.values, x));
	const problems = notifyProblems(d);
	const dirty = notifyDirty(view.values, d);
	const set = (patch: Partial<NotifyDraft>) => setD((x) => ({ ...x, ...patch }));
	return (
		<>
			<PushRow devices={meta?.pushDevices ?? 0} />
			<Section title="Outbound notifications" hint="Also post each notification to a URL: your own endpoint (JSON) or ntfy. Leave the URL empty to turn this off.">
				<Field label="URL" error={dirty ? problems.outboundUrl : undefined} id="notify-url">
					<input id="notify-url" type="url" value={d.outboundUrl} onChange={(e) => set({ outboundUrl: e.target.value })} spellCheck={false} autoComplete="off" data-testid="notify-url" />
				</Field>
				<Field label="Format" id="notify-format">
					<select id="notify-format" value={d.outboundFormat} onChange={(e) => set({ outboundFormat: e.target.value === "ntfy" ? "ntfy" : "json" })} data-testid="notify-format">
						<option value="json">JSON</option>
						<option value="ntfy">ntfy</option>
					</select>
				</Field>
				<Field label="Token (sent as a Bearer header)" hint={token.set ? `A token is saved (…${token.last4 ?? "····"}). Leave empty to keep it, or paste a new one.` : "Optional. Stored on the server and never shown again."} error={dirty ? problems.token : undefined} id="notify-token">
					<input id="notify-token" type="password" value={d.token} onChange={(e) => set({ token: e.target.value, clearToken: false })} autoComplete="off" spellCheck={false} placeholder={token.set ? "unchanged" : ""} data-testid="notify-token" />
					{token.set && (
						<button type="button" className="link-btn link-quiet" onClick={() => set({ clearToken: !d.clearToken, token: "" })} data-testid="notify-clear-token">
							{d.clearToken ? "Keep the saved token" : "Remove the saved token"}
						</button>
					)}
				</Field>
			</Section>
			<Section title="Heartbeat" hint="Jeffi pings this URL while it is healthy (healthchecks.io, Uptime Kuma push): if the pings stop, the monitor tells you Jeffi is down. Leave empty to turn it off.">
				<Field label="Heartbeat URL" error={dirty ? problems.heartbeatUrl : undefined} id="notify-heartbeat">
					<input id="notify-heartbeat" type="url" value={d.heartbeatUrl} onChange={(e) => set({ heartbeatUrl: e.target.value })} spellCheck={false} autoComplete="off" data-testid="notify-heartbeat" />
				</Field>
				<Field label="Every (seconds)" error={dirty ? problems.heartbeatIntervalSeconds : undefined} id="notify-interval">
					<input id="notify-interval" type="text" inputMode="numeric" value={d.heartbeatIntervalSeconds} onChange={(e) => set({ heartbeatIntervalSeconds: e.target.value })} data-testid="notify-interval" />
				</Field>
				{meta?.heartbeat?.lastError && <div className="red small">Last ping failed: {meta.heartbeat.lastError}</div>}
			</Section>
			<SaveBar
				{...saver}
				problem={Object.values(problems)[0]}
				dirty={dirty}
				onReset={reset}
				onSave={() => {
					const rev = view.revision;
					const trimmed = d.token.trim();
					const secrets: Record<string, string | null> | undefined = trimmed !== "" ? { token: trimmed } : d.clearToken ? { token: null } : undefined;
					void saver.run(() => ctl.saveSettings("notify", rev, { values: notifyValues(d) as unknown as Json, ...(secrets ? { secrets } : {}) })).then((ok) => {
						if (!ok) return;
						set({ token: "", clearToken: false });
						adopt(rev);
					});
				}}
			/>
		</>
	);
}