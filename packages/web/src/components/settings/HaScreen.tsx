/**
 * Settings → Home Assistant: the connection (the add-on's Supervisor proxy, an external URL + token, or off) with its live
 * status, and Voice & Assist (the token Home Assistant's Jeffi integration uses, and how voice satellites are scoped).
 * Secrets are write-only: typed once, sent once, then only "saved (…last4)" shows.
 */
import type { HaConnectionMode } from "@jeffi/shared/protocol";
import { useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import { copyText } from "../../lib/clipboard.ts";
import { generateAssistToken, haDirty, haDraft, haProblem, haSecrets, haValues, type HaView } from "./ha-household-lib.ts";
import { LoadState, SaveBar, Section, useDraft, useSaver, useSectionLoad } from "./owner-ui.tsx";
import { Field, SettingsSheet } from "./SettingsSheet.tsx";
import "./owner.css";

const MODES: { id: HaConnectionMode; label: string }[] = [
	{ id: "auto", label: "Home Assistant Add-on (automatic)" },
	{ id: "external", label: "External Home Assistant URL" },
	{ id: "off", label: "Off" },
];

export function HaScreen() {
	const connected = useAppState((s) => s.conn.phase === "connected");
	const view = useAppState((s) => s.settingsViews.ha) as HaView | undefined;
	const loaded = view?.meta !== undefined;
	const load = useSectionLoad("ha", loaded, connected);
	return (
		<SettingsSheet testId="ha-screen" offline={!connected}>
			{view === undefined || view.meta === undefined ? <LoadState what="the Home Assistant settings" error={load.error} onRetry={load.retry} /> : <HaBody view={view} />}
		</SettingsSheet>
	);
}

function StatusCard({ view }: { view: HaView }) {
	const m = view.meta!;
	return (
		<Section title="Connection" testId="ha-status">
			<p className={`settings-hint ${m.connected ? "green" : "amber"}`} data-testid="ha-connected" data-active={m.connected}>
				{m.connected ? "● Connected" : "○ Disconnected"}
				{m.locationName ? ` · ${m.locationName}` : ""}
				{m.haVersion ? ` · Home Assistant ${m.haVersion}` : ""}
			</p>
			{m.connected && (
				<p className="dim small" data-testid="ha-counts">
					{m.entityCount} entities · {m.areaCount} areas
					{m.source === "supervisor" ? " · via the add-on" : m.source === "external" ? " · via the external URL" : ""}
				</p>
			)}
			{m.error && (
				<p className="small red" role="alert" data-testid="ha-error">
					{m.error}
				</p>
			)}
		</Section>
	);
}

function HaBody({ view }: { view: HaView }) {
	const ctl = useController();
	const saver = useSaver();
	const [d, setD, reset, adopt] = useDraft(view, haDraft, haDirty);
	const [copied, setCopied] = useState(false);
	const [generated, setGenerated] = useState(false);
	const dirty = haDirty(view, d);
	const problem = haProblem(view, d);
	const patch = (p: Partial<typeof d>) => setD((x) => ({ ...x, ...p }));
	return (
		<>
			<StatusCard view={view} />
			<Section title="Connection mode" hint="Inside the Home Assistant add-on the connection is automatic. Otherwise point Jeffi at your Home Assistant.">
				<Field label="Mode" id="ha-mode">
					<select id="ha-mode" value={d.mode} onChange={(e) => patch({ mode: e.target.value as HaConnectionMode })} data-testid="ha-mode">
						{MODES.map((m) => (
							<option key={m.id} value={m.id}>
								{m.label}
							</option>
						))}
					</select>
				</Field>
				{d.mode === "external" && (
					<>
						<Field label="Home Assistant URL" hint="For example http://homeassistant.local:8123" id="ha-url">
							<input id="ha-url" type="url" value={d.url} onChange={(e) => patch({ url: e.target.value })} spellCheck={false} autoComplete="off" placeholder="http://homeassistant.local:8123" data-testid="ha-url" />
						</Field>
						<Field label="Long-lived access token" hint={view.meta?.hasToken ? "Saved. Leave empty to keep it, or type a new one to replace it." : "Create one in your Home Assistant profile. Stored on the server and never shown again."} id="ha-token">
							<input id="ha-token" type="password" value={d.token} onChange={(e) => patch({ token: e.target.value })} autoComplete="new-password" spellCheck={false} placeholder={view.meta?.hasToken ? "unchanged" : ""} data-testid="ha-token" />
						</Field>
					</>
				)}
			</Section>
			{d.mode !== "off" && (
				<Section title="Jeffi integration" hint="One token connects the Jeffi integration in Home Assistant. Voice Assist uses it.">
					<Field label="Integration token" hint={view.meta?.hasAssistToken ? "Saved. Leave empty to keep it, or generate a new one." : "Paste this token into the Jeffi integration in Home Assistant."} id="ha-assist-token">
						<input id="ha-assist-token" type={generated ? "text" : "password"} value={d.assistToken} onChange={(e) => patch({ assistToken: e.target.value })} autoComplete="new-password" spellCheck={false} placeholder={view.meta?.hasAssistToken ? "unchanged" : ""} data-testid="ha-assist-token" />
					</Field>
					<div className="owner-actions">
						<button
							type="button"
							className="btn btn-small"
							onClick={() => {
								patch({ assistToken: generateAssistToken() });
								setGenerated(true);
								setCopied(false);
							}}
							data-testid="ha-assist-generate"
						>
							Generate token
						</button>
						{generated && d.assistToken !== "" && (
							<button
								type="button"
								className="btn btn-small"
								onClick={() => void copyText(d.assistToken).then((ok) => setCopied(ok))}
								data-testid="ha-assist-copy"
							>
								{copied ? "✓ Copied" : "Copy"}
							</button>
						)}
					</div>
					{generated && <p className="dim small">Copy it now and save: after saving it is never shown again.</p>}
				</Section>
			)}
			<Section title="Voice & Assist" hint="Lets Home Assistant's Assist (and voice satellites) talk to this agent through the Jeffi integration.">
				<label className="owner-check">
					<input type="checkbox" checked={d.assistEnabled} onChange={(e) => patch({ assistEnabled: e.target.checked })} data-testid="ha-assist-enabled" /> Enable Assist
				</label>
				<Field label="Voice satellites" id="ha-satellite">
					<select id="ha-satellite" value={d.satelliteMode} onChange={(e) => patch({ satelliteMode: e.target.value as "room" | "off" })} data-testid="ha-satellite">
						<option value="room">Room-scoped (physical voice satellites control their assigned room)</option>
						<option value="off">Require linked user account</option>
					</select>
				</Field>
			</Section>
			<SaveBar
				{...saver}
				problem={problem}
				dirty={dirty}
				onReset={() => {
					setGenerated(false);
					reset();
				}}
				onSave={() => {
					const rev = view.revision;
					void saver.run(() => ctl.saveSettings("ha", rev, { values: haValues(d), secrets: haSecrets(d) })).then((ok) => {
						if (!ok) return;
						patch({ token: "", assistToken: "" });
						setGenerated(false);
						adopt(rev);
					});
				}}
			/>
		</>
	);
}
