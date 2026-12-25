import { describe, expect, it } from "vitest";
import { mockMqttView, saveMqttMock } from "../../mock/ha.ts";
import { mqttExposure, mqttStep, mqttSwitchable } from "./mqtt-lib.ts";

const meta = { topic: "jeffi/0a1b2c3d4e5f", held: [] as string[], controls: 3, calls: 0 };

describe("Settings → Home Assistant: applets over MQTT", () => {
	it("says one of: off, on, not publishing, no MQTT, refused with the entities, or not connected", () => {
		expect(mqttStep({ enabled: false }, meta)).toBe("off");
		expect(mqttStep({ enabled: true }, meta)).toBe("on");
		expect(mqttStep({ enabled: true }, { ...meta, blocker: "no-mqtt" })).toBe("no-mqtt");
		expect(mqttStep({ enabled: false }, { ...meta, held: ["sensor.applet_a_b"] })).toBe("refused");
		// On, it is not refused: it publishes.
		expect(mqttStep({ enabled: true }, { ...meta, held: ["sensor.applet_a_b"] })).toBe("on");
		expect(mqttStep({ enabled: true }, { ...meta, failing: true })).toBe("failing");
		expect(mqttStep({ enabled: false }, { ...meta, failing: true })).toBe("off");
		expect(mqttStep({ enabled: true }, { ...meta, held: ["sensor.applet_a_b"], blocker: "not-connected" })).toBe("not-connected");
	});

	it("cannot be turned on without a connection or while an id is held, and can always be turned off", () => {
		for (const blocked of [{ ...meta, blocker: "not-connected" as const }, { ...meta, held: ["sensor.x"] }]) {
			expect(mqttSwitchable({ enabled: false }, blocked)).toBe(false);
			expect(mqttSwitchable({ enabled: true }, blocked)).toBe(true);
		}
		expect(mqttSwitchable({ enabled: false }, { ...meta, blocker: "no-mqtt" })).toBe(true);
	});

	it("counts what everyone on the broker can use", () => {
		expect(mqttExposure({ enabled: true }, meta)).toBe("Everyone on your MQTT broker can read applet values and results, and use 3 buttons and inputs.");
		expect(mqttExposure({ enabled: false }, meta)).toBe("Once this is on, everyone on your MQTT broker can read applet values and results, and use 3 buttons and inputs.");
		expect(mqttExposure({ enabled: true }, { ...meta, controls: 1, calls: 2 })).toBe("Everyone on your MQTT broker can read applet values and results, use 1 button or input, and call 2 applets.");
	});

	it("is off until turned on, in the mock as on the server", () => {
		const view = mockMqttView();
		expect(view.values).toEqual({ enabled: false });
		expect(saveMqttMock(view, { type: "settings_save", reqId: "r", section: "mqtt", revision: 0, values: { enabled: true } })).toMatchObject({ revision: 1, values: { enabled: true } });
	});
});
