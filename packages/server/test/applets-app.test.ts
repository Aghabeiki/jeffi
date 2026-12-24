/** Applets in the running daemon: who may send which frame, what reaches whose socket, boot and shutdown. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { APPLET_FRAME_TYPES, APPLET_MEMBER_FRAME_TYPES, type MemberApplet, type UserRole } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app.ts";
import { AppletService } from "../src/applets/service.ts";
import { HaClient } from "../src/ha/client.ts";
import type { OutgoingNotification } from "../src/notify/notifier.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { content } from "./applets-service-rig.ts";
import { realGuard } from "./brain-helpers.ts";
import { answer, boot, fauxModels, removeDir, sessionCookie, TestClient, tempDir, waitFor } from "./helpers.ts";

let app: App | undefined;
let dir: string | undefined;
let server: Server | undefined;
const clients: TestClient[] = [];

afterEach(async () => {
	for (const client of clients.splice(0)) client.close();
	await app?.close();
	app = undefined;
	server?.closeAllConnections();
	server?.close();
	server = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
	vi.restoreAllMocks();
});

type Request = Parameters<TestClient["request"]>[0];

const sent: OutgoingNotification[] = [];
const faux = fauxModels();

async function start() {
	dir ??= await tempDir("jeffi-applets-app-");
	sent.length = 0;
	app = await boot({ dataDir: dir, guard: realGuard(dir), faux, heartbeatMs: 50, notify: { sinks: [{ name: "test", send: async (n) => void sent.push(n) }], coalesceMs: 10 } });
	return app;
}

async function connect(cookie: string): Promise<TestClient> {
	const client = await TestClient.connect(app!.url, cookie);
	clients.push(client);
	await client.next((f) => f.type === "hello");
	return client;
}

function person(username: string, role: UserRole = "member") {
	const user = app!.runtime.auth.upsertHaUser({ haUserId: `ha-${username}`, username, displayName: username, isHaAdmin: false });
	if (role !== "member") app!.runtime.auth.updateUserPolicy(user.userId, { role });
	return { userId: user.userId, cookie: `jeffi_session=${app!.runtime.auth.createSession(user.userId).id}` };
}

/** Draft, approve and start. */
function started(settings: Record<string, unknown> = {}, run = "return 1", forPerson?: string): number {
	const { applets } = app!.runtime;
	const draft = applets.draft(content(settings, run, forPerson));
	applets.approve(draft.id, draft);
	applets.start(draft.id, 1);
	return draft.id;
}

const data = async <T>(client: TestClient, frame: Request): Promise<T> => {
	const ack = await client.request(frame);
	if (!ack.ok) throw new Error(ack.error);
	return ack.data as T;
};
const changes = (client: TestClient) => client.frames.filter((f) => f.type === "applets_changed").length;
const finished = (id: number) => waitFor(() => app!.runtime.applets.runs(id, ADMIN).runs.find((r) => r.ok !== undefined), 5_000, "a finished run");
const ADMIN = { userId: 1, admin: true, wholeHome: true };

describe("applets over the socket", () => {
	it("serves each account by its role as it is now, and never another person's part", async () => {
		await start();
		const admin = await connect(await sessionCookie(app!.url));
		const robin = person("robin");
		const kim = person("kim", "restricted");
		const lee = person("lee");
		app!.runtime.auth.updateUserPolicy(lee.userId, { disabled: true });
		const robinSocket = await connect(robin.cookie);
		const kimSocket = await connect(kim.cookie);
		const id = started(
			{ sensors: [{ kind: "sensor", key: "next", name: "Next bin" }], personalFields: [{ type: "text", key: "station", name: "Station" }] },
			'await expose.sensor("next", "SENSOR-VALUE")',
			"return `part of ${person.name} ${person.fields.station}`",
		);
		for (const client of [admin, robinSocket, kimSocket]) await client.next((f) => f.type === "applets_changed");

		await data(robinSocket, { type: "applet_fields", id, fields: { station: "ROBIN-STATION" } });
		await data(kimSocket, { type: "applet_fields", id, fields: { station: "KIM-STATION" }, userId: robin.userId } as unknown as Request);
		app!.runtime.applets.trigger(id, "schedule");
		await finished(id);

		const [forRobin] = await data<MemberApplet[]>(robinSocket, { type: "applet_list" });
		const forKim = await data<MemberApplet>(kimSocket, { type: "applet_read", id });
		expect(forRobin).toMatchObject({ sensors: [{ value: "SENSOR-VALUE" }], fields: { station: "ROBIN-STATION" }, result: { value: "part of robin ROBIN-STATION" } });
		expect(forKim).toMatchObject({ sensors: [], fields: { station: "KIM-STATION" }, result: { value: "part of kim KIM-STATION" } });
		const [run] = (await data<{ runs: { id: number }[] }>(admin, { type: "applet_runs", id })).runs;
		await data(admin, { type: "applet_run", runId: run!.id });
		await data(admin, { type: "applet_read", id });
		// Every enabled account has a part: the owner, robin and kim, not the disabled lee.
		expect(app!.runtime.applets.readRun(run!.id, ADMIN)!.parts).toHaveLength(3);

		// A part that fails with the person's own field in the message.
		const failing = started(
			{ name: "Failing", personalFields: [{ type: "text", key: "station", name: "Station" }] },
			"return 1",
			"throw new Error(`boom for ${person.name}: ${person.fields.station}`)",
		);
		await data(robinSocket, { type: "applet_fields", id: failing, fields: { station: "ROBIN-ERROR-FIELD" } });
		await data(kimSocket, { type: "applet_fields", id: failing, fields: { station: "KIM-ERROR-FIELD" } });
		app!.runtime.applets.trigger(failing, "schedule");
		await finished(failing);
		const [failed] = (await data<{ runs: { id: number }[] }>(admin, { type: "applet_runs", id: failing })).runs;
		await data(admin, { type: "applet_run", runId: failed!.id });
		await data(admin, { type: "applet_read", id: failing });
		await data(robinSocket, { type: "applet_read", id: failing });
		await data(kimSocket, { type: "applet_list" });

		// Everything each socket was ever sent.
		const seen = (client: TestClient) => JSON.stringify(client.frames);
		for (const hidden of ["ROBIN-STATION", "KIM-STATION", "part of robin", "part of kim", "boom for robin", "boom for kim", "ROBIN-ERROR-FIELD", "KIM-ERROR-FIELD"]) expect(seen(admin)).not.toContain(hidden);
		for (const hidden of ["KIM-STATION", "part of kim", "boom for kim", "KIM-ERROR-FIELD"]) expect(seen(robinSocket)).not.toContain(hidden);
		for (const hidden of ["ROBIN-STATION", "part of robin", "SENSOR-VALUE", "boom for robin", "ROBIN-ERROR-FIELD"]) expect(seen(kimSocket)).not.toContain(hidden);

		// Narrowed to a room while connected: the same socket loses the sensors.
		app!.runtime.auth.updateUserPolicy(robin.userId, { allowedAreas: ["kitchen"] });
		expect(await data<MemberApplet>(robinSocket, { type: "applet_read", id })).toMatchObject({ sensors: [] });
		app!.runtime.auth.updateUserPolicy(robin.userId, { allowedAreas: [] });
		expect((await data<MemberApplet>(robinSocket, { type: "applet_read", id })).sensors).toHaveLength(1);

		// Promoted on the open socket: an admin at once. Demoted again: the socket ends.
		app!.runtime.auth.updateUserPolicy(robin.userId, { role: "admin" });
		expect(await data(robinSocket, { type: "applet_read", id })).toHaveProperty("versions");
		await data(robinSocket, { type: "applet_stop", id });
		const closed = new Promise<number>((resolve) => robinSocket.socket.once("close", resolve));
		app!.runtime.auth.updateUserPolicy(robin.userId, { role: "member" });
		expect(await closed).toBe(4401);
	});

	it("tells a person's own sockets to read the applets again when their rooms or role change", async () => {
		await start();
		const admin = await connect(await sessionCookie(app!.url));
		const robin = person("robin");
		const kim = person("kim");
		const robinSockets = [await connect(robin.cookie), await connect(robin.cookie)];
		const others = [admin, await connect(kim.cookie)];
		for (const change of [{ allowedAreas: ["kitchen"] }, { allowedAreas: [] }, { role: "admin" as const }]) {
			const before = robinSockets.map(changes);
			app!.runtime.auth.updateUserPolicy(robin.userId, change);
			for (const [i, socket] of robinSockets.entries()) await waitFor(() => changes(socket) > before[i]!, 2_000, `applets_changed after ${JSON.stringify(change)}`);
			// An answered request: whatever was sent to the others before it has arrived.
			for (const socket of others) await data(socket, { type: "applet_list" });
			expect(others.map(changes)).toEqual([0, 0]);
		}
	});

	it("refuses every other applet frame from a member, and everything from a disabled or signed-out socket", async () => {
		await start();
		await connect(await sessionCookie(app!.url));
		const robin = person("robin");
		const kim = person("kim", "restricted");
		const id = started();
		for (const who of [robin, kim]) {
			const socket = await connect(who.cookie);
			for (const type of APPLET_FRAME_TYPES) {
				if (APPLET_MEMBER_FRAME_TYPES.includes(type)) continue;
				const ack = await socket.request({ type, id, version: 1, name: "a", value: "abcdef", runId: 1 } as unknown as Request);
				expect([type, ack.ok, ack.ok ? "" : ack.error]).toEqual([type, false, "admin access required"]);
			}
		}
		expect(app!.runtime.applets.secretList()).toEqual([]);
		expect(app!.runtime.applets.read(id, ADMIN)).toMatchObject({ on: true });

		const socket = await connect(robin.cookie);
		const closed = new Promise<number>((resolve) => socket.socket.once("close", resolve));
		app!.runtime.auth.updateUserPolicy(robin.userId, { disabled: true });
		expect(await closed).toBe(4401);

		const nobody = await TestClient.connect(app!.url, "jeffi_session=nobody");
		clients.push(nobody);
		expect(await new Promise<number>((resolve) => nobody.socket.once("close", resolve))).toBe(4401);
		expect(nobody.frames).toEqual([]);
	});

	it("audits an admin's change, and sends nothing about applets while idle", async () => {
		await start();
		const admin = await connect(await sessionCookie(app!.url));
		const audit = vi.spyOn(app!.runtime.guard, "audit");
		const id = started();
		await data(admin, { type: "applet_stop", id });
		expect(audit).toHaveBeenCalledWith(expect.objectContaining({ note: 'owner: stopped applet "Bin day"' }));
		await admin.next((f) => f.type === "applets_changed");
		await new Promise((r) => setTimeout(r, 400));
		const before = changes(admin);
		const beats = () => admin.frames.filter((f) => f.type === "heartbeat").length;
		const beat = beats();
		await waitFor(() => beats() >= beat + 8, 5_000, "heartbeats");
		expect(changes(admin)).toBe(before);
	});

	it("tells the admins once when an applet reaches its daily AI limit", async () => {
		await start();
		await connect(await sessionCookie(app!.url));
		faux.faux.setResponses([answer("hi")]);
		const id = started({ name: "Brief" }, 'return ai.text("x")');
		app!.runtime.applets.setDailyAiTokens(id, 1);
		app!.runtime.applets.trigger(id, "schedule");
		await finished(id);
		await waitFor(() => sent.length > 0, 5_000, "the notification");
		expect(sent).toMatchObject([{ category: "applet", title: "Brief stopped" }]);
		expect(sent[0]!.userId).toBeUndefined();
	});
});

describe("boot and shutdown", () => {
	it("listens once it has booted, and again after a restart", async () => {
		await start();
		const id = started({ triggers: [{ kind: "schedule", at: "07:00" }] });
		// Only a listened-to schedule says it has no time zone (there is no Home Assistant here).
		const waiting = () => (app!.runtime.applets.read(id, ADMIN) as { notConnected: unknown[] }).notConnected;
		expect(waiting()).toHaveLength(1);
		await app!.close();
		await start();
		expect(waiting()).toHaveLength(1);
	});

	it("closes applets before Home Assistant and the database, waits for no run, and calls that run interrupted", async () => {
		await start();
		const requests: unknown[] = [];
		server = createServer((req) => void requests.push(req));
		await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
		const id = started({ limits: { timeoutMs: 60_000 } }, `await tools.http("GET", "${url}"); await store.set("after", 1)`);
		app!.runtime.applets.trigger(id, "schedule");
		await waitFor(() => requests.length === 1, 5_000, "the applet's request");

		const order: string[] = [];
		const spy = <T extends object>(target: T, method: keyof T, what: string) => {
			const real = target[method] as (...args: unknown[]) => unknown;
			vi.spyOn(target as Record<string, (...args: unknown[]) => unknown>, method as string).mockImplementation(function (this: unknown, ...args) {
				order.push(what);
				return real.apply(this, args);
			});
		};
		spy(AppletService.prototype, "close", "applets");
		spy(HaClient.prototype, "stop", "home assistant");
		spy(SettingsStore.prototype, "close", "database");
		const warn = vi.spyOn(console, "warn");
		const since = Date.now();
		await app!.close();
		app = undefined;
		expect(Date.now() - since).toBeLessThan(10_000);
		expect(order.indexOf("applets")).toBe(0);
		expect(order).toContain("home assistant");
		expect(order).toContain("database");
		// The run ends after the database closed: that breaks nothing and records nothing.
		server.closeAllConnections();
		await new Promise((r) => setTimeout(r, 200));
		expect(warn.mock.calls.filter(([line]) => String(line).includes("[applets]"))).toEqual([]);

		await start();
		expect(app!.runtime.applets.runs(id, ADMIN).runs).toMatchObject([{ ok: false, error: "Interrupted by a restart" }]);
	});
});
