/** Settings → Voice: the switch for room speakers, and the next step in Home Assistant. */
import type { VoiceSettingsMeta } from "@jeffi/shared/protocol";
import { useAppState, useController } from "../../hooks.ts";
import { Loaded, SaveBar, Section, useDraft, useSaver } from "./owner-ui.tsx";
import { SettingsSheet } from "./SettingsSheet.tsx";
import { type VoiceStep, voiceStep, type VoiceView } from "./voice-lib.ts";
import "./owner.css";

const NEXT: Record<Exclude<VoiceStep, "in-use">, string> = {
	"no-app": "Voice works only when Jeffi runs as a Home Assistant app.",
	"not-connected": "Jeffi is not connected to the Home Assistant it runs in. Check Settings → Home Assistant.",
	"old-home-assistant": "Voice needs Home Assistant 2026.6 or newer. Update Home Assistant first.",
	off: "Turn voice on and save to set it up.",
	add: "In Home Assistant, open Settings → Devices & services. It shows “Wyoming Protocol: Jeffi”: click Add.",
	"announce-failed": "Home Assistant could not be told about Jeffi. Turn voice off and save, then turn it on and save again.",
	assistant: "Jeffi is added. If your speakers do not use it yet: in Home Assistant, open Settings → Voice assistants, create an assistant with Jeffi, and choose it on each speaker. Each speaker needs an area.",
};

export function VoiceScreen() {
	const connected = useAppState((s) => s.conn.phase === "connected");
	const view = useAppState((s) => s.settingsViews.voice) as VoiceView | undefined;
	return (
		<SettingsSheet testId="voice-screen" offline={!connected}>
			<Loaded section="voice" what="the voice settings" view={view}>
				{(v) => <VoiceForm view={v} />}
			</Loaded>
		</SettingsSheet>
	);
}

function VoiceForm({ view }: { view: VoiceView }) {
	const ctl = useController();
	const connected = useAppState((s) => s.conn.phase === "connected");
	const saver = useSaver();
	const [enabled, setEnabled, reset, adopt] = useDraft(view, (v) => v.values!.enabled, (v, d) => d !== v.values!.enabled);
	const meta = view.meta!;
	const step = voiceStep(view.values!, meta);
	const dirty = enabled !== view.values!.enabled;
	const save = async () => {
		if (await saver.run(() => ctl.saveSettings("voice", view.revision, { values: { enabled } }))) adopt(view.revision);
	};
	// Where voice cannot work there is nothing to switch on; a switch that is on can still be turned off.
	const switchable = meta.blocker === undefined || view.values!.enabled;
	return (
		<>
			<Section title="Room speakers" hint="Talk to Jeffi through the voice speakers in your rooms. A speaker acts only in its own room and switches lights and other devices there without asking, never locks, alarms or garage doors.">
				{switchable && (
					<label className="owner-check">
						<input type="checkbox" checked={enabled} disabled={!connected} onChange={(e) => { saver.clear(); setEnabled(e.target.checked); }} data-testid="voice-enabled" />
						<span>Answer room speakers</span>
					</label>
				)}
				{step === "in-use" ? <LastHeard last={meta.last!} /> : <p data-testid={`voice-step-${step}`}>{NEXT[step]}</p>}
			</Section>
			{switchable && <SaveBar {...saver} dirty={dirty} onSave={() => void save()} onReset={reset} />}
		</>
	);
}

function LastHeard({ last }: { last: NonNullable<VoiceSettingsMeta["last"]> }) {
	return (
		<div data-testid="voice-step-in-use">
			<p className="dim small">
				Last heard in {last.room}, {new Date(last.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
			</p>
			<p>“{last.text}”</p>
		</div>
	);
}
