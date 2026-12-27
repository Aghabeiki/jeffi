/**
 * Applets on MQTT (src/applets/ha-mqtt.ts, mqtt-messages.ts): the device and state messages and what is published
 * when. The real service and event hub; Home Assistant and its broker are a map.
 */
import { describe, expect, it, vi } from "vitest";
import { SETTINGS_SPECS } from "../src/api/settings-sections.ts";
import { MESSAGE_MAX_BYTES } from "../src/applets/mqtt-messages.ts";
import { BASE, BUTTON, CALL, CONFIG, HOURS, INSTALL, SENSOR, STATE, mqttRig, quiet, until } from "./applets-mqtt-rig.ts";
import { content, fullRuns, SAM } from "./applets-service-rig.ts";

describe("the device and state messages", () => {
	it("makes one device with an entity of every kind, with fixed ids, and one state message they read", async () => {
		const rig = mqttRig();
		const id = rig.started(
			{ triggers: [BUTTON], sensors: [SENSOR, { kind: "binary_sensor", key: "due", name: "Due" }], inputs: [HOURS, { type: "text", key: "note", name: "Note", default: "" }, { type: "select", key: "mode", name: "Mode", default: "a", options: ["a", "b"] }] },
			'expose.sensor("next", "x".repeat(300), { colour: "blue" }); expose.binary("due", true)',
		);
		rig.service.trigger(id, "button");
		await rig.start();
		await rig.idle(id);
		const device = rig.json(CONFIG);
		expect(device).toMatchObject({ device: { identifiers: [`jeffi_${INSTALL}_bin_day`], name: "Jeffi · Bin day" }, origin: { name: "Jeffi" }, availability_topic: `${BASE}/status`, state_topic: STATE });
		const components = device.components as Record<string, Record<string, unknown>>;
		expect(Object.values(components).map((c) => c.default_entity_id).sort()).toEqual(rig.service.haApplets()[0]!.entities.map((e) => e.id).sort());
		expect(components.sensor_next).toMatchObject({ platform: "sensor", unique_id: `jeffi_${INSTALL}_sensor.applet_bin_day_next`, name: "Next bin", value_template: "{{ value_json.v.sensor_next }}", json_attributes_topic: STATE });
		expect(components.number_hours).toMatchObject({ min: -1e9, max: 1e9, step: 0.001, mode: "box", unit_of_measurement: "h", command_topic: `${BASE}/bin_day/input/hours` });
		expect(components.text_note).toMatchObject({ max: 255, command_topic: `${BASE}/bin_day/input/note` });
		expect(components.select_mode).toMatchObject({ options: ["a", "b"], command_topic: `${BASE}/bin_day/input/mode` });
		expect(components.button_refresh).toEqual({ platform: "button", unique_id: `jeffi_${INSTALL}_button.applet_bin_day_refresh`, default_entity_id: "button.applet_bin_day_refresh", name: "Refresh", command_topic: `${BASE}/bin_day/press/refresh`, payload_press: "PRESS" });
		expect(components.binary_sensor_due).toMatchObject({ payload_on: "True", payload_off: "False" });
		expect(components.binary_sensor_problem).toMatchObject({ device_class: "problem" });
		expect(rig.json(STATE)).toEqual({ v: { sensor_next: "x".repeat(255), binary_sensor_due: true, number_hours: 12, text_note: "", select_mode: "a", binary_sensor_problem: false }, a: { sensor_next: { colour: "blue", full: "x".repeat(300) } } });
		expect(rig.retained.get(`${BASE}/status`)).toBe("online");
		// The state is there before the entities that read it.
		expect(rig.published.map((m) => m.topic).indexOf(STATE)).toBeLessThan(rig.published.map((m) => m.topic).indexOf(CONFIG));
	});

	it("keeps names and values as data: no template holds any of them", async () => {
		const rig = mqttRig();
		const odd = `{{ 1 / 0 }} "quoted" {%`;
		const id = rig.started({ name: odd, triggers: [BUTTON], sensors: [{ kind: "sensor", key: "next", name: odd }] }, `expose.sensor("next", ${JSON.stringify(odd)})`);
		rig.service.trigger(id, "button");
		await rig.start();
		await rig.idle(id);
		const [slug] = rig.service.haApplets().map((a) => a.slug);
		const device = rig.json(`homeassistant/device/jeffi_${INSTALL}/${slug}/config`);
		expect(device.components.sensor_next.name).toBe(odd);
		expect(rig.json(`${BASE}/${slug}/state`).v.sensor_next).toBe(odd);
		for (const component of Object.values(device.components as Record<string, Record<string, string>>)) {
			for (const [key, value] of Object.entries(component)) if (key.endsWith("_template")) expect(value).toMatch(/^\{\{ value_json\.[av]\.[a-z0-9_]+( \| default\(\{\}\) \| tojson)? \}\}$/);
		}
	});

	it("leaves the attributes out of a state over 32 KB, and tells a result that is too large by its size", async () => {
		const rig = mqttRig();
		const id = rig.started({ triggers: [BUTTON, CALL], sensors: [SENSOR] }, 'expose.sensor("next", "ok", { big: "x".repeat(40000) }); return "y".repeat(40000)');
		rig.service.trigger(id, "button");
		await rig.start();
		await rig.idle(id);
		expect(rig.json(STATE)).toEqual({ v: { sensor_next: "ok", binary_sensor_problem: false }, a: {} });
		await rig.call({ id: "big", input: { n: 1 } });
		await rig.idle(id);
		expect(rig.answer("big")).toEqual({ applet: "bin_day", run_id: 2, ok: false, error: expect.stringMatching(/too large: 40\d{3} bytes/) });
		for (const message of rig.published) expect(Buffer.byteLength(message.payload)).toBeLessThanOrEqual(MESSAGE_MAX_BYTES);
	});
});

describe("what is published when", () => {
	it("publishes nothing while off, all when turned on, then only what changed, and clears it all when turned off", async () => {
		const rig = mqttRig({ enabled: false });
		const id = rig.started({ inputs: [HOURS] });
		rig.started({ name: "Other" });
		await rig.start();
		expect(rig.published).toEqual([]);
		await rig.turn(true);
		expect(rig.published.map((m) => m.topic)).toEqual([STATE, `${BASE}/other/state`, CONFIG, `homeassistant/device/jeffi_${INSTALL}/other/config`, `${BASE}/status`]);
		rig.published.length = 0;
		rig.service.setInput(id, "hours", 12);
		await rig.flush();
		expect(rig.published).toEqual([]);
		for (const hours of [1, 2, 3]) rig.service.setInput(id, "hours", hours);
		await rig.flush();
		expect(rig.published.map((m) => [m.topic, m.retain])).toEqual([[STATE, true]]);
		await rig.turn(false);
		expect([...rig.retained.keys()]).toEqual([]);
		rig.published.length = 0;
		rig.service.setInput(id, "hours", 9);
		await rig.flush();
		expect(rig.published).toEqual([]);
	});

	it("leaves nothing retained of an applet that is deleted, and no entity of a version that lost it", async () => {
		const rig = mqttRig();
		const id = rig.started({ sensors: [SENSOR] });
		await rig.start();
		const next = rig.approved(content({ name: "Bins", inputs: [HOURS] }), id);
		rig.service.start(id, next.version);
		await rig.flush();
		expect(Object.keys(rig.json(CONFIG).components).sort()).toEqual(["binary_sensor_problem", "number_hours"]);
		expect(rig.json(CONFIG).device.name).toBe("Jeffi · Bins");
		rig.published.length = 0;
		rig.service.delete(id, "Owner");
		await rig.flush();
		expect(rig.published.map((m) => [m.topic, m.payload])).toEqual([[CONFIG, ""], [STATE, ""]]);
		expect([...rig.retained.keys()]).toEqual([`${BASE}/status`]);
	});

	it("clears what arrives of an applet that is not there, and all of its own while off", async () => {
		const rig = mqttRig();
		rig.started();
		await rig.start();
		const gone = `homeassistant/device/jeffi_${INSTALL}/gone/config`;
		const before = rig.retained.get(CONFIG)!;
		rig.published.length = 0;
		for (const topic of [gone, `${BASE}/gone/state`, `${BASE}/gone/answer/old`]) await rig.receive(topic, "{}", true);
		await rig.receive("homeassistant/device/jeffi_other/x/config", "{}", true);
		await rig.receive(`jeffi/other/x/state`, "{}", true);
		await rig.receive(`${BASE}/gone/unknown`, "{}", true);
		await rig.receive(CONFIG, before, true);
		expect(rig.published.map((m) => [m.topic, m.payload])).toEqual([[gone, ""], [`${BASE}/gone/state`, ""], [`${BASE}/gone/answer/old`, ""]]);
		await rig.turn(false);
		rig.published.length = 0;
		await rig.receive(STATE, "{}", true);
		expect(rig.published.map((m) => [m.topic, m.payload])).toEqual([[STATE, ""]]);
	});

	it("publishes all again at a new connection and at Home Assistant's birth message, after `offline` before a change", async () => {
		const rig = mqttRig();
		rig.started();
		await rig.start();
		const all = rig.published.map((m) => m.topic);
		for (const again of [() => rig.receive("homeassistant/status", "online"), async () => {
			await rig.mqtt.offline();
			expect(rig.published.at(-1)).toEqual({ topic: `${BASE}/status`, payload: "offline", retain: true });
			// Nothing goes out until Home Assistant has taken the subscription again.
			rig.published.length = 0;
			await rig.receive("homeassistant/status", "online");
			expect(rig.published).toEqual([]);
			rig.home.ha.events.disconnected();
			rig.home.connect();
			await rig.flush();
		}]) {
			rig.published.length = 0;
			await again();
			expect(rig.published.map((m) => m.topic)).toEqual(all);
		}
		await rig.receive("homeassistant/status", "offline");
		expect(rig.published).toHaveLength(all.length);
	});

	it("says `offline` when it stops, unless it is off", async () => {
		const on = mqttRig();
		on.started();
		await on.start();
		await on.mqtt.stop();
		expect(on.retained.get(`${BASE}/status`)).toBe("offline");
		expect(on.timers.size).toBe(0);
		const off = mqttRig({ enabled: false });
		await off.start();
		await off.mqtt.stop();
		expect(off.published).toEqual([]);
	});

	it("sends everything again after a failed publish, waiting longer each time, and logs no message", async () => {
		const rig = mqttRig();
		const id = rig.started({ inputs: [HOURS] });
		await rig.start();
		const warn = quiet();
		rig.broker.failing = 2;
		rig.published.length = 0;
		rig.service.setInput(id, "hours", 3);
		await rig.flush();
		rig.service.setInput(id, "hours", 4);
		await rig.flush();
		expect(rig.published).toEqual([]);
		expect(rig.fire(1000)).toBe(1);
		await rig.flush();
		expect(rig.fire(2000)).toBe(1);
		await rig.flush();
		expect(rig.published.map((m) => m.topic)).toEqual([STATE, CONFIG, `${BASE}/status`]);
		expect(rig.json(STATE).v.number_hours).toBe(4);
		expect(warn.mock.calls.join()).not.toContain("SECRET");
		warn.mockRestore();
	});

	it("says that Home Assistant has no MQTT, publishes nothing, and asks again, waiting longer up to a minute, until it has", async () => {
		const rig = mqttRig();
		rig.started({ inputs: [HOURS], triggers: [BUTTON, CALL] });
		rig.home.refusedEvents.add(`${BASE}/#`);
		const told = vi.fn();
		rig.mqtt.onStateChange(told);
		await rig.start();
		expect(rig.mqtt.meta()).toEqual({ blocker: "no-mqtt", topic: BASE, held: [], controls: 2, calls: 1 });
		expect(rig.published).toEqual([]);
		expect(told).toHaveBeenCalledTimes(1);
		// Soon at first: after a restart of Home Assistant, MQTT loads a little after the socket is open.
		for (const wait of [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]) {
			expect(rig.fire(wait)).toBe(1);
			await rig.flush();
		}
		// Refused again and again: the page knows already.
		expect(told).toHaveBeenCalledTimes(1);
		rig.home.refusedEvents.clear();
		expect(rig.fire(60_000)).toBe(1);
		await rig.flush();
		expect(rig.published.map((m) => m.topic)).toEqual([STATE, CONFIG, `${BASE}/status`]);
		expect(rig.mqtt.meta().blocker).toBeUndefined();
		expect(rig.fire(60_000)).toBe(0);
	});

	it("asks at once when turned on, and takes a message as the answer that came too late", async () => {
		const off = mqttRig({ enabled: false });
		off.started();
		off.home.refusedEvents.add(`${BASE}/#`);
		await off.start();
		off.home.refusedEvents.clear();
		await off.turn(true);
		expect(off.retained.get(`${BASE}/status`)).toBe("online");

		const late = mqttRig();
		late.started();
		late.home.lateEvents.add(`${BASE}/#`);
		await late.start();
		expect(late.published).toEqual([]);
		// Another subscription says nothing about this one.
		await late.receive("homeassistant/status", "online");
		expect([late.published, late.mqtt.meta().blocker]).toEqual([[], "no-mqtt"]);
		await late.receive(`${BASE}/bin_day/unknown`, "x");
		expect(late.retained.get(`${BASE}/status`)).toBe("online");
	});

	it("names the entities of others that hold an id of an applet", async () => {
		const rig = mqttRig({ enabled: false });
		rig.started({ sensors: [SENSOR], inputs: [HOURS] });
		rig.registry.entities = [{ entity_id: "sensor.applet_bin_day_next", platform: "jeffi" }, { entity_id: "binary_sensor.applet_bin_day_problem", platform: "mqtt" }, { entity_id: "sensor.other", platform: "jeffi" }];
		rig.registry.states = [{ entity_id: "number.applet_bin_day_hours" }, { entity_id: "binary_sensor.applet_bin_day_problem" }];
		expect(rig.mqtt.held().sort()).toEqual(["number.applet_bin_day_hours", "sensor.applet_bin_day_next"]);
		expect(rig.mqtt.meta().blocker).toBe("not-connected");
	});

	it("tells each run that ended, not retained, after its new states", async () => {
		const rig = mqttRig();
		const id = rig.started({ triggers: [BUTTON], sensors: [SENSOR] }, 'expose.sensor("next", "paper"); return "fine"');
		await rig.start();
		rig.published.length = 0;
		rig.service.trigger(id, "button");
		await rig.idle(id);
		expect(rig.published.map((m) => m.topic)).toEqual([STATE, `${BASE}/finished`]);
		expect(rig.published[1]).toMatchObject({ retain: false, payload: JSON.stringify({ applet: "bin_day", run_id: 1, ok: true, result: "fine" }) });
		rig.published.length = 0;
		rig.service.testRun(id, 1);
		await rig.idle(id);
		expect(rig.published).toEqual([]);
	});

	it("has nothing of a person and no secret value in any message", async () => {
		const rig = mqttRig();
		// One person shows it: each part and follow-up is a sandbox of its own.
		rig.people.splice(1);
		rig.service.secrets.set("api_key", "hunter2-secret-value");
		const id = rig.started(
			{ triggers: [BUTTON, CALL], secrets: ["api_key"], sensors: [SENSOR], personalFields: [{ type: "text", key: "station", name: "Station" }], followUps: [{ key: "mine", name: "Mine" }] },
			'const key = await secrets.get("api_key"); expose.sensor("next", key, { key }); return { key }',
			'if (ctx.trigger.kind === "follow_up") return "PERSONAL-LATER"; await later("10s", { key: "mine", data: "PERSONAL-DATA" }); return `PERSONAL ${person.fields.station}`',
		);
		rig.service.savePersonal(id, SAM, { station: "PERSONAL-FIELD" });
		await rig.start();
		await rig.call({ id: "one", input: { n: 1 } });
		await rig.idle(id);
		rig.advance(rig.clock.at + 11_000);
		await until(() => fullRuns(rig.service, id).length === 2);
		await rig.idle(id);
		const all = JSON.stringify(rig.published);
		expect(all).toContain("result");
		expect(all).not.toContain("PERSONAL");
		expect(all).not.toContain("hunter2");
	});
});

describe("publishes that overlap or fail", () => {
	it("makes one publish at a time, and sends what changed meanwhile after it", async () => {
		const rig = mqttRig();
		const id = rig.started({ inputs: [HOURS] });
		await rig.start();
		rig.broker.hold = true;
		rig.service.setInput(id, "hours", 1);
		await rig.flush();
		rig.service.setInput(id, "hours", 2);
		await rig.flush();
		expect(rig.broker.held).toHaveLength(1);
		await rig.release();
		expect(rig.json(STATE).v.number_hours).toBe(2);
	});

	it("sends no more of a pass that the switch has overtaken", async () => {
		const rig = mqttRig({ enabled: false });
		rig.started();
		rig.started({ name: "Other" });
		await rig.start();
		rig.broker.hold = true;
		await rig.turn(true);
		await rig.turn(false);
		rig.published.length = 0;
		await rig.release();
		// The one that was on its way, and its removal.
		expect(rig.published.map((m) => [m.topic, m.payload === ""])).toEqual([[STATE, false], [STATE, true]]);
		expect([...rig.retained.keys()]).toEqual([]);
	});

	it("says `offline` after the publish that is on its way, and waits 2 s at most", async () => {
		const rig = mqttRig();
		const id = rig.started({ inputs: [HOURS] });
		await rig.start();
		rig.published.length = 0;
		rig.broker.hold = true;
		rig.service.setInput(id, "hours", 1);
		await rig.flush();
		const said = rig.mqtt.offline();
		await rig.flush();
		expect(rig.broker.held).toHaveLength(1);
		await rig.release();
		await said;
		expect(rig.published.map((m) => m.topic)).toEqual([STATE, `${BASE}/status`]);

		const stuck = mqttRig();
		stuck.started();
		await stuck.start();
		stuck.broker.hold = true;
		let done = false;
		void stuck.mqtt.offline().then(() => (done = true));
		await stuck.flush();
		expect(done).toBe(false);
		expect(stuck.fire(2000)).toBe(1);
		await stuck.flush();
		expect(done).toBe(true);
	});

	it("clears what arrived although it was reported as failed", async () => {
		const rig = mqttRig();
		await rig.start();
		const warn = quiet();
		rig.broker.unanswered = 1;
		const id = rig.started();
		await rig.flush();
		expect(rig.retained.has(STATE)).toBe(true);
		rig.service.delete(id, "Owner");
		rig.fire(1000);
		await rig.flush();
		expect([...rig.retained.keys()]).toEqual([`${BASE}/status`]);
		warn.mockRestore();
	});

	it("says that publishing fails, until a pass gets through", async () => {
		const rig = mqttRig();
		const id = rig.started({ inputs: [HOURS] });
		await rig.start();
		const told = vi.fn();
		rig.mqtt.onStateChange(told);
		const warn = quiet();
		rig.broker.failing = 2;
		rig.service.setInput(id, "hours", 3);
		await rig.flush();
		expect(rig.mqtt.meta().failing).toBe(true);
		rig.fire(1000);
		await rig.flush();
		expect(rig.mqtt.meta().failing).toBe(true);
		expect(told).toHaveBeenCalledTimes(1);
		rig.fire(2000);
		await rig.flush();
		expect(rig.mqtt.meta().failing).toBeUndefined();
		expect(told).toHaveBeenCalledTimes(2);
		warn.mockRestore();
	});

	it("logs a failure once, however long publishing goes on failing", async () => {
		const rig = mqttRig();
		rig.started();
		const warn = quiet();
		rig.broker.failing = 10;
		await rig.start();
		for (const wait of [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000]) {
			expect(rig.fire(wait)).toBe(1);
			await rig.flush();
		}
		expect(warn).toHaveBeenCalledTimes(1);
		rig.fire(60_000);
		await rig.flush();
		expect(rig.mqtt.meta().failing).toBeUndefined();
		rig.broker.failing = 1;
		await rig.receive("homeassistant/status", "online");
		expect(warn).toHaveBeenCalledTimes(2);
		warn.mockRestore();
	});

	it("keeps the last 100 finished runs until they can be told", async () => {
		const rig = mqttRig();
		const id = rig.started({ triggers: [BUTTON] });
		rig.home.refusedEvents.add(`${BASE}/#`);
		await rig.start();
		for (let run = 0; run < 105; run++) {
			const runId = rig.service.beginRun({ appletId: id, version: 1, trigger: { kind: "button" }, test: false });
			rig.service.finishRun(runId, { ok: true, value: null, returned: null, steps: [], calls: [], callsLeftOut: 0, log: [], aiCalls: 0, aiTokens: 0 });
		}
		rig.home.refusedEvents.clear();
		rig.fire(1000);
		await rig.flush();
		const told = rig.published.filter((m) => m.topic === `${BASE}/finished`).map((m) => (JSON.parse(m.payload) as { run_id: number }).run_id);
		expect([told.length, told[0], told.at(-1)]).toEqual([100, 6, 105]);
	});

	it("is not turned on without a connection or while an id is held; off always is", async () => {
		const rig = mqttRig({ enabled: false });
		rig.started({ sensors: [SENSOR] });
		const save = (enabled: boolean) => () => SETTINGS_SPECS.mqtt.validate!({ enabled }, () => false, { runtime: { settings: rig.settings, appletsMqtt: rig.mqtt } } as never);
		expect(save(true)).toThrow("not connected");
		await rig.start();
		expect(save(true)).not.toThrow();
		rig.registry.entities = [{ entity_id: "sensor.applet_bin_day_next", platform: "jeffi" }];
		expect(save(true)).toThrow("sensor.applet_bin_day_next");
		expect(save(false)).not.toThrow();
	});
});
