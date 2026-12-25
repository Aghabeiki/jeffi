/**
 * What the MQTT unit tests share: the publisher on the real service and event hub, with a map for Home Assistant's
 * broker and timers the test fires.
 */
import { expect, vi } from "vitest";
import { AppletMqtt, MQTT_SECTION } from "../src/applets/ha-mqtt.ts";
import { ADMIN, content, fullRuns, serviceRig } from "./applets-service-rig.ts";

export const INSTALL = "0a1b2c3d4e5f";
export const BASE = `jeffi/${INSTALL}`;
export const STATE = `${BASE}/bin_day/state`;
export const CONFIG = `homeassistant/device/jeffi_${INSTALL}/bin_day/config`;
export const HOLD = 'await tools.http("GET", "http://test.example/a")';
export const SENSOR = { kind: "sensor", key: "next", name: "Next bin" };
export const BUTTON = { kind: "button", key: "refresh", name: "Refresh" };
export const CALL = { kind: "call", input: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } };
export const HOURS = { type: "number", key: "hours", name: "Hours", default: 12, unit: "h" };

interface Published {
	topic: string;
	payload: string;
	retain: boolean;
}

const matches = (filter: string, topic: string) => new RegExp(`^${filter.replaceAll("+", "[^/]+").replace("/#", "/.*")}$`).test(topic);

export function mqttRig({ enabled = true } = {}) {
	const rig = serviceRig();
	const published: Published[] = [];
	const retained = new Map<string, string>();
	/** How many of the next publishes fail, or arrive and are still reported as failed; `hold`: none is answered until released. */
	const broker = { failing: 0, unanswered: 0, hold: false, held: [] as (() => void)[] };
	const release = async () => {
		broker.hold = false;
		for (const answer of broker.held.splice(0)) answer();
		await flush();
	};
	const registry = { entities: [] as { entity_id: string; platform: string }[], states: [] as { entity_id: string }[] };
	const ha = {
		events: rig.home.ha.events,
		status: () => ({ connected: rig.home.home.connected, source: "supervisor" as const }),
		snapshot: () => registry,
		callService: async (domain: string, service: string, data?: Record<string, unknown>) => {
			expect([domain, service]).toEqual(["mqtt", "publish"]);
			if (broker.failing > 0) {
				broker.failing--;
				throw Object.assign(new Error("payload SECRET-IN-ERROR"), { code: "home_assistant_error" });
			}
			const message = data as unknown as Published;
			if (broker.hold) await new Promise<void>((answer) => broker.held.push(answer));
			published.push(message);
			if (message.retain && message.payload === "") retained.delete(message.topic);
			else if (message.retain) retained.set(message.topic, message.payload);
			if (broker.unanswered > 0) {
				broker.unanswered--;
				throw Object.assign(new Error("timed out"), { code: "timeout" });
			}
		},
	};
	const timers = new Set<{ ms: number; run: () => void }>();
	const timer = (run: () => void, ms: number) => {
		const set = { ms, run };
		timers.add(set);
		return () => void timers.delete(set);
	};
	const mqtt = new AppletMqtt({ ha: ha as never, applets: rig.service, settings: rig.settings, install: INSTALL, timer });
	const fire = (ms: number) => {
		const due = [...timers].filter((t) => t.ms === ms);
		for (const t of due) {
			timers.delete(t);
			t.run();
		}
		return due.length;
	};
	/** Let everything that was gathered go out. */
	const flush = async () => {
		do await new Promise((wake) => setImmediate(wake));
		while (fire(250) > 0);
	};
	const turn = async (on: boolean) => {
		rig.settings.save(MQTT_SECTION, { enabled: on });
		await flush();
	};
	/** Connect to Home Assistant with the publisher started. */
	const start = async () => {
		rig.settings.save(MQTT_SECTION, { enabled });
		rig.service.listen();
		mqtt.start();
		rig.home.connect();
		await flush();
	};
	/** A message of the broker to whoever subscribed. */
	const deliver = (topic: string, payload: string, retain = false) => {
		for (const [id, filter] of rig.home.subscriptions) if (matches(filter, topic)) rig.home.ha.events.deliver(id, { topic, payload, retain, qos: 0 });
	};
	const receive = async (topic: string, payload: string, retain = false) => {
		deliver(topic, payload, retain);
		await flush();
	};
	const started = (settings: Record<string, unknown> = {}, run?: string, forPerson?: string) => {
		const { id, version } = rig.approved(content(settings, run, forPerson));
		rig.service.start(id, version);
		return id;
	};
	const json = (topic: string) => JSON.parse(retained.get(topic)!) as Record<string, any>;
	const idle = async (id: number) => {
		await until(() => !(rig.service.read(id, { userId: 1, admin: true, wholeHome: true }) as { running: boolean }).running && fullRuns(rig.service, id).every((r) => r.ok !== undefined));
		await flush();
	};
	const call = (request: unknown, slug = "bin_day") => receive(`${BASE}/${slug}/run`, typeof request === "string" ? request : JSON.stringify(request));
	const answer = (id: string, slug = "bin_day") => (retained.has(`${BASE}/${slug}/answer/${id}`) ? json(`${BASE}/${slug}/answer/${id}`) : undefined);
	return { ...rig, mqtt, published, retained, broker, release, registry, timers, fire, flush, turn, start, deliver, receive, started, json, idle, call, answer };
}

export async function until(done: () => boolean): Promise<void> {
	await vi.waitFor(() => expect(done()).toBe(true), { timeout: 900, interval: 2 });
}

export const quiet = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);
