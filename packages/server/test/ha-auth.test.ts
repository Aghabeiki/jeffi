import { CLOSE_UNAUTHORIZED } from "@jeffi/shared/protocol";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createScriptedGuard } from "./fallback-guard.ts";
import { type App, startApp } from "../src/app.ts";
import { fauxModels, localHosts, removeDir, tempDir, testConfig } from "./helpers.ts";

let app: App | undefined;
let dir: string | undefined;
afterEach(async () => {
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
});

/** A running server with an Ingress listener whose Supervisor is `peer` (the tests connect from 127.0.0.1). */
async function start(peer: string): Promise<App & { ingressUrl: string }> {
	dir = await tempDir("jeffi-ha-auth-");
	const { setup } = fauxModels();
	app = await startApp({
		config: testConfig(dir),
		guard: createScriptedGuard(),
		port: 0,
		bind: "127.0.0.1",
		ingressPort: 0,
		ingressPeer: peer,
		modelSetup: setup,
		envFactory: localHosts(dir),
		webDist: join(dir, "no-web"),
		onReport: () => undefined,
	});
	return app as App & { ingressUrl: string };
}

const REMOTE = { "x-remote-user-id": "ha-1", "x-remote-user-name": "alex", "x-remote-user-display-name": "Alex" };
const json = { "Content-Type": "application/json" };

function openWith(url: string, protocols: string[], headers: Record<string, string>, origin: string): Promise<{ first?: string; code?: number; status?: number }> {
	return new Promise((resolve) => {
		const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws`, protocols, { headers, origin });
		socket.once("message", (data) => {
			resolve({ first: (JSON.parse(String(data)) as { type: string }).type });
			socket.close();
		});
		socket.on("close", (code) => resolve({ code }));
		socket.on("unexpected-response", (_req, res) => resolve({ status: res.statusCode ?? 0 }));
		socket.on("error", () => undefined);
	});
}

describe("Supervisor Ingress listener", () => {
	it("authenticates from X-Remote-User-Id with no Set-Cookie; with Home Assistant unreachable the first person fails closed to member", async () => {
		const { url, ingressUrl } = await start("127.0.0.1");
		const state = await fetch(`${ingressUrl}/api/auth/state`, { headers: REMOTE });
		expect(state.status).toBe(200);
		expect(state.headers.get("set-cookie")).toBeNull();
		expect(await state.json()).toMatchObject({ ingress: true, needsSetup: false, user: { role: "member", username: "alex", displayName: "Alex", haUserId: "ha-1" } });
		const second = await fetch(`${ingressUrl}/api/auth/state`, { headers: { "x-remote-user-id": "ha-2", "x-remote-user-name": "robin" } });
		expect(await second.json()).toMatchObject({ user: { role: "member", username: "robin" } });
		expect((await fetch(`${ingressUrl}/api/auth/state`)).status).toBe(401);
		// No password login, no origins change by cookie: the Ingress listener has no such doors.
		const login = await fetch(`${ingressUrl}/api/auth/login`, { method: "POST", headers: { ...json, ...REMOTE }, body: "{}" });
		expect(login.status).toBe(404);
		expect(login.headers.get("set-cookie")).toBeNull();
		expect((await fetch(`${ingressUrl}/hooks/x`, { method: "POST", headers: REMOTE, body: "{}" })).status).toBe(405); // only the UI is served here: a POST has no handler
		// The integration's ping is on the direct listener only (503: Home Assistant is off here).
		expect((await fetch(`${url}/api/ha/ping`)).status).toBe(503);
		expect((await fetch(`${ingressUrl}/api/ha/ping`, { headers: REMOTE })).status).toBe(404);
		const health = await fetch(`${ingressUrl}/api/health`);
		expect(health.status).toBe(200);
		expect(health.headers.get("set-cookie")).toBeNull();
	});

	it("refuses a peer that is not the Supervisor with 403", async () => {
		const { ingressUrl } = await start("172.30.32.2");
		const res = await fetch(`${ingressUrl}/api/auth/state`, { headers: REMOTE });
		expect(res.status).toBe(403);
		expect(res.headers.get("set-cookie")).toBeNull();
		const ws = await openWith(ingressUrl, [], REMOTE, ingressUrl);
		expect(ws).toEqual({ status: 403 });
	});

	it("does not believe X-Remote-User-Id or X-Ingress-Path on :7420", async () => {
		const { url } = await start("127.0.0.1");
		const headers = { ...REMOTE, "x-ingress-path": "/api/hassio_ingress/abc" };
		expect((await fetch(`${url}/api/anything`, { headers })).status).toBe(401);
		const state = await (await fetch(`${url}/api/auth/state`, { headers })).json();
		expect(state).toMatchObject({ ingress: false });
		expect(state).not.toHaveProperty("user");
		// A WebSocket with the identity headers on :7420 gets the unauthorized close, never a hello.
		expect(await openWith(url, [], headers, url)).toEqual({ code: CLOSE_UNAUTHORIZED });
	});

	it("opens a WebSocket from the headers, and from a one-time Ingress ticket that :7420 refuses", async () => {
		const { url, ingressUrl } = await start("127.0.0.1");
		expect(await openWith(ingressUrl, ["jeffi.v1"], REMOTE, ingressUrl)).toEqual({ first: "hello" });
		// Another site's Origin is refused even with the right identity.
		expect(await openWith(ingressUrl, ["jeffi.v1"], REMOTE, "https://evil.example")).toEqual({ status: 403 });
		const issued = await fetch(`${ingressUrl}/api/auth/ws-ticket`, { method: "POST", headers: { ...json, ...REMOTE }, body: "{}" });
		expect(issued.status).toBe(200);
		expect(issued.headers.get("set-cookie")).toBeNull();
		const { ticket } = (await issued.json()) as { ticket: string };
		// Not accepted on the main listener.
		expect(await openWith(url, ["jeffi.v1", `jeffi.ticket.${ticket}`], {}, url)).toEqual({ code: CLOSE_UNAUTHORIZED });
		// A ticket (no identity headers: a proxy dropped them) opens the Ingress socket once.
		expect(await openWith(ingressUrl, ["jeffi.v1", `jeffi.ticket.${ticket}`], {}, ingressUrl)).toEqual({ first: "hello" });
		expect(await openWith(ingressUrl, ["jeffi.v1", `jeffi.ticket.${ticket}`], {}, ingressUrl)).toEqual({ code: CLOSE_UNAUTHORIZED });
	});

	it("closes an Ingress person's socket when an admin disables them", async () => {
		const { ingressUrl, runtime } = await start("127.0.0.1");
		await fetch(`${ingressUrl}/api/auth/state`, { headers: REMOTE });
		const member = (await (await fetch(`${ingressUrl}/api/auth/state`, { headers: { "x-remote-user-id": "ha-2", "x-remote-user-name": "robin" } })).json()) as { user: { userId: number } };
		const socket = new WebSocket(`${ingressUrl.replace(/^http/, "ws")}/ws`, ["jeffi.v1"], { headers: { "x-remote-user-id": "ha-2", "x-remote-user-name": "robin" }, origin: ingressUrl });
		await new Promise((resolve) => socket.once("message", resolve));
		const closed = new Promise<number>((resolve) => socket.on("close", (code) => resolve(code)));
		runtime.auth.updateUserPolicy(member.user.userId, { disabled: true });
		expect(await closed).toBe(CLOSE_UNAUTHORIZED);
		expect((await fetch(`${ingressUrl}/api/auth/state`, { headers: { "x-remote-user-id": "ha-2" } })).status).toBe(403);
	});
});

describe("roles on :7420", () => {
	it("blocks a member from changing the addresses with 403; an admin may", async () => {
		const { url, runtime } = await start("127.0.0.1");
		const admin = await runtime.auth.resetAdmin("owner", "test-password-0123456789");
		const member = runtime.auth.upsertHaUser({ haUserId: "ha-2", username: "robin", displayName: "Robin", isHaAdmin: false });
		const post = (cookie: string) => fetch(`${url}/api/auth/origins`, { method: "POST", headers: { ...json, Origin: url, cookie }, body: JSON.stringify({ origins: ["https://jeffi.example.com"] }) });
		expect((await post(`jeffi_session=${runtime.auth.createSession(member.userId).id}`)).status).toBe(403);
		expect((await fetch(`${url}/api/auth/origins`, { headers: { cookie: `jeffi_session=${runtime.auth.createSession(member.userId).id}` } })).status).toBe(403);
		const ok = await post(`jeffi_session=${runtime.auth.createSession(admin.userId).id}`);
		expect(ok.status).toBe(200);
		expect(await ok.json()).toMatchObject({ origins: ["https://jeffi.example.com"] });
	});
});

describe("member access on :7420", () => {
	it("refuses a member settings_save (self-promotion), settings export and /ws/terminal", async () => {
		const { url, runtime } = await start("127.0.0.1");
		const admin = await runtime.auth.resetAdmin("owner", "test-password-0123456789");
		const member = runtime.auth.upsertHaUser({ haUserId: "ha-2", username: "robin", displayName: "Robin", isHaAdmin: false });
		const cookie = `jeffi_session=${runtime.auth.createSession(member.userId).id}`;
		expect(runtime.auth.createSession(admin.userId).id).not.toBe("");
		expect((await fetch(`${url}/api/settings/export`, { headers: { cookie } })).status).toBe(403);

		const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws`, ["jeffi.v1"], { headers: { cookie }, origin: url });
		await new Promise((resolve) => socket.once("message", resolve));
		const ack = new Promise<{ ok: boolean; error?: string }>((resolve) =>
			socket.on("message", (data) => {
				const frame = JSON.parse(String(data)) as { type: string; reqId?: string; ok: boolean; error?: string };
				if (frame.type === "ack" && frame.reqId === "r1") resolve(frame);
			}),
		);
		socket.send(JSON.stringify({ type: "settings_save", reqId: "r1", section: "household", revision: 0, values: { users: [{ userId: member.userId, role: "admin" }] } }));
		expect(await ack).toMatchObject({ ok: false, error: "admin access required" });
		socket.close();
		expect(runtime.auth.actor(member.userId)?.role).toBe("member");

		const terminal = new WebSocket(`${url.replace(/^http/, "ws")}/ws/terminal`, ["jeffi.v1"], { headers: { cookie }, origin: url });
		terminal.on("error", () => undefined);
		expect(await new Promise<number>((resolve) => terminal.on("close", (code) => resolve(code)))).toBe(CLOSE_UNAUTHORIZED);
	});
});
