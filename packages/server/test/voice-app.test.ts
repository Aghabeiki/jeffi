/**
 * Voice for room speakers end to end: a client that follows Home Assistant's order of events, the app, a stand-in Core
 * behind the Supervisor's proxy and a scripted model.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { getSettingsView, saveSettingsSection } from "../src/api/settings-sections.ts";
import { type App, startApp } from "../src/app.ts";
import { loadGuard } from "../src/config/guard.ts";
import { VOICE_SECTION } from "../src/ha/settings.ts";
import { SPOKEN } from "../src/ha/voice.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { answer, fauxModels, localHosts, removeDir, tempDir, testConfig, toolCall, waitFor } from "./helpers.ts";
import { ask, open, replyOf, wire } from "./wyoming-client.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllGlobals();
});

async function mockCore(version: string) {
	const http = createServer((_req, res) => void res.writeHead(404).end());
	const wss = new WebSocketServer({ server: http });
	const services: Record<string, unknown>[] = [];
	const registry: Record<string, unknown>[] = [
		{ entity_id: "light.kitchen", area_id: "kitchen" },
		{ entity_id: "light.bedroom", area_id: "bedroom" },
		{ entity_id: "lock.front_door", area_id: "kitchen" },
		{ entity_id: "light.hidden", area_id: "kitchen", options: { conversation: { should_expose: false } } },
		{ entity_id: "cover.plain", area_id: "kitchen" },
		{ entity_id: "assist_satellite.kitchen", device_id: "speaker" },
		{ entity_id: "assist_satellite.drawer" },
	];
	wss.on("connection", (ws) => {
		ws.send(JSON.stringify({ type: "auth_required" }));
		ws.on("message", (raw) => {
			const msg = JSON.parse(String(raw)) as Record<string, unknown>;
			if (msg.type === "auth") return ws.send(JSON.stringify({ type: "auth_ok", ha_version: version }));
			const results: Record<string, unknown> = {
				get_config: { version, location_name: "Home" },
				get_states: [{ entity_id: "light.kitchen", state: "off", attributes: {} }, { entity_id: "lock.front_door", state: "locked", attributes: {} }],
				"config/area_registry/list": [{ area_id: "kitchen", name: "Kitchen" }, { area_id: "bedroom", name: "Bedroom" }],
				"config/device_registry/list": [{ id: "speaker", area_id: "kitchen" }],
				"config/entity_registry/list": registry,
			};
			if (msg.type === "call_service") services.push(msg);
			ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result: results[String(msg.type)] ?? {} }));
		});
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise<void>((done) => {
		for (const ws of wss.clients) ws.terminate();
		wss.close();
		http.close(() => done());
	}));
	const host = `127.0.0.1:${(http.address() as AddressInfo).port}`;
	return { services, registry, endpoint: { httpBase: `http://${host}/core/api`, wsUrl: `ws://${host}/core/websocket` } };
}

/** The app under the default policy of Settings → Policy, which asks before a change on prod and staging. */
async function start({ version = "2026.12.1", unreadableRules = false }: { version?: string; unreadableRules?: boolean } = {}) {
	const core = await mockCore(version);
	const discovery: unknown[] = [];
	/** What the Supervisor answers the next announcements with, in order; then it takes them. */
	const refusals: (number | Promise<number>)[] = [];
	const real = fetch;
	vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (!url.startsWith("http://supervisor/")) return real(input, init);
		if (url.endsWith("/discovery")) {
			discovery.push(JSON.parse(String(init?.body)));
			const status = await refusals.shift();
			if (status !== undefined) return new Response("{}", { status });
		}
		return Response.json({ result: "ok", data: { slug: "a1b2c3d4_jeffi" } });
	});
	const dir = await tempDir("jeffi-voice-");
	cleanups.push(() => removeDir(dir));
	const { faux, setup } = fauxModels();
	if (unreadableRules) {
		SettingsStore.open(dir).close();
		const db = new DatabaseSync(join(dir, "jeffi.sqlite"));
		db.prepare("INSERT INTO settings (section, value, revision, updated_at) VALUES ('policy', '{', 1, 1)").run();
		db.close();
	}
	const guard = await loadGuard(testConfig(dir));
	const app: App = await startApp({ config: { ...testConfig(dir), supervisorToken: "sv-token" }, supervisorEndpoint: core.endpoint, guard, port: 0, bind: "127.0.0.1", voicePort: 0, voicePeer: "127.0.0.1", modelSetup: setup, envFactory: localHosts(dir), webDist: join(dir, "no-web"), onReport: () => undefined, notify: { sinks: [], coalesceMs: 60_000 } });
	cleanups.push(() => app.close());
	await waitFor(() => app.runtime.ha.status().connected);
	const port = app.api.voiceAddress()!.port;
	const on = () => app.runtime.settings.save(VOICE_SECTION, { enabled: true });
	/** A sentence as Home Assistant's conversation entity sends it. */
	const request = (text: string, over: { satellite?: string; conversation?: string } = {}) => {
		const satellite = "satellite" in over ? over.satellite : "assist_satellite.kitchen";
		return { text, context: { conversation_id: over.conversation ?? "01JTESTCONVERSATION", ...(satellite === undefined ? {} : { device_id: "speaker", satellite_id: satellite }) }, language: "en" };
	};
	const say = async (text: string, over?: Parameters<typeof request>[1]) => {
		const reply = await ask(port, "transcript", request(text, over));
		expect(reply?.type).toBe("handled");
		return String(reply!.data.text);
	};
	const chats = async () => (await app.runtime.listConversations()).filter((c) => c.voice === true);
	const entries = async (id: string) => (await (await app.runtime.conversation(id))!.entries({ order: "ascending" }, 20, undefined, undefined as never)).items;
	const view = async () => (await getSettingsView({ runtime: app.runtime }, "voice")).meta;
	return { app, core, faux, port, dir, discovery, refusals, on, say, request, chats, entries, view };
}

describe("voice over Wyoming", () => {
	it("is off until the owner turns it on, and keeps answering describe meanwhile", async () => {
		const s = await start();
		s.faux.setResponses([answer("should not be used")]);
		expect(await s.say("light on")).toBe(SPOKEN.off);
		expect((await ask(s.port, "describe"))?.type).toBe("info");
		expect(s.faux.state.callCount).toBe(0);
		expect(s.discovery).toEqual([]);
		s.on();
		await waitFor(() => s.discovery.length === 1);
		expect(s.discovery).toEqual([{ service: "wyoming", config: { uri: `tcp://a1b2c3d4-jeffi:${s.port}` } }]);
		s.app.runtime.settings.save(VOICE_SECTION, { enabled: false });
		expect(await s.say("light on")).toBe(SPOKEN.off);
		expect(s.discovery).toHaveLength(1);
	});

	it("has the answer to a save say whether Home Assistant could be told", async () => {
		const s = await start();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		cleanups.push(() => warn.mockRestore());
		const save = async (enabled: boolean) => {
			const frame = { type: "settings_save" as const, reqId: "r", section: "voice" as const, revision: s.app.runtime.settings.revision(VOICE_SECTION), values: { enabled } };
			return (await saveSettingsSection({ runtime: s.app.runtime }, frame, () => undefined)).meta;
		};
		// The Supervisor takes its time: the save waits for it.
		s.refusals.push(sleep(50).then(() => 403));
		expect(await save(true)).toMatchObject({ added: false, announceFailed: true });
		expect(warn.mock.calls.flat().join(" ")).toContain("the Supervisor answered 403");
		await save(false);
		expect(await save(true)).not.toHaveProperty("announceFailed");

		// A connection announces again, and its success takes the failure back.
		s.refusals.push(500);
		await save(true);
		expect(await s.view()).toHaveProperty("announceFailed", true);
		const before = s.discovery.length;
		await s.app.runtime.ha.reconfigure();
		await waitFor(() => s.discovery.length === before + 1);
		await s.app.runtime.voice.announced();
		expect(await s.view()).not.toHaveProperty("announceFailed");

		// An older announcement that ends late does not have the last word.
		let refuse = (): void => undefined;
		s.refusals.push(new Promise<number>((resolve) => (refuse = () => resolve(403))));
		s.on();
		await waitFor(() => s.discovery.length === before + 2);
		s.on();
		await sleep(30);
		refuse();
		await s.app.runtime.voice.announced();
		await sleep(30);
		expect(s.discovery).toHaveLength(before + 3);
		expect(await s.view()).not.toHaveProperty("announceFailed");

		// Once Home Assistant has Jeffi, a failure says nothing.
		s.refusals.push(403);
		s.core.registry.push({ entity_id: "conversation.jeffi", platform: "wyoming", original_name: "Jeffi" });
		await s.app.runtime.ha.reconfigure();
		await s.app.runtime.voice.announced();
		expect(await s.view()).toMatchObject({ added: true });
		expect(await s.view()).not.toHaveProperty("announceFailed");
	});

	it("archives the oldest speaker chats nobody owns, never one with an owner", async () => {
		const s = await start();
		s.on();
		const make = (title: string, over: { owner?: { userId: number; role: "admin"; canAutomations: boolean; visibility: "private" } } = {}) =>
			s.app.runtime.createConversation({ kind: "chat", title, source: "assist", memberTools: true, ...over });
		// The owned one is the oldest of all; then twenty that nobody owns, each newer than the one before.
		await make("owned", { owner: { userId: 1, role: "admin", canAutomations: false, visibility: "private" } });
		for (let i = 0; i < 20; i++) {
			await sleep(2);
			await make(`old ${i}`);
		}
		await sleep(2);
		s.faux.setResponses([answer("Hello.")]);
		expect(await s.say("hello")).toBe("Hello.");
		const left = async () => (await s.app.runtime.listConversations()).filter((c) => c.voice === true && c.archived !== true).map((c) => c.title);
		await waitFor(async () => !(await left()).includes("old 0"));
		const titles = await left();
		expect(titles).toHaveLength(21);
		expect(titles).toEqual(expect.arrayContaining(["owned", "old 1", "old 19", "Voice (Kitchen)"]));
	});

	it("runs a speaker in its room only, never touching locks, and goes on in the same chat", async () => {
		const s = await start();
		s.on();
		s.faux.setResponses([
			toolCall("ha_control", { service: "lock.unlock", entity_id: "lock.front_door" }, "c1"),
			toolCall("ha_control", { service: "light.turn_on", entity_id: "light.bedroom" }, "c2"),
			toolCall("bash", { command: "id" }, "c3"),
			toolCall("ha_control", { service: "light.turn_on", entity_id: "light.kitchen" }, "c4"),
			answer("The **kitchen** light is on."),
			answer("Still on."),
		]);
		expect(await s.say("open the door and light everything")).toBe("The kitchen light is on.");
		expect(s.core.services.map((c) => c.service_data ?? c.target)).toEqual([{ entity_id: ["light.kitchen"] }]);
		expect(await s.say("is it on")).toBe("Still on.");
		const [chat, ...more] = await s.chats();
		expect(more).toEqual([]);
		expect(chat).toMatchObject({ title: "Voice (Kitchen)" });
		const said = (await s.entries(chat!.id)).filter((e) => e.kind === "jeffi.user");
		expect(said.map((e) => e.data)).toEqual([
			{ requestId: expect.any(String), source: "assist", satelliteAreaId: "kitchen" },
			{ requestId: expect.any(String), source: "assist", satelliteAreaId: "kitchen" },
		]);
		expect(JSON.stringify(said[0])).toContain("Room: Kitchen [kitchen]");
		expect(await s.view()).toMatchObject({ added: false, last: { text: "is it on", room: "Kitchen" } });
		expect(await s.view()).not.toHaveProperty("blocker");
		s.core.registry.push({ entity_id: "conversation.jeffi", platform: "wyoming", original_name: "Jeffi" });
		await s.app.runtime.ha.reconfigure();
		expect(await s.view()).toMatchObject({ added: true });

		// What was said and answered is in no diagnostic log.
		await s.app.close();
		const logs = readdirSync(s.dir, { recursive: true, encoding: "utf8" }).filter((f) => f.startsWith("logs") && f.endsWith(".jsonl"));
		const text = logs.map((f) => readFileSync(join(s.dir, f), "utf8")).join("\n");
		expect(text).toContain("ha_control");
		for (const spoken of ["open the door", "is it on", "Still on", "kitchen light is on"]) expect(text).not.toContain(spoken);
	});

	it("switches a light of its room without asking, never one hidden from Assist", async () => {
		const s = await start();
		s.on();
		s.faux.setResponses([
			toolCall("ha_control", { service: "light.turn_on", entity_id: "light.hidden" }, "c1"),
			toolCall("ha_control", { service: "light.turn_on", area_id: "kitchen" }, "c2"),
			answer("The light is on."),
		]);
		expect(await s.say("light on")).toBe("The light is on.");
		expect(s.app.runtime.approvals.list()).toEqual([]);
		expect(s.core.services.map((c) => c.service_data ?? c.target)).toEqual([{ entity_id: ["light.kitchen"] }]);
	});

	it.each([
		["a cover without a device class", {}, { service: "cover.open_cover", entity_id: "cover.plain" }],
		["a light while the saved rules are unreadable", { unreadableRules: true }, { service: "light.turn_on", entity_id: "light.kitchen" }],
	])("parks %s and says that an admin must approve it, then starts a new chat", async (_what, options, call) => {
		const s = await start(options);
		s.on();
		s.faux.setResponses([toolCall("ha_control", call, "c1"), answer("Nothing is on.")]);
		expect(await s.say("do it")).toBe(SPOKEN.approval);
		expect(s.app.runtime.approvals.list()).toMatchObject([{ tool: "ha_control" }]);
		expect(s.app.runtime.approvals.list()[0]).not.toHaveProperty("requestedBy");
		expect(s.core.services).toEqual([]);
		expect(await s.say("is it on")).toBe("Nothing is on.");
		expect(await s.chats()).toHaveLength(2);
	});

	it("refuses a phone or browser, and a speaker without a room, without asking the model", async () => {
		const s = await start();
		s.on();
		s.faux.setResponses([answer("should not be used")]);
		expect(await s.say("light on", { satellite: undefined })).toBe(SPOKEN.notSpeaker);
		expect(await s.say("light on", { satellite: "assist_satellite.stranger" })).toBe(SPOKEN.notSpeaker);
		expect(await s.say("light on", { satellite: "assist_satellite.drawer" })).toBe(SPOKEN.noRoom);
		expect(s.faux.state.callCount).toBe(0);
		expect(await s.chats()).toEqual([]);
	});

	it("says what it waits for on the page before Home Assistant 2026.6", async () => {
		const s = await start({ version: "2026.5.4" });
		s.on();
		await sleep(30);
		expect(await s.view()).toMatchObject({ blocker: "old-home-assistant" });
		expect(s.discovery).toEqual([]);
	});

	it("ends a turn cleanly when its client leaves, and tells a waiting one that it restarts", async () => {
		const s = await start();
		s.on();
		let release = (): void => undefined;
		const held = new Promise<void>((resolve) => (release = resolve));
		s.faux.setResponses([
			async () => {
				await held;
				return answer("Nobody hears this.");
			},
			async () => {
				await held;
				return answer("Nor this.");
			},
		]);
		const gone = await open(s.port);
		gone.write(wire("transcript", s.request("first", { conversation: "a" })));
		await waitFor(() => s.faux.state.callCount === 1);
		gone.destroy();
		const waiting = await open(s.port);
		const reply = replyOf(waiting);
		waiting.write(wire("transcript", s.request("second", { conversation: "b" })));
		await waitFor(() => s.faux.state.callCount === 2);
		const closed = s.app.close();
		expect(await reply).toEqual({ type: "handled", data: { text: SPOKEN.restarting } });
		release();
		await closed;
	});
});
