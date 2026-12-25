/** Settings → Home Assistant, the applets block: what its one line says. */
import type { MqttSettingsMeta, MqttSettingsValues, SettingsView } from "@jeffi/shared/protocol";

export type MqttView = SettingsView<MqttSettingsValues> & { meta?: MqttSettingsMeta };

export type MqttStep = NonNullable<MqttSettingsMeta["blocker"]> | "refused" | "failing" | "on" | "off";

export const MQTT_TEXT: Record<MqttStep, string> = {
	"not-connected": "Jeffi is not connected to Home Assistant.",
	refused: "Refused. These entities already use an id of an applet. Rename or remove them first. If they come from the old Jeffi integration, remove that integration:",
	"no-mqtt": "Home Assistant has no MQTT. Add the MQTT integration under Devices & services, with a broker such as the Mosquitto app.",
	failing: "Jeffi could not publish to Home Assistant's MQTT. It keeps trying.",
	on: "On.",
	off: "Off.",
};

/** Without a connection nothing else is known; then what keeps it off, then what is wrong while it is on. */
export function mqttStep(values: MqttSettingsValues, meta: MqttSettingsMeta): MqttStep {
	if (meta.blocker === "not-connected") return "not-connected";
	// On already, another entity with an id does not stop it.
	if (!values.enabled && meta.held.length > 0) return "refused";
	return meta.blocker ?? (!values.enabled ? "off" : meta.failing ? "failing" : "on");
}

/** It cannot be turned on without the entity registry or while an id is held; off always works. */
export const mqttSwitchable = (values: MqttSettingsValues, meta: MqttSettingsMeta): boolean => values.enabled || (meta.blocker !== "not-connected" && meta.held.length === 0);

const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;

/** What the broker's users can do with what is shown, or could once it is. */
export function mqttExposure({ enabled }: MqttSettingsValues, { controls, calls }: MqttSettingsMeta): string {
	const uses = `use ${controls} ${controls === 1 ? "button or input" : "buttons and inputs"}`;
	const all = enabled ? "Everyone on your MQTT broker can" : "Once this is on, everyone on your MQTT broker can";
	return `${all} read applet values and results, ${calls === 0 ? `and ${uses}` : `${uses}, and call ${counted(calls, "applet")}`}.`;
}
