/**
 * Applets in Home Assistant end to end: the app, a stand-in Core behind the Supervisor's proxy with an MQTT broker, and
 * the switch turned over the socket as the page does it.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { type App, startApp } from "../src/app.ts";
import { content } from "./applets-service-rig.ts";
import { realGuard } from "./brain-helpers.ts";
import { fauxModels, localHosts, removeDir, TestClient, tempDir, testConfig, waitFor } from "./helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const matches = (filter: string, topic: string) => new RegExp(`^${filter.replaceAll("+", "[^/]+").replace("/#", "/.*")}$`).test(topic);

/** Core with the MQTT integration: `mqtt/subscribe`, `mqtt.publish` and the broker's retained messages. */
async function mockCore() {
	const http = createServer((_req, res) => void res.writeHead(404).end());
	const wss = new WebSocketServer({ server: http });
	const retained = new Map<string, string>();
	/** While true, `mqtt.publish` fails. */
	const broker = { down: false };
	const published: { topic: string; payload: string; retain: boolean }[] = [];
	const subscriptions: { send: (event: unknown) => void; filter: string }[] = [];
	const message = (topic: string, payload: string, retain: boolean) => {
		for (const sub of subscriptions) if (matches(sub.filter, topic)) sub.send({ topic, payload, retain, qos: 0 });
	};
	wss.on("connection", (ws) => {
		ws.send(JSON.stringify({ type: "auth_required" }));
		ws.on("message", (raw) => {
			const msg = JSON.parse(String(raw)) as Record<string, any>;
			if (msg.type === "auth") return ws.send(JSON.stringify({ type: "auth_ok", ha_version: "2026.12.1" }));
			const results: Record<string, unknown> = { get_config: { version: "2026.12.1", time_zone: "UTC" }, get_states: [], "config/area_registry/list": [], "config/device_registry/list": [], "config/entity_registry/list": [] };
			if (broker.down && msg.type === "call_service" && msg.domain === "mqtt") return ws.send(JSON.stringify({ id: msg.id, type: "result", success: false, error: { code: "home_assistant_error", message: "no broker" } }));
			ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result: results[String(msg.type)] ?? {} }));
			if (msg.type === "mqtt/subscribe") {
				const sub = { filter: msg.topic as string, send: (event: unknown) => ws.send(JSON.stringify({ type: "event", id: msg.id, event })) };
				subscriptions.push(sub);
				for (const [topic, payload] of retained) if (matches(sub.filter, topic)) sub.send({ topic, payload, retain: true, qos: 0 });
			}
			if (msg.type === "call_service" && msg.domain === "mqtt") {
				const { topic, payload, retain } = msg.service_data as { topic: string; payload: string; retain: boolean };
				published.push({ topic, payload, retain });
				if (retain && payload === "") retained.delete(topic);
				else if (retain) retained.set(topic, payload);
				message(topic, payload, false);
			}
		});
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise<void>((done) => {
		for (const ws of wss.clients) ws.terminate();
		wss.close();
		http.close(() => done());
	}));
	const host = `127.0.0.1:${(http.address() as AddressInfo).port}`;
	return { retained, broker, published, subscriptions, message, endpoint: { httpBase: `http://${host}/core/api`, wsUrl: `ws://${host}/core/websocket` } };
}

async function start() {
	const core = await mockCore();
	const dir = await tempDir("jeffi-mqtt-");
	cleanups.push(() => removeDir(dir));
	const app: App = await startApp({ config: { ...testConfig(dir), supervisorToken: "sv-token" }, supervisorEndpoint: core.endpoint, guard: realGuard(dir), port: 0, bind: "127.0.0.1", modelSetup: fauxModels().setup, envFactory: localHosts(dir), webDist: join(dir, "no-web"), brain: { webAccessBin: null }, onReport: () => undefined, notify: { sinks: [], coalesceMs: 60_000 } });
	let closed = false;
	cleanups.push(() => (closed ? undefined : app.close()));
	await waitFor(() => app.runtime.ha.status().connected);
	// The add-on's admin comes from Home Assistant.
	const admin = app.runtime.auth.upsertHaUser({ haUserId: "ha-1", username: "sam", displayName: "Sam", isHaAdmin: true });
	const client = await TestClient.connect(app.url, `jeffi_session=${app.runtime.auth.createSession(admin.userId).id}`);
	cleanups.push(() => client.close());
	await client.next((f) => f.type === "hello");
	let revision = 0;
	const turn = async (enabled: boolean) => {
		const ack = await client.request({ type: "settings_save", section: "mqtt", revision: revision++, values: { enabled } });
		expect(ack).toMatchObject({ ok: true });
	};
	const close = async () => {
		closed = true;
		await app.close();
	};
	return { app, core, client, turn, close };
}

describe("applets in Home Assistant over MQTT", () => {
	it("goes from the switch to a device, a press, an input, two calls, a refused one, and off again", async () => {
		const s = await start();
		const { applets } = s.app.runtime;
		const draft = applets.draft(
			content(
				{ triggers: [{ kind: "button", key: "go", name: "Go" }, { kind: "call", input: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } }, { kind: "input", key: "hours" }], inputs: [{ type: "number", key: "hours", name: "Hours", default: 12 }], sensors: [{ kind: "sensor", key: "next", name: "Next" }] },
				'expose.sensor("next", ctx.trigger.kind); return ctx.trigger.data?.n ?? null',
			),
		);
		applets.approve(draft.id, draft);
		applets.start(draft.id, 1);
		await waitFor(() => s.core.subscriptions.length === 3);
		expect(s.core.published).toEqual([]);

		await s.turn(true);
		const status = () => [...s.core.retained].find(([topic]) => topic.endsWith("/status"))?.[1];
		await waitFor(() => status() === "online");
		const [configTopic, config] = [...s.core.retained].find(([topic]) => topic.startsWith("homeassistant/device/"))!;
		const device = JSON.parse(config) as { state_topic: string; components: Record<string, Record<string, string>> };
		expect(configTopic).toMatch(/^homeassistant\/device\/jeffi_[0-9a-f]{12}\/bin_day\/config$/);
		const state = () => JSON.parse(s.core.retained.get(device.state_topic)!) as { v: Record<string, unknown> };
		const runs = () => applets.runs(draft.id, { userId: 1, admin: true, wholeHome: true }).runs;
		const run = (count: number) => waitFor(() => runs().length === count && runs().every((r) => r.ok !== undefined), 5_000, `run ${count}`);

		s.core.message(device.components.button_go!.command_topic!, "PRESS", false);
		await run(1);
		await waitFor(() => state().v.sensor_next === "button");
		s.core.message(device.components.number_hours!.command_topic!, "7", false);
		await run(2);
		await waitFor(() => state().v.number_hours === 7 && state().v.sensor_next === "input");

		const base = device.state_topic.replace(/\/state$/, "");
		for (const [id, n] of [["first", 1], ["second", 2]] as const) s.core.message(`${base}/run`, JSON.stringify({ id, input: { n } }), false);
		s.core.message(`${base}/run`, JSON.stringify({ id: "third", input: {} }), false);
		const answer = (id: string) => s.core.retained.get(`${base}/answer/${id}`);
		await waitFor(() => answer("first") !== undefined && answer("second") !== undefined && answer("third") !== undefined, 5_000, "three answers");
		expect(JSON.parse(answer("first")!)).toMatchObject({ ok: true, result: 1 });
		expect(JSON.parse(answer("second")!)).toMatchObject({ ok: true, result: 2 });
		expect(JSON.parse(answer("third")!)).toEqual({ applet: "bin_day", ok: false, error: "input: /n missing" });
		await waitFor(() => s.core.published.filter((m) => m.topic.endsWith("/finished") && !m.retain).length === 4);

		await s.turn(false);
		await waitFor(() => s.core.retained.size === 0, 5_000, "a clean broker");
	});

	it("tells the open page that publishing fails, and that it works again", async () => {
		const s = await start();
		const page = (failing: boolean) => s.client.next((f) => f.type === "settings_view" && f.view.section === "mqtt" && (f.view.meta as { failing?: boolean }).failing === (failing || undefined), 5_000);
		s.core.broker.down = true;
		await s.turn(true);
		await page(true);
		s.core.broker.down = false;
		await page(false);
	});

	it("says `offline` before it stops", async () => {
		const s = await start();
		await s.turn(true);
		await waitFor(() => [...s.core.retained.values()].includes("online"));
		await s.close();
		expect([...s.core.retained.values()]).toEqual(["offline"]);
	});
});
