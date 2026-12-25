/** Settings → Home Assistant: the switch that shows applets there over MQTT. It applies at once. */
import { useAppState, useController } from "../../hooks.ts";
import { MQTT_TEXT, mqttExposure, mqttStep, mqttSwitchable, type MqttView } from "./mqtt-lib.ts";
import { Loaded, Section, useSaver } from "./owner-ui.tsx";

export function MqttBlock() {
	const view = useAppState((s) => s.settingsViews.mqtt) as MqttView | undefined;
	return (
		<Section title="Applets in Home Assistant" testId="mqtt-block">
			<Loaded section="mqtt" what="the applet settings" view={view}>
				{(v) => <MqttSwitch view={v} />}
			</Loaded>
		</Section>
	);
}

function MqttSwitch({ view }: { view: MqttView }) {
	const ctl = useController();
	const connected = useAppState((s) => s.conn.phase === "connected");
	const saver = useSaver();
	const values = view.values!;
	const meta = view.meta!;
	const step = mqttStep(values, meta);
	return (
		<>
			<label className="owner-check">
				<input
					type="checkbox"
					checked={values.enabled}
					disabled={!connected || saver.busy || !mqttSwitchable(values, meta)}
					onChange={(e) => void saver.run(() => ctl.saveSettings("mqtt", view.revision, { values: { enabled: e.target.checked } }))}
					data-testid="mqtt-enabled"
				/>
				<span>Show applets in Home Assistant (MQTT)</span>
			</label>
			<p className={step === "on" ? "green" : step === "off" ? "dim" : "amber"} role="status" data-testid={`mqtt-step-${step}`}>
				{MQTT_TEXT[step]}
			</p>
			{step === "refused" && (
				<ul className="small mqtt-held">
					{meta.held.map((id) => (
						<li key={id}>
							<code>{id}</code>
						</li>
					))}
				</ul>
			)}
			{saver.error && (
				<p className="red small" role="alert">
					✗ {saver.error}
				</p>
			)}
			<p className="dim small">{mqttExposure(values, meta)}</p>
			<p className="dim small">
				Topics start with <code data-testid="mqtt-topic">{meta.topic}</code>
			</p>
			{values.enabled && <p className="dim small">Turn this off before you uninstall Jeffi, or its devices stay in Home Assistant. Turning it off resets entity ids you changed.</p>}
		</>
	);
}
