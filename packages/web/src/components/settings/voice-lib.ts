/** Settings → Voice: where the owner is in setting voice up, and what to do next. */
import type { SettingsView, VoiceSettingsMeta, VoiceSettingsValues } from "@jeffi/shared/protocol";

export type VoiceView = SettingsView<VoiceSettingsValues> & { meta?: VoiceSettingsMeta };

export type VoiceStep = NonNullable<VoiceSettingsMeta["blocker"]> | "off" | "add" | "announce-failed" | "assistant" | "in-use";

/** What stands in the way comes first, then the switch, then how far Home Assistant is set up. */
export function voiceStep(values: VoiceSettingsValues, meta: VoiceSettingsMeta): VoiceStep {
	if (meta.blocker !== undefined) return meta.blocker;
	if (!values.enabled) return "off";
	if (meta.last !== undefined) return "in-use";
	if (meta.added) return "assistant";
	return meta.announceFailed === true ? "announce-failed" : "add";
}

/** The menu's one word. */
export function voiceSummary(view: VoiceView | undefined): { text: string; tone?: "green" } {
	if (view?.values === undefined || view.meta === undefined) return { text: "…" };
	const step = voiceStep(view.values, view.meta);
	if (step === "in-use") return { text: "on", tone: "green" };
	if (step === "add" || step === "announce-failed" || step === "assistant") return { text: "set up" };
	return { text: step === "off" ? "off" : "unavailable" };
}
