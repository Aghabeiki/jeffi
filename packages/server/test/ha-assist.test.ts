import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { type App, startApp } from "../src/app.ts";
import { compileOwnerPolicy } from "../src/config/policy.ts";
import { HA_ASSIST_TOKEN_SECRET, HA_SECTION, HA_TOKEN_SECRET } from "../src/ha/settings.ts";
import { createGuard, defaultPolicyDoc } from "../src/guard/index.ts";
import { HaMobileNotifySink } from "../src/notify/ha-mobile.ts";
import { Notifier, type OutgoingNotification } from "../src/notify/notifier.ts";
import { AuthStore } from "../src/auth/store.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { answer, fauxModels, localHosts, removeDir, tempDir, testConfig, toolCall, waitFor } from "./helpers.ts";

const HA_TOKEN = "ha-tok";
const ASSIST_TOKEN = "assist-secret";

class MockHa {
	readonly http: Server = createServer((_req, res) => void res.writeHead(404).end());
	readonly wss = new WebSocketServer({ server: this.http });
	sockets: WebSocket[] = [];
	services: { domain: string; service: string; data: Record<string, unknown> }[] = [];
	constructor() {
		this.wss.on("connection", (ws) => {
			this.sockets.push(ws);
			ws.send(JSON.stringify({ type: "auth_required" }));
			ws.on("message", (raw) => this.#onMessage(ws, JSON.parse(String(raw)) as Record<string, unknown>));
		});
	}
	#onMessage(ws: WebSocket, msg: Record<string, unknown>): void {
		if (msg.type === "auth") return void ws.send(JSON.stringify({ type: "auth_ok", ha_version: "2026.1.0" }));
		const reply = (result: unknown) => ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result }));
		switch (msg.type) {
			case "get_states": return reply([{ entity_id: "light.kitchen", state: "off", attributes: {} }, { entity_id: "lock.front_door", state: "locked", attributes: {} }]);
			case "config/area_registry/list": return reply([{ area_id: "kitchen", name: "Kitchen" }]);
			case "config/device_registry/list": return reply([{ id: "dev-kitchen", area_id: "kitchen" }]);
			case "config/entity_registry/list": return reply([{ entity_id: "light.kitchen", area_id: "kitchen" }, { entity_id: "lock.front_door", area_id: "kitchen" }]);
			case "get_services": return reply({ notify: { mobile_app_alex_phone: {}, mobile_app_robin_iphone: {} } });
			case "call_service": this.services.push({ domain: String(msg.domain), service: String(msg.service), data: (msg.service_data ?? {}) as Record<string, unknown> }); return reply({});
			default: return reply(null);
		}
	}
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const note = (over: Partial<OutgoingNotification> = {}): OutgoingNotification => ({ category: "approval", title: "t", body: "b", tag: "approval", url: "/", count: 1, at: 0, ...over });

describe("per-user notifications", () => {
	it("a member's approval goes to their own phone only; an unattended report to admins' phones and the owner sinks", async () => {
		const dir = await tempDir("jeffi-assist-notify-");
		const auth = new AuthStore(dir);
		cleanups.push(() => auth.close(), () => removeDir(dir));
		const admin = auth.upsertHaUser({ haUserId: "ha-1", username: "alex", displayName: "Alex", isHaAdmin: true });
		const robin = auth.upsertHaUser({ haUserId: "ha-2", username: "robin", displayName: "Robin", isHaAdmin: false });
		auth.updateUserPolicy(admin.userId, { notifyTarget: "notify.mobile_app_alex_phone" });
		auth.updateUserPolicy(robin.userId, { notifyTarget: "mobile_app_robin_iphone" });
		expect(auth.actor(admin.userId)?.notifyTarget).toBe("mobile_app_alex_phone");
		const calls: { service: string; data: unknown }[] = [];
		const ha = { status: () => ({ connected: true, source: "external" as const }), callService: async (_d: string, service: string, data?: Record<string, unknown>) => void calls.push({ service, data }) };
		const owner: OutgoingNotification[] = [];
		const ownerSink = { name: "owner", ownerOnly: true, send: async (n: OutgoingNotification) => void owner.push(n) };
		const notifier = new Notifier({ sinks: [ownerSink, new HaMobileNotifySink({ auth, ha: ha as never })], redact: (t) => t, coalesceMs: 1000, isAdmin: (id) => auth.actorById(id)?.role === "admin" });
		notifier.notify({ category: "approval", title: "Approval needed", body: "lock.unlock", userId: robin.userId, conversationId: "9" });
		notifier.notify({ category: "approval", title: "Approval needed", body: "bash", userId: admin.userId });
		await notifier.flush();
		expect(calls.map((c) => c.service).sort()).toEqual(["mobile_app_alex_phone", "mobile_app_robin_iphone"]);
		expect(owner.map((n) => n.userId)).toEqual([admin.userId]);
		expect(calls.find((c) => c.service === "mobile_app_robin_iphone")?.data).toMatchObject({ title: "Approval needed", data: { tag: "approval" } });
		expect((calls.find((c) => c.service === "mobile_app_robin_iphone")?.data as { data: Record<string, unknown> }).data).not.toHaveProperty("url");
		calls.length = 0;
		notifier.notify({ category: "vault", title: "Vault unlock needed", body: "x" });
		await notifier.flush();
		expect(calls.map((c) => c.service)).toEqual(["mobile_app_alex_phone"]);
		expect(owner.at(-1)?.category).toBe("vault");
		await new HaMobileNotifySink({ auth, ha: { ...ha, status: () => ({ connected: false, source: "none" as const }) } as never }).send(note({ userId: robin.userId }));
		auth.updateUserPolicy(robin.userId, { disabled: true });
		await new HaMobileNotifySink({ auth, ha: ha as never }).send(note({ userId: robin.userId }));
		expect(calls).toHaveLength(1);
		notifier.close();
	});
});

describe("Notifier rate limit", () => {
	it("a noisy member never rate-limits the admin's notifications", async () => {
		const sent: OutgoingNotification[] = [];
		const notifier = new Notifier({ sinks: [{ name: "s", send: async (n) => void sent.push(n) }], redact: (t) => t, coalesceMs: 1000, maxPerMinute: 2, now: () => 1000 });
		for (let i = 0; i < 10; i++) {
			notifier.notify({ category: "approval", title: `b${i}`, body: "x", userId: 2 });
			await notifier.flush();
		}
		notifier.notify({ category: "approval", title: "admin", body: "x", userId: 1 });
		await notifier.flush();
		expect(sent.filter((n) => n.userId === 2)).toHaveLength(2);
		expect(sent.filter((n) => n.userId === 1)).toHaveLength(1);
		notifier.close();
	});
});

async function startAssist() {
	const mock = new MockHa();
	await new Promise<void>((resolve) => mock.http.listen(0, "127.0.0.1", resolve));
	const dir = await tempDir("jeffi-assist-");
	const settings = SettingsStore.open(dir);
	settings.secrets.set(HA_TOKEN_SECRET, HA_TOKEN);
	settings.secrets.set(HA_ASSIST_TOKEN_SECRET, ASSIST_TOKEN);
	settings.save(HA_SECTION, { mode: "external", url: `http://127.0.0.1:${(mock.http.address() as AddressInfo).port}`, assistEnabled: true });
	settings.close();
	const { faux, setup } = fauxModels();
	const policy = compileOwnerPolicy(defaultPolicyDoc());
	const guard = createGuard({ source: () => policy, auditDir: join(mkdtempSync(join(tmpdir(), "assist-guard-")), "audit") });
	const app: App = await startApp({ config: testConfig(dir), guard, port: 0, bind: "127.0.0.1", modelSetup: setup, envFactory: localHosts(dir), webDist: join(dir, "no-web"), onReport: () => undefined, notify: { sinks: [], coalesceMs: 60_000 } });
	cleanups.push(() => removeDir(dir), () => new Promise<void>((r) => { for (const ws of mock.sockets) ws.terminate(); mock.wss.close(); mock.http.close(() => r()); }), () => app.close());
	await waitFor(() => app.runtime.ha.status().connected);
	const admin = app.runtime.auth.upsertHaUser({ haUserId: "ha-1", username: "alex", displayName: "Alex", isHaAdmin: true });
	const robin = app.runtime.auth.upsertHaUser({ haUserId: "ha-2", username: "robin", displayName: "Robin", isHaAdmin: false });
	app.runtime.auth.updateUserPolicy(admin.userId, { notifyTarget: "mobile_app_alex_phone" });
	app.runtime.auth.updateUserPolicy(robin.userId, { notifyTarget: "mobile_app_robin_iphone", canLocks: true, allowedAreas: ["kitchen"] });
	const post = (body: unknown, headers: Record<string, string> = { Authorization: `Bearer ${ASSIST_TOKEN}` }) =>
		fetch(`${app.url}/api/assist/process`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
	return { app, mock, faux, guard, admin, robin, post };
}

describe("POST /api/assist/process", () => {
	it("refuses when Assist is off or the token is wrong, and does not run a model for an unlinked speaker", async () => {
		const { app, faux, post } = await startAssist();
		faux.setResponses([answer("should not be used")]);
		expect((await post({ text: "hi", user_id: "ha-1" }, {})).status).toBe(401);
		expect((await post({ text: "hi", user_id: "ha-1" }, { Authorization: "Bearer nope" })).status).toBe(401);
		const unknown = await post({ text: "hi", user_id: "ha-stranger" });
		expect(await unknown.json()).toMatchObject({ response: expect.stringContaining("link your account"), conversation_id: "", linked: false });
		expect(await (await post({ text: "hi" })).json()).toMatchObject({ linked: false });
		expect(faux.state.callCount).toBe(0);
		app.runtime.settings.update(HA_SECTION, (v) => void (v.assistEnabled = false));
		expect((await post({ text: "hi", user_id: "ha-1" })).status).toBe(503);
	});

	it("caps an admin speaker to member tools and gives the room from device_id", async () => {
		const { app, faux, guard, admin, post } = await startAssist();
		for (const tool of ["bash", "ha_config", "vault_list", "memory_save"]) {
			expect(guard.evaluate({ tool, arguments: {}, origin: "interactive", conversationId: "c", callId: "k", userId: admin.userId, voice: true }).action).toBe("deny");
		}
		expect(guard.evaluate({ tool: "ha_config", arguments: { action: "config_check" }, origin: "interactive", conversationId: "c", callId: "k", userId: admin.userId }).action).not.toBe("deny");
		faux.setResponses([toolCall("ha_entities", { query: "kitchen" }, "c1"), answer("The **kitchen** light is off.")]);
		const res = await post({ text: "is the light on", user_id: "ha-1", device_id: "dev-kitchen" });
		const body = (await res.json()) as { response: string; conversation_id: string; pending_approval: boolean };
		expect(body).toMatchObject({ response: "The kitchen light is off.", pending_approval: false });
		const first = JSON.stringify((await app.runtime.conversation(body.conversation_id)!.then((c) => c!.entries({ order: "ascending" }, 10, undefined, undefined as never))).items[0]);
		expect(first).toContain("Room: Kitchen");
	});

	it("parks a lock call, pushes to the speaker's phone and answers at once", async () => {
		const { app, mock, faux, robin, post } = await startAssist();
		faux.setResponses([toolCall("ha_control", { service: "lock.unlock", entity_id: "lock.front_door" }, "c1"), answer("done")]);
		const started = Date.now();
		const res = await post({ text: "unlock the front door", user_id: "ha-2" });
		const body = (await res.json()) as { response: string; pending_approval: boolean; approval_id: string; conversation_id: string };
		expect(Date.now() - started).toBeLessThan(300);
		expect(body).toMatchObject({ response: "I sent an approval request to your phone.", pending_approval: true });
		expect(app.runtime.approvals.list(body.conversation_id)[0]).toMatchObject({ id: body.approval_id, requestedBy: robin.userId });
		await waitFor(() => mock.services.find((s) => s.service === "mobile_app_robin_iphone"));
		expect(mock.services.filter((s) => s.service === "mobile_app_alex_phone")).toHaveLength(0);
		expect(mock.services.find((s) => s.service === "mobile_app_robin_iphone")).toMatchObject({ domain: "notify", data: { title: "Approval needed" } });
	});

	it("parks an admin's voice lock call and pushes to the admin's phone", async () => {
		const { app, mock, faux, admin, post } = await startAssist();
		faux.setResponses([toolCall("ha_control", { service: "lock.unlock", entity_id: "lock.front_door" }, "c1"), answer("done")]);
		const body = (await (await post({ text: "unlock the front door", user_id: "ha-1" })).json()) as { pending_approval: boolean; conversation_id: string };
		expect(body.pending_approval).toBe(true);
		expect(app.runtime.approvals.list(body.conversation_id)[0]).toMatchObject({ requestedBy: admin.userId });
		await waitFor(() => mock.services.find((s) => s.service === "mobile_app_alex_phone"));
	});

	it("does not let another member continue someone else's private Assist chat", async () => {
		const { faux, post } = await startAssist();
		faux.setResponses([answer("one"), answer("two")]);
		const a = (await (await post({ text: "hi", user_id: "ha-1" })).json()) as { conversation_id: string };
		const b = (await (await post({ text: "hi", user_id: "ha-2", conversation_id: a.conversation_id })).json()) as { conversation_id: string };
		expect(b.conversation_id).not.toBe(a.conversation_id);
	});

	it("never repeats an older answer when a turn has no text", async () => {
		const { faux, post } = await startAssist();
		faux.setResponses([answer("first answer"), { role: "assistant", content: [], api: "faux", provider: "faux", model: "faux", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 0 } as never]);
		const one = (await (await post({ text: "hi", user_id: "ha-1" })).json()) as { response: string; conversation_id: string };
		const two = (await (await post({ text: "again", user_id: "ha-1", conversation_id: one.conversation_id })).json()) as { response: string };
		expect(one.response).toBe("first answer");
		expect(two.response).toBe("Sorry, I could not do that.");
	});

	it("runs a satellite without a user in its room only, never touching locks", async () => {
		const { app, faux, guard, post } = await startAssist();
		expect(guard.evaluate({ tool: "ha_control", arguments: { service: "lock.unlock", entity_id: "lock.front_door" }, origin: "interactive", conversationId: "c", callId: "k", satelliteAreaId: "kitchen" }).action).toBe("deny");
		expect(guard.evaluate({ tool: "ha_control", arguments: { service: "light.turn_on", entity_id: "light.kitchen" }, origin: "interactive", conversationId: "c", callId: "k", satelliteAreaId: "kitchen" }).action).not.toBe("deny");
		expect(guard.evaluate({ tool: "ha_control", arguments: { service: "light.turn_on", area_id: "bedroom" }, origin: "interactive", conversationId: "c", callId: "k", satelliteAreaId: "kitchen" }).action).toBe("deny");
		expect(guard.evaluate({ tool: "bash", arguments: {}, origin: "interactive", conversationId: "c", callId: "k", satelliteAreaId: "kitchen" }).action).toBe("deny");
		faux.setResponses([toolCall("ha_entities", { query: "kitchen" }, "c1"), answer("Done.")]);
		const ok = (await (await post({ text: "light on", device_id: "dev-kitchen" })).json()) as { response: string; conversation_id: string };
		expect(ok.response).toBe("Done.");
		const calls = faux.state.callCount;
		const none = (await (await post({ text: "light on", device_id: "dev-unknown" })).json()) as { response: string };
		expect(none.response).toContain("area");
		expect(faux.state.callCount).toBe(calls);
		app.runtime.settings.update(HA_SECTION, (v) => void (v.satelliteMode = "off"));
		expect(((await (await post({ text: "light on", device_id: "dev-kitchen" })).json()) as { response: string }).response).toContain("area");
		app.runtime.settings.update(HA_SECTION, (v) => void (v.mode = "off"));
		expect((await post({ text: "hi", device_id: "dev-kitchen" })).status).toBe(503);
	});
});
