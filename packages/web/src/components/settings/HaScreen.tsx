/**
 * Settings → Home Assistant: the connection (the add-on's Supervisor proxy, an external URL + token, or off) with its live
 * status, and the applets shown there over MQTT.
 * Secrets are write-only: typed once, sent once, then only "saved (…last4)" shows.
 */
import type { HaConnectionMode } from "@jeffi/shared/protocol";
import { useAppState, useController } from "../../hooks.ts";
import { haDirty, haDraft, haProblem, haSecrets, haValues, type HaView } from "./ha-household-lib.ts";
import { LoadState, SaveBar, Section, useDraft, useSaver, useSectionLoad } from "./owner-ui.tsx";
import { MqttBlock } from "./MqttBlock.tsx";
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
			{view === undefined || view.meta === undefined ? (
				<LoadState what="the Home Assistant settings" error={load.error} onRetry={load.retry} />
			) : (
				<>
					<HaBody view={view} />
					<MqttBlock />
				</>
			)}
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
						<Field label="Home Assistant URL" hint="As in your browser, for example http://homeassistant.local or http://homeassistant.local:8123" id="ha-url">
							<input id="ha-url" type="url" value={d.url} onChange={(e) => patch({ url: e.target.value })} spellCheck={false} autoComplete="off" placeholder="http://homeassistant.local" data-testid="ha-url" />
						</Field>
						<Field label="Long-lived access token" hint={view.meta?.hasToken ? "Saved. Leave empty to keep it, or type a new one to replace it." : "Create one in your Home Assistant profile. Stored on the server and never shown again."} id="ha-token">
							<input id="ha-token" type="password" value={d.token} onChange={(e) => patch({ token: e.target.value })} autoComplete="new-password" spellCheck={false} placeholder={view.meta?.hasToken ? "unchanged" : ""} data-testid="ha-token" />
						</Field>
					</>
				)}
			</Section>
			<SaveBar
				{...saver}
				problem={problem}
				dirty={dirty}
				onReset={reset}
				onSave={() => {
					const rev = view.revision;
					void saver.run(() => ctl.saveSettings("ha", rev, { values: haValues(d), secrets: haSecrets(d) })).then((ok) => {
						if (!ok) return;
						patch({ token: "" });
						adopt(rev);
					});
				}}
			/>
		</>
	);
}
