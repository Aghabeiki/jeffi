import { createHash } from "node:crypto";
import net from "node:net";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { HaOAuthHandler } from "../src/auth/ha-oauth.ts";
import { planUserPatches } from "../src/auth/household.ts";
import { AuthHttp } from "../src/auth/http.ts";
import { IngressAuth } from "../src/auth/ingress.ts";
import { OriginPolicy } from "../src/auth/origins.ts";
import { AuthDisabledError, AuthError, AuthStore } from "../src/auth/store.ts";
import type { HaClient } from "../src/ha/client.ts";
import { HA_SECTION } from "../src/ha/settings.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { removeDir, tempDir } from "./helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

async function freshStore(now?: () => number): Promise<{ store: AuthStore; dir: string }> {
	const dir = await tempDir("jeffi-ha-auth-");
	const store = new AuthStore(dir, now);
	cleanups.push(async () => {
		store.close();
		await removeDir(dir);
	});
	return { store, dir };
}

const ha = (id: string, isHaAdmin: boolean, name = id) => ({ haUserId: id, username: name, displayName: name, isHaAdmin });

describe("multi-user AuthStore", () => {
	it("refuses a policy patch whose fields have the wrong type", async () => {
		const { store } = await freshStore();
		store.upsertHaUser(ha("a", true));
		const member = store.upsertHaUser(ha("b", false));
		for (const patch of [{ canLocks: "false" }, { disabled: "false" }, { role: "root" }, { allowedAreas: [""] }, { allowedDomains: "light" }, { notifyTarget: 5 }]) {
			expect(() => store.updateUserPolicy(member.userId, patch as never)).toThrow(AuthError);
		}
	});

	it("keeps the first person a member with an unlocked role while Home Assistant is unreachable, then makes the verified owner admin", async () => {
		const { store } = await freshStore();
		expect(store.upsertHaUser({ ...ha("a", false), haUnreachable: true }).role).toBe("member");
		expect(store.upsertHaUser({ ...ha("a", true) }).role).toBe("admin");
		expect(store.hasAdmin()).toBe(true);
	});

	it("the first Home Assistant admin becomes admin; everyone after is a member", async () => {
		const { store } = await freshStore();
		const first = store.upsertHaUser(ha("ha-1", true, "Alex"));
		const second = store.upsertHaUser(ha("ha-2", true, "Robin"));
		expect(first.role).toBe("admin");
		expect(second.role).toBe("member");
		expect(store.upsertHaUser(ha("ha-1", false, "Alex B")).userId).toBe(first.userId);
		expect(store.actor(first.userId)?.displayName).toBe("Alex B");
		// A name clash gets a suffix.
		expect(store.upsertHaUser(ha("ha-3", false, "Robin")).username).toBe("robin-2");
	});

	it("a non-admin first person is a member and no admin exists yet", async () => {
		const { store } = await freshStore();
		expect(store.upsertHaUser(ha("ha-1", false)).role).toBe("member");
		expect(store.hasAdmin()).toBe(false);
	});

	it("linkHaUser links an admin and refuses an id bound to someone else", async () => {
		const { store } = await freshStore();
		const admin = store.upsertHaUser(ha("ha-1", true));
		const member = store.upsertHaUser(ha("ha-2", false));
		expect(() => store.linkHaUser(admin.userId, "ha-2")).toThrow(/already belongs to another user/);
		expect(() => store.linkHaUser(member.userId, "ha-9")).toThrow(/only an active admin/);
		expect(() => store.linkHaUser(admin.userId, "ha-9")).toThrow(AuthError);
		expect(store.linkHaUser(admin.userId, "ha-1", "Owner").displayName).toBe("Owner");
	});

	it("linkHaUser binds a password admin to a Home Assistant person", async () => {
		const { store } = await freshStore();
		const admin = await store.resetAdmin("owner", "test-password-0123456789");
		const linked = store.linkHaUser(admin.userId, "ha-77", "Owner HA");
		expect(linked).toMatchObject({ userId: admin.userId, haUserId: "ha-77", hasPassword: true });
		expect(store.upsertHaUser(ha("ha-77", false)).userId).toBe(admin.userId);
	});

	it("revokeOthers ends only the calling person's other sessions", async () => {
		const { store } = await freshStore();
		const a = store.upsertHaUser(ha("ha-1", true));
		const b = store.upsertHaUser(ha("ha-2", false));
		const a1 = store.createSession(a.userId);
		store.createSession(a.userId);
		const b1 = store.createSession(b.userId);
		store.createSession(b.userId);
		expect(store.revokeOthers(a1.session.idHash)).toBe(1);
		expect(store.sessions(a.userId)).toHaveLength(1);
		expect(store.sessions(b.userId)).toHaveLength(2);
		expect(store.authenticate(b1.id)).toBeDefined();
		expect(store.revokeOthers("unknown")).toBe(0);
	});

	it("updateUserPolicy keeps one active admin and cuts sessions when a person is disabled or demoted", async () => {
		const { store } = await freshStore();
		const a = store.upsertHaUser(ha("ha-1", true));
		const b = store.upsertHaUser(ha("ha-2", false));
		const revoked: number[] = [];
		store.onUserRevoked((id) => revoked.push(id));
		expect(() => store.updateUserPolicy(a.userId, { disabled: true })).toThrow(/last active admin/);
		expect(() => store.updateUserPolicy(a.userId, { role: "member" })).toThrow(/last active admin/);
		const bSession = store.createSession(b.userId);
		// A member's areas change keeps the session and fires nothing.
		store.updateUserPolicy(b.userId, { allowedAreas: ["kitchen"], canLocks: true });
		expect(store.authenticate(bSession.id)?.actor).toMatchObject({ allowedAreas: ["kitchen"], canLocks: true });
		expect(revoked).toEqual([]);
		// Promote b, then a can be demoted: a's sessions end and the listener fires.
		store.updateUserPolicy(b.userId, { role: "admin" });
		const aSession = store.createSession(a.userId);
		store.updateUserPolicy(a.userId, { role: "member" });
		expect(revoked).toEqual([a.userId]);
		expect(store.authenticate(aSession.id)).toBeUndefined();
		// b is now the last admin; disabling a member ends sessions too.
		const c = store.upsertHaUser(ha("ha-3", false));
		store.createSession(c.userId);
		store.updateUserPolicy(c.userId, { disabled: true });
		expect(revoked).toEqual([a.userId, c.userId]);
		expect(store.sessions(c.userId)).toEqual([]);
		expect(() => store.upsertHaUser(ha("ha-3", false))).toThrow(AuthDisabledError);
		expect(() => store.updateUserPolicy(b.userId, { disabled: true })).toThrow(/last active admin/);
		expect(() => store.updateUserPolicy(b.userId, { notifyTarget: "script.evil" })).toThrow(/mobile_app/);
	});
});

describe("Ingress identity", () => {
	const fakeReq = (remote: string, headers: Record<string, string>) => ({ headers, socket: { remoteAddress: remote } }) as unknown as IncomingMessage;
	const ingressFor = (store: AuthStore, peer?: string) =>
		new IngressAuth({ store, listHaUsers: async () => [{ id: "u1", name: "Alex", is_owner: true, is_active: true, system_generated: false, group_ids: ["system-admin"] }], defaultMemberAreas: () => ["kitchen"], haAuthAvailable: () => false, ...(peer === undefined ? {} : { peer }) });

	it("only the Supervisor's address is believed; the first admin from HA, later people are members", async () => {
		const { store } = await freshStore();
		const ingress = ingressFor(store);
		expect(await ingress.resolve(fakeReq("10.0.0.5", { "x-remote-user-id": "u1" }))).toMatchObject({ status: 403 });
		expect(await ingress.resolve(fakeReq("172.30.32.2", {}))).toMatchObject({ status: 401 });
		expect(await ingress.resolve(fakeReq("172.30.32.2", { "x-remote-user-id": "bad id!" }))).toMatchObject({ status: 401 });
		const first = await ingress.resolve(fakeReq("::ffff:172.30.32.2", { "x-remote-user-id": "u1", "x-remote-user-name": "alex" }));
		expect(first).toMatchObject({ actor: { role: "admin", username: "alex" } });
		const second = await ingress.resolve(fakeReq("172.30.32.2", { "x-remote-user-id": "u2", "x-remote-user-name": "robin", "x-remote-user-display-name": "Robin" }));
		expect(second).toMatchObject({ actor: { role: "member", displayName: "Robin", allowedAreas: ["kitchen"] } });
		store.updateUserPolicy((second as { actor: { userId: number } }).actor.userId, { disabled: true });
		expect(await ingress.resolve(fakeReq("172.30.32.2", { "x-remote-user-id": "u2" }))).toMatchObject({ status: 403 });
	});

	it("an Ingress ticket is one-time, bound to its person, and dies with the person", async () => {
		const { store } = await freshStore();
		const ingress = ingressFor(store, "127.0.0.1");
		const resolved = await ingress.resolve(fakeReq("127.0.0.1", { "x-remote-user-id": "u1", "x-remote-user-name": "alex" }));
		const actor = (resolved as { actor: { userId: number } }).actor;
		let ticket = "";
		const res = { writeHead: () => undefined, end: (body: string) => void (ticket = (JSON.parse(body) as { ticket: string }).ticket) };
		ingress.handleAuth({ method: "POST", headers: {}, socket: { remoteAddress: "127.0.0.1" } } as never, res as never, "/api/auth/ws-ticket", actor as never);
		expect(ticket).not.toBe("");
		expect(ingress.ticketActor(ticket)?.userId).toBe(actor.userId);
		expect(ingress.ticketActor(ticket)).toBeUndefined();
	});
});

// ---------------------------------------------------------------- Home Assistant IndieAuth + PKCE

interface HttpResult {
	status: number;
	headers: IncomingMessage["headers"];
	body: string;
}
const get = (url: string, headers: Record<string, string> = {}): Promise<HttpResult> =>
	new Promise((resolve, reject) => {
		const req = request(url, { headers }, (res) => {
			let body = "";
			res.setEncoding("utf8");
			res.on("data", (c: string) => (body += c));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
		});
		req.on("error", reject);
		req.end();
	});

class MockHa {
	readonly http: Server;
	readonly tokenBodies: URLSearchParams[] = [];
	readonly wsAuth: string[] = [];
	port = 0;
	tokenOk = true;
	/** Hang up right after the token is accepted, before answering who the user is. */
	hangUpAfterAuth = false;
	person: Record<string, unknown> = { id: "ha-user-1", name: "Alex", is_owner: true, is_admin: true };

	constructor() {
		this.http = createServer((req, res) => {
			let body = "";
			req.on("data", (c: Buffer) => (body += c.toString()));
			req.on("end", () => {
				if (req.url !== "/auth/token" || req.method !== "POST") return void res.writeHead(404).end();
				this.tokenBodies.push(new URLSearchParams(body));
				if (!this.tokenOk) return void res.writeHead(400).end("{}");
				res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ access_token: "ha-access-token", token_type: "Bearer" }));
			});
		});
		new WebSocketServer({ server: this.http, path: "/api/websocket" }).on("connection", (ws) => {
			ws.send(JSON.stringify({ type: "auth_required" }));
			ws.on("message", (raw) => {
				const msg = JSON.parse(String(raw)) as { type: string; id?: number; access_token?: string };
				if (msg.type === "auth") {
					this.wsAuth.push(String(msg.access_token));
					ws.send(JSON.stringify({ type: msg.access_token === "ha-access-token" ? "auth_ok" : "auth_invalid" }));
					if (this.hangUpAfterAuth) ws.close();
				} else if (msg.type === "auth/current_user") ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result: this.person }));
			});
		});
	}
	async listen(): Promise<void> {
		await new Promise<void>((resolve) => this.http.listen(0, "127.0.0.1", resolve));
		this.port = (this.http.address() as AddressInfo).port;
		cleanups.push(() => {
			this.http.closeAllConnections();
			this.http.close();
		});
	}
}

async function oauthSetup() {
	const { store, dir } = await freshStore();
	const settings = SettingsStore.open(dir);
	cleanups.push(() => settings.close());
	settings.save(HA_SECTION, { mode: "external", url: "http://ha.test:8123" });
	const mock = new MockHa();
	await mock.listen();
	const policy = new OriginPolicy(settings, undefined);
	const haStub = { status: () => ({ connected: true, source: "external" }), snapshot: () => ({ networkUrls: {} }) } as unknown as HaClient;
	const handler = new HaOAuthHandler({ store, ha: haStub, settings, origins: policy, supervisorToken: undefined, defaultMemberAreas: () => ["kitchen"], endpoints: { tokenUrl: `http://127.0.0.1:${mock.port}/auth/token`, wsUrl: `ws://127.0.0.1:${mock.port}/api/websocket` } });
	const server = createServer((req, res) => {
		const pathname = new URL(req.url ?? "/", "http://x").pathname;
		void handler.handle(req, res, pathname.slice("/api/auth/".length)).then((handled) => handled || res.writeHead(404).end());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => {
		server.closeAllConnections();
		server.close();
	});
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { store, mock, url };
}

/** An `auto`-mode (add-on) handler with no endpoint override: with the mock as its configured Home Assistant URL, or none. */
async function autoModeSetup({ configured = true, port = 8123 } = {}) {
	const { store, dir } = await freshStore();
	const settings = SettingsStore.open(dir);
	cleanups.push(() => settings.close());
	const mock = new MockHa();
	await mock.listen();
	settings.save(HA_SECTION, { mode: "auto", url: configured ? `http://127.0.0.1:${mock.port}` : "" });
	const haStub = { status: () => ({ connected: true, source: "supervisor" }), snapshot: () => ({ networkUrls: {} }), serverPort: () => port } as unknown as HaClient;
	const handler = new HaOAuthHandler({ store, ha: haStub, settings, origins: new OriginPolicy(settings, undefined), supervisorToken: "supervisor-token", defaultMemberAreas: () => [] });
	const server = createServer((req, res) => void handler.handle(req, res, new URL(req.url ?? "/", "http://x").pathname.slice("/api/auth/".length)).then((handled) => handled || res.writeHead(404).end()));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => {
		server.closeAllConnections();
		server.close();
	});
	return { store, mock, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const cookieValue = (res: HttpResult, name: string) => {
	const line = [res.headers["set-cookie"] ?? []].flat().find((c) => c.startsWith(`${name}=`));
	return line?.split(";")[0]?.slice(name.length + 1);
};

describe("Home Assistant sign-in (IndieAuth + PKCE)", () => {
	it("refuses a poisoned Host or X-Forwarded-Host", async () => {
		const { url } = await oauthSetup();
		expect((await get(`${url}/api/auth/ha/start`, { host: "evil.example" })).status).toBe(400);
		expect((await get(`${url}/api/auth/ha/start`, { "x-forwarded-host": "evil.example" })).status).toBe(400);
		// A forged forwarded private address is not the loopback exemption: it must be an allowed origin.
		expect((await get(`${url}/api/auth/ha/start`, { "x-forwarded-host": "192.168.1.66:8000" })).status).toBe(400);
		// A malformed forwarded host is ignored: the client_id is still Jeffi's real address.
		const ignored = await get(`${url}/api/auth/ha/start`, { "x-forwarded-host": "evil.example/x@y" });
		expect(new URL(ignored.headers.location!).searchParams.get("client_id")).toBe(`${url}/`);
	});

	it("locks an address out only after failed sign-ins, not after many good starts, and a finished sign-in resets the count", async () => {
		const { url } = await oauthSetup();
		// Many people behind one proxy start sign-ins: none of that is a failure.
		for (let i = 0; i < 25; i++) expect((await get(`${url}/api/auth/ha/start`)).status).toBe(302);
		// Failures (a poisoned Host) lock the address.
		for (let i = 0; i < 10; i++) expect((await get(`${url}/api/auth/ha/start`, { host: "evil.example" })).status).toBe(400);
		expect((await get(`${url}/api/auth/ha/start`)).status).toBe(429);
	});

	it("Home Assistant hanging up before it says who the user is ends the sign-in at once, not at the timeout", async () => {
		const { url, mock } = await oauthSetup();
		mock.hangUpAfterAuth = true;
		const start = await get(`${url}/api/auth/ha/start`);
		const state = cookieValue(start, "jeffi_oauth")!;
		const done = await get(`${url}/api/auth/ha/callback?state=${state}&code=the-code`, { cookie: `jeffi_oauth=${state}` });
		expect(done.status).toBe(502);
		expect(done.body).toContain("Home Assistant closed the connection");
	});

	it("a finished sign-in clears the failures of its address", async () => {
		const { url } = await oauthSetup();
		for (let i = 0; i < 9; i++) await get(`${url}/api/auth/ha/start`, { host: "evil.example" });
		const start = await get(`${url}/api/auth/ha/start`);
		const state = cookieValue(start, "jeffi_oauth")!;
		expect((await get(`${url}/api/auth/ha/callback?state=${state}&code=the-code`, { cookie: `jeffi_oauth=${state}` })).status).toBe(200);
		for (let i = 0; i < 9; i++) await get(`${url}/api/auth/ha/start`, { host: "evil.example" });
		expect((await get(`${url}/api/auth/ha/start`)).status).toBe(302);
	});

	it("one address's unfinished sign-ins are capped by dropping its own oldest", async () => {
		const { url } = await oauthSetup();
		const first = cookieValue(await get(`${url}/api/auth/ha/start`), "jeffi_oauth")!;
		let last = first;
		for (let i = 0; i < 9; i++) last = cookieValue(await get(`${url}/api/auth/ha/start`), "jeffi_oauth")!;
		expect((await get(`${url}/api/auth/ha/callback?state=${first}&code=c`, { cookie: `jeffi_oauth=${first}` })).status).toBe(400);
		expect((await get(`${url}/api/auth/ha/callback?state=${last}&code=c`, { cookie: `jeffi_oauth=${last}` })).status).toBe(200);
	});

	it("starts with an S256 challenge, a trailing-slash client_id and a SameSite=Lax cookie", async () => {
		const { url } = await oauthSetup();
		const res = await get(`${url}/api/auth/ha/start`);
		expect(res.status).toBe(302);
		const cookie = [res.headers["set-cookie"] ?? []].flat()[0]!;
		expect(cookie).toMatch(/^jeffi_oauth=[\w-]{40,}; HttpOnly; SameSite=Lax; Path=\/api\/auth\/ha; Max-Age=600$/);
		const location = new URL(res.headers.location!);
		expect(`${location.origin}${location.pathname}`).toBe("http://ha.test:8123/auth/authorize");
		expect(location.searchParams.get("client_id")).toBe(`${url}/`);
		expect(location.searchParams.get("redirect_uri")).toBe(`${url}/api/auth/ha/callback`);
		expect(location.searchParams.get("code_challenge_method")).toBe("S256");
		expect(location.searchParams.get("response_type")).toBe("code");
		expect(location.searchParams.get("state")).toBe(cookieValue(res, "jeffi_oauth"));
	});

	it("rejects a callback without the cookie, with another state, or reused", async () => {
		const { url, mock } = await oauthSetup();
		const start = await get(`${url}/api/auth/ha/start`);
		const state = cookieValue(start, "jeffi_oauth")!;
		expect((await get(`${url}/api/auth/ha/callback?state=${state}&code=c`)).status).toBe(400);
		expect((await get(`${url}/api/auth/ha/callback?state=${state}&code=c`, { cookie: "jeffi_oauth=other" })).status).toBe(400);
		expect((await get(`${url}/api/auth/ha/callback?state=wrong&code=c`, { cookie: "jeffi_oauth=wrong" })).status).toBe(400);
		// A failed attempt used the entry up.
		expect((await get(`${url}/api/auth/ha/callback?state=${state}&code=c`, { cookie: `jeffi_oauth=${state}` })).status).toBe(400);
		expect(mock.tokenBodies).toEqual([]);
	});

	it("trades code + verifier + exact client_id, asks HA who it is, and signs in with a Strict cookie", async () => {
		const { url, mock, store } = await oauthSetup();
		const start = await get(`${url}/api/auth/ha/start`);
		const state = cookieValue(start, "jeffi_oauth")!;
		const challenge = new URL(start.headers.location!).searchParams.get("code_challenge")!;
		const done = await get(`${url}/api/auth/ha/callback?state=${state}&code=the-code`, { cookie: `jeffi_oauth=${state}` });
		expect(done.status).toBe(200);
		expect(done.body).toContain('location.replace("/")');
		const body = mock.tokenBodies[0]!;
		expect(body.get("grant_type")).toBe("authorization_code");
		expect(body.get("code")).toBe("the-code");
		expect(body.get("client_id")).toBe(`${url}/`);
		expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url")).toBe(challenge);
		expect(mock.wsAuth).toEqual(["ha-access-token"]);
		const cookies = [done.headers["set-cookie"] ?? []].flat();
		expect(cookies.find((c) => c.startsWith("jeffi_session="))).toMatch(/; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
		expect(cookies.find((c) => c.startsWith("jeffi_oauth="))).toContain("Max-Age=0");
		const auth = store.authenticate(cookieValue(done, "jeffi_session"));
		expect(auth?.actor).toMatchObject({ haUserId: "ha-user-1", role: "admin", username: "alex" });
		// The access token is not kept anywhere in the session.
		expect(JSON.stringify(auth)).not.toContain("ha-access-token");
	});

	it("a second Home Assistant person signs in as a member with the default areas; a refused code signs in nobody", async () => {
		const { url, mock, store } = await oauthSetup();
		store.upsertHaUser(ha("someone", true));
		mock.person = { id: "ha-user-2", name: "Robin", is_owner: false, is_admin: true };
		const start = await get(`${url}/api/auth/ha/start`);
		const state = cookieValue(start, "jeffi_oauth")!;
		const done = await get(`${url}/api/auth/ha/callback?state=${state}&code=x`, { cookie: `jeffi_oauth=${state}` });
		expect(store.authenticate(cookieValue(done, "jeffi_session"))?.actor).toMatchObject({ role: "member", allowedAreas: ["kitchen"] });
		mock.tokenOk = false;
		const again = await get(`${url}/api/auth/ha/start`);
		const state2 = cookieValue(again, "jeffi_oauth")!;
		const refused = await get(`${url}/api/auth/ha/callback?state=${state2}&code=x`, { cookie: `jeffi_oauth=${state2}` });
		expect(refused.status).toBe(400);
		expect(cookieValue(refused, "jeffi_session")).toBeUndefined();
	});

	it("in auto mode trades the code and asks auth/current_user at the configured Home Assistant URL, not homeassistant:8123", async () => {
		const { url, mock, store } = await autoModeSetup();
		const start = await get(`${url}/api/auth/ha/start`);
		const state = cookieValue(start, "jeffi_oauth")!;
		const done = await get(`${url}/api/auth/ha/callback?state=${state}&code=auto-code`, { cookie: `jeffi_oauth=${state}` });
		expect(done.status).toBe(200);
		expect(mock.tokenBodies.map((b) => b.get("code"))).toEqual(["auto-code"]);
		expect(mock.wsAuth).toEqual(["ha-access-token"]);
		expect(store.authenticate(cookieValue(done, "jeffi_session"))?.actor).toMatchObject({ haUserId: "ha-user-1", role: "admin" });
	});

	it.each([80, 8123])("in auto mode without a URL reaches Core on port %i, in the browser too", async (port) => {
		const { url, mock } = await autoModeSetup({ configured: false, port });
		// `homeassistant` resolves only in the add-on network: take those connections to the mock.
		const dialled: string[] = [];
		const connect = net.connect;
		const spy = vi.spyOn(net, "connect").mockImplementation(((...args: Parameters<typeof net.connect>) => {
			const to = args[0] as unknown as { host?: string; port?: number | string };
			if (to.host !== "homeassistant") return connect(...args);
			dialled.push(`${to.host}:${to.port}`);
			return connect({ ...(to as object), host: "127.0.0.1", port: mock.port });
		}) as typeof net.connect);
		cleanups.push(() => spy.mockRestore());
		const start = await get(`${url}/api/auth/ha/start`);
		expect(String(start.headers.location)).toContain(`http://127.0.0.1:${port}/auth/authorize?`);
		const state = cookieValue(start, "jeffi_oauth")!;
		const done = await get(`${url}/api/auth/ha/callback?state=${state}&code=port-code`, { cookie: `jeffi_oauth=${state}` });
		expect(done.status).toBe(200);
		// The token request and the WebSocket, both on Core's port.
		expect(dialled).toEqual([`homeassistant:${port}`, `homeassistant:${port}`]);
	});
});

// ---------------------------------------------------------------- first admin on the direct port (P0-4)

const postJson = (url: string, body: unknown): Promise<HttpResult> =>
	new Promise((resolve, reject) => {
		const req = request(url, { method: "POST", headers: { "Content-Type": "application/json" } }, (res) => {
			let text = "";
			res.setEncoding("utf8");
			res.on("data", (c: string) => (text += c));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
		});
		req.on("error", reject);
		req.end(JSON.stringify(body));
	});

async function authHttpServer(options: { haAuthAvailable?: () => boolean; env: NodeJS.ProcessEnv }) {
	const { store } = await freshStore();
	const http = new AuthHttp(store, options);
	const server = createServer((req, res) => void http.handle(req, res, new URL(req.url ?? "/", "http://x").pathname).then((handled) => handled || res.writeHead(404).end()));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => void server.close());
	return { store, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe("POST /api/auth/setup with Home Assistant sign-in", () => {
	const admin = { username: "owner", password: "test-password-0123456789" };

	it("refuses the first local admin while Home Assistant sign-in is available, and needsSetup agrees", async () => {
		const { store, url } = await authHttpServer({ haAuthAvailable: () => true, env: {} });
		const refused = await postJson(`${url}/api/auth/setup`, admin);
		expect(refused.status).toBe(403);
		expect(JSON.parse(refused.body)).toEqual({ error: "Sign in through Home Assistant to bootstrap the first admin account" });
		expect(store.hasAdmin()).toBe(false);
		expect(JSON.parse((await get(`${url}/api/auth/state`)).body)).toMatchObject({ needsSetup: false, haAuthAvailable: true });
	});

	it("refuses it inside the add-on (SUPERVISOR_TOKEN) even while Home Assistant is not connected", async () => {
		const { store, url } = await authHttpServer({ haAuthAvailable: () => false, env: { SUPERVISOR_TOKEN: "sv-token" } });
		expect((await postJson(`${url}/api/auth/setup`, admin)).status).toBe(403);
		expect(store.hasAdmin()).toBe(false);
		expect(JSON.parse((await get(`${url}/api/auth/state`)).body)).toMatchObject({ needsSetup: false });
	});

	it("refuses it while a non-admin Home Assistant person exists and no admin does", async () => {
		const { store, url } = await authHttpServer({ haAuthAvailable: () => true, env: {} });
		store.upsertHaUser(ha("member-first", false));
		expect((await postJson(`${url}/api/auth/setup`, admin)).status).toBe(403);
		expect(store.hasAdmin()).toBe(false);
	});

	it("allows it without Home Assistant (standalone), once", async () => {
		const { url } = await authHttpServer({ env: { SUPERVISOR_TOKEN: "  " } });
		expect(JSON.parse((await get(`${url}/api/auth/state`)).body)).toMatchObject({ needsSetup: true });
		expect((await postJson(`${url}/api/auth/setup`, admin)).status).toBe(201);
		expect((await postJson(`${url}/api/auth/setup`, admin)).status).toBe(409);
	});
});

// ---------------------------------------------------------------- Household batch save (planUserPatches)

describe("planUserPatches: one Household save is checked as a whole", () => {
	it("orders a hand-over (demote A, promote B) so it applies, and refuses a batch that leaves no active admin", async () => {
		const { store } = await freshStore();
		const a = store.upsertHaUser(ha("a", true));
		const b = store.upsertHaUser(ha("b", false));
		const plan = planUserPatches(store.listUsers(), [{ userId: a.userId, role: "member" }, { userId: b.userId, role: "admin" }]);
		expect(plan.map((p) => p.userId)).toEqual([b.userId, a.userId]);
		for (const { userId, ...patch } of plan) store.updateUserPolicy(userId, patch);
		expect([store.actor(a.userId)?.role, store.actor(b.userId)?.role]).toEqual(["member", "admin"]);
		expect(() => planUserPatches(store.listUsers(), [{ userId: b.userId, disabled: true }])).toThrow(/last active admin/);
		expect(() => planUserPatches(store.listUsers(), [{ userId: b.userId, role: "restricted" }, { userId: a.userId, role: "member" }])).toThrow(/last active admin/);
	});

	it("refuses the whole batch for one bad patch, before anything changes", async () => {
		const { store } = await freshStore();
		const a = store.upsertHaUser(ha("a", true));
		const m = store.upsertHaUser(ha("m", false));
		const before = JSON.stringify(store.listUsers());
		for (const bad of [
			[{ userId: a.userId, canLocks: true }, { userId: m.userId, notifyTarget: "script.evil" }],
			[{ userId: m.userId, canLocks: true }, { userId: m.userId, canAutomations: true }],
			[{ userId: m.userId, canLocks: true }, { userId: 999 }],
			[{ userId: m.userId, canLocks: "true" }],
			[{ userId: m.userId, role: "root" }],
			[{ userId: m.userId, allowedAreas: ["Kitchen!"] }],
			[{ canLocks: true }],
			["x"],
			{ userId: m.userId },
		] as unknown[]) {
			expect(() => planUserPatches(store.listUsers(), bad), JSON.stringify(bad)).toThrow();
		}
		expect(JSON.stringify(store.listUsers())).toBe(before);
		expect(planUserPatches(store.listUsers(), undefined)).toEqual([]);
		expect(planUserPatches(store.listUsers(), [{ userId: m.userId, notifyTarget: "notify.mobile_app_phone", allowedAreas: ["kitchen"] }])).toHaveLength(1);
	});

	it("puts a member's disable after every other change", async () => {
		const { store } = await freshStore();
		store.upsertHaUser(ha("a", true));
		const m = store.upsertHaUser(ha("m", false));
		const n = store.upsertHaUser(ha("n", false));
		expect(planUserPatches(store.listUsers(), [{ userId: m.userId, disabled: true }, { userId: n.userId, canLocks: true }]).map((p) => p.userId)).toEqual([n.userId, m.userId]);
	});
});
