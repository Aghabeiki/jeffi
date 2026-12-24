/**
 * Sign-in to OAuth MCP servers, one sign-in per person (src/mcp/oauth.ts, oauth-http.ts, oauth-pending.ts): discovery,
 * dynamic client registration, PKCE, the app's callback route, the pasted-address fallback, refresh with rotation, the pool
 * of connections, and who may do what. Hermetic: a fake authorization server and MCP server on loopback (mcp-oauth-fakes.ts),
 * the app's two routes on a second loopback port, a temp SQLite data dir.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpSignInRedirect } from "@earendil-works/pi-mcp/oauth";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthHttp } from "../src/auth/http.ts";
import type { IngressAuth } from "../src/auth/ingress.ts";
import { OriginPolicy } from "../src/auth/origins.ts";
import { AuthStore } from "../src/auth/store.ts";
import { McpOAuth, McpOAuthError, type McpOAuthServer } from "../src/mcp/oauth.ts";
import { createMcpOAuthHttp, NONCE_COOKIE } from "../src/mcp/oauth-http.ts";
import { PENDING_TTL_MS, PendingSignIns } from "../src/mcp/oauth-pending.ts";
import { McpOAuthStore } from "../src/store/mcp-oauth.ts";
import { closeServer, type FakeProvider, startFakeProvider } from "./mcp-oauth-fakes.ts";

const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-unit-"));
const auth = new AuthStore(dir);
const store = new McpOAuthStore(dir);
const INGRESS = "/api/hassio_ingress/abc_DEF-123";
let fake: FakeProvider;
let alice: number; // admin
let bob: number; // member
let dana: number; // member
let carol: number; // restricted
let clock = Date.now();
const cleanup: (() => Promise<void>)[] = [];

beforeAll(async () => {
	fake = await startFakeProvider();
	const person = (id: string, name: string, admin = false) => auth.upsertHaUser({ haUserId: id, username: name, displayName: name, isHaAdmin: admin }).userId;
	alice = person("ha-a", "alice", true);
	bob = person("ha-b", "bob");
	dana = person("ha-d", "dana");
	carol = person("ha-c", "carol");
	auth.updateUserPolicy(carol, { role: "restricted" });
});
afterAll(async () => {
	await fake.close();
	store.close();
	auth.close();
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
	fake.reset();
	store.deleteServer("fake");
	clock = Date.now();
});
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const spec = (): McpOAuthServer => ({ name: "fake", url: fake.mcpUrl });

/** An engine over the shared stores and the app's routes on a loopback port. */
async function boot(options: { idleMs?: number; lockTimeoutMs?: number; server?: () => McpOAuthServer; origins?: string; redact?: (t: string) => string } = {}) {
	const currentServer = options.server ?? spec;
	const oauth = new McpOAuth({
		store,
		servers: () => [currentServer()],
		account: (id) => {
			const a = auth.actorById(id);
			return a === undefined ? undefined : { role: a.role, disabled: a.disabled };
		},
		now: () => clock,
		...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
		...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
	});
	cleanup.push(() => oauth.close());
	const stopRevoke = auth.onUserRevoked((id) => void oauth.forgetUser(id));
	cleanup.push(async () => stopRevoke());
	const handler = createMcpOAuthHttp({
		oauth,
		auth: new AuthHttp(auth),
		origins: new OriginPolicy(undefined, options.origins),
		redact: options.redact ?? ((t) => t),
		now: () => clock,
	});
	const app: Server = createServer((req, res) => {
		const who = req.headers["x-test-ingress-user"];
		const actor = who === undefined ? undefined : auth.actor(Number(who));
		void handler(req, res, new URL(req.url ?? "/", "http://app"), actor === undefined ? undefined : { ingress: {} as IngressAuth, actor }).then((handled) => {
			if (!handled) res.writeHead(404).end();
		});
	});
	await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
	cleanup.push(() => closeServer(app));
	return { oauth, origin: `http://127.0.0.1:${(app.address() as AddressInfo).port}` };
}
type Booted = Awaited<ReturnType<typeof boot>>;

const get = (url: string, headers: Record<string, string> = {}) => fetch(url, { redirect: "manual", headers });
const sessionOf = (userId: number) => auth.createSession(userId).id;
const cookie = (res: Response, name: string) => new RegExp(`${name}=([^;]*)`).exec(res.headers.get("set-cookie") ?? "")?.[1];
const ingressHeaders = (userId: number, extra: Record<string, string> = {}) => ({ "x-test-ingress-user": String(userId), "x-ingress-path": INGRESS, ...extra });

/** The start route as the browser calls it on the direct listener: 302 to the provider and the nonce cookie. */
async function startDirect(app: Booted, userId: number, query = "server=fake") {
	const session = sessionOf(userId);
	const res = await get(`${app.origin}/api/mcp/oauth/start?${query}`, { Cookie: `jeffi_session=${session}` });
	return { res, location: res.headers.get("location") ?? "", nonce: cookie(res, NONCE_COOKIE), session };
}

/** Start on the direct listener and let the provider approve: the address the provider sends the browser to. */
async function approvedDirect(app: Booted, userId: number) {
	const started = await startDirect(app, userId);
	expect(started.res.status).toBe(302);
	return { ...started, callback: await fake.authorize(started.location) };
}

/** A complete sign-in over the callback route (direct listener). */
async function signInDirect(app: Booted, userId: number): Promise<void> {
	const { callback, nonce } = await approvedDirect(app, userId);
	const done = await get(callback, { Cookie: `${NONCE_COOKIE}=${nonce}` });
	expect(done.status).toBe(200);
	expect(await done.text()).toContain("is connected for your account");
}

async function expectRefused(res: Response, status = 400): Promise<void> {
	expect(res.status).toBe(status);
	expect(await res.text()).not.toContain("is connected for your account");
	expect(fake.tokenRequests).toEqual([]);
	expect(store.get("fake", alice)?.tokens).toBeUndefined();
}

describe("sign-in over the app's callback route", () => {
	it("discovers, registers, uses PKCE, saves the tokens, and the person's connection then works", async () => {
		const app = await boot();
		expect(app.oauth.connectedServicesFor(alice)).toEqual([{ server: "fake", url: fake.mcpUrl, status: "needs_sign_in", signIn: "callback" }]);
		const { res, location, nonce } = await startDirect(app, alice);
		expect(res.status).toBe(302);
		expect(res.headers.get("set-cookie")).toMatch(/HttpOnly; SameSite=Lax; Path=\/api\/mcp\/oauth\/callback; Max-Age=600/);
		const authorize = new URL(location);
		expect(authorize.origin).toBe(fake.origin);
		expect(authorize.searchParams.get("redirect_uri")).toBe(`${app.origin}/api/mcp/oauth/callback`);
		expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
		expect(fake.registeredRedirects).toEqual([[`${app.origin}/api/mcp/oauth/callback`]]);

		const callback = await fake.authorize(location);
		const done = await get(callback, { Cookie: `${NONCE_COOKIE}=${nonce}` }); // the PKCE verifier is checked by the provider
		expect(done.status).toBe(200);
		expect(cookie(done, NONCE_COOKIE)).toBe("");
		expect(fake.tokenRequests).toEqual(["authorization_code"]);

		const saved = store.get("fake", alice)!;
		expect(app.oauth.connectedServicesFor(alice)[0]).toMatchObject({ status: "signed_in", signIn: "callback" });
		expect(store.allSecretValues()).toEqual(expect.arrayContaining([saved.tokens!.access_token, saved.tokens!.refresh_token!, saved.codeVerifier ?? saved.tokens!.access_token]));
		const client = await app.oauth.clientFor(spec(), alice);
		await client.callTool("anything");
		expect(fake.calls).toEqual([saved.tokens!.access_token]);
	});

	it("refuses a callback with a state nobody started, a second use of one, and an expired one", async () => {
		const app = await boot();
		await expectRefused(await get(`${app.origin}/api/mcp/oauth/callback?code=x&state=nope`));
		const first = await approvedDirect(app, alice);
		const ok = await get(first.callback, { Cookie: `${NONCE_COOKIE}=${first.nonce}` });
		expect(ok.status).toBe(200);
		const replay = await get(first.callback, { Cookie: `${NONCE_COOKIE}=${first.nonce}` });
		expect(replay.status).toBe(400);
		expect(fake.tokenRequests).toEqual(["authorization_code"]);

		store.deleteServer("fake");
		fake.reset();
		const late = await approvedDirect(app, alice);
		clock += PENDING_TTL_MS + 1;
		await expectRefused(await get(late.callback, { Cookie: `${NONCE_COOKIE}=${late.nonce}` }));
	});

	it("refuses a callback without the nonce cookie, with another one, or after the starting session ended", async () => {
		const app = await boot();
		for (const header of [undefined, `${NONCE_COOKIE}=not-the-nonce`]) {
			const started = await approvedDirect(app, alice);
			await expectRefused(await get(started.callback, header === undefined ? {} : { Cookie: header }));
		}
		const ended = await approvedDirect(app, alice);
		auth.revoke(auth.authenticate(ended.session)!.session.idHash);
		await expectRefused(await get(ended.callback, { Cookie: `${NONCE_COOKIE}=${ended.nonce}` }));
	});

	it("refuses a callback that arrives on the other listener, and one for the paste flow", async () => {
		const app = await boot();
		const direct = await approvedDirect(app, alice);
		await expectRefused(await get(direct.callback, ingressHeaders(alice, { Cookie: `${NONCE_COOKIE}=${direct.nonce}` })));

		const viaIngress = await get(`${app.origin}/api/mcp/oauth/start?server=fake`, ingressHeaders(alice));
		expect(viaIngress.status).toBe(302);
		expect(viaIngress.headers.get("set-cookie")).toBeNull();
		const back = await fake.authorize(viaIngress.headers.get("location")!);
		expect(new URL(back).searchParams.get("state")).toBeTruthy();
		// (the Supervisor strips the ingress prefix; this test server is reached without it, on the direct listener)
		await expectRefused(await get(`${app.origin}/api/mcp/oauth/callback${new URL(back).search}`, { Cookie: `jeffi_session=${sessionOf(alice)}` }));

		const paste = await startDirect(app, alice, "server=fake&mode=paste");
		const pasted = await fake.authorize(paste.location);
		expect(pasted).toMatch(/^http:\/\/127\.0\.0\.1\/callback\?/);
		const toApp = new URL(pasted);
		await expectRefused(await get(`${app.origin}/api/mcp/oauth/callback${toApp.search}`, { Cookie: `${NONCE_COOKIE}=${paste.nonce ?? "x"}` }));
	});

	it("on Ingress: the callback is `<origin><ingress path>/…`, no cookie, and only the person who started it can finish", async () => {
		const app = await boot();
		const started = await get(`${app.origin}/api/mcp/oauth/start?server=fake`, ingressHeaders(alice));
		const location = started.headers.get("location")!;
		expect(new URL(location).searchParams.get("redirect_uri")).toBe(`${app.origin}${INGRESS}/api/mcp/oauth/callback`);
		const back = new URL(await fake.authorize(location));
		const answer = `${app.origin}/api/mcp/oauth/callback${back.search}`;
		const other = await get(answer, ingressHeaders(bob));
		expect(other.status).toBe(400); // the sign-in is used up by the wrong person: it cannot be completed afterwards
		expect(fake.tokenRequests).toEqual([]);

		const again = await get(`${app.origin}/api/mcp/oauth/start?server=fake`, ingressHeaders(alice));
		const answer2 = `${app.origin}/api/mcp/oauth/callback${new URL(await fake.authorize(again.headers.get("location")!)).search}`;
		const done = await get(answer2, ingressHeaders(alice));
		expect(done.status).toBe(200);
		expect(store.get("fake", alice)?.tokens).toBeDefined();
		expect(store.get("fake", bob)).toBeUndefined();

		const bad = await get(`${app.origin}/api/mcp/oauth/start?server=fake`, { ...ingressHeaders(alice), "x-ingress-path": "/not/ingress" });
		expect(bad.status).toBe(400);
	});

	it("start needs a session, a same-site request, an admin or member, and a known server", async () => {
		const app = await boot();
		const url = `${app.origin}/api/mcp/oauth/start?server=fake`;
		expect((await get(url)).status).toBe(401);
		expect((await get(url, { Cookie: `jeffi_session=${sessionOf(alice)}`, "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
		expect((await get(`${app.origin}/api/mcp/oauth/start?server=nope`, { Cookie: `jeffi_session=${sessionOf(alice)}` })).status).toBe(400);
		expect((await get(url, { ...ingressHeaders(carol) })).status).toBe(403);
		expect((await fetch(url, { method: "POST" })).status).toBe(405);
		expect(fake.registrations).toEqual([]);
	});

	it("locks a person out of /start only after failed starts; good ones never count, and a finished sign-in resets", async () => {
		const app = await boot();
		for (let i = 0; i < 12; i++) expect((await startDirect(app, alice)).res.status).toBe(302);
		const failing = async () => (await startDirect(app, alice, "server=nope")).res.status;
		for (let i = 0; i < 10; i++) expect(await failing()).toBe(400);
		expect(await failing()).toBe(429);
		// The lock is per person.
		expect((await startDirect(app, bob)).res.status).toBe(302);
	});

	it("a finished sign-in clears the failed starts", async () => {
		const app = await boot();
		for (let i = 0; i < 9; i++) await startDirect(app, alice, "server=nope");
		await signInDirect(app, alice);
		for (let i = 0; i < 9; i++) await startDirect(app, alice, "server=nope");
		expect((await startDirect(app, alice)).res.status).not.toBe(429);
	});

	it("shows a provider's refusal calmly and keeps nothing", async () => {
		const app = await boot();
		const started = await approvedDirect(app, alice);
		const denied = new URL(started.callback);
		denied.searchParams.delete("code");
		denied.searchParams.set("error", "access_denied");
		const res = await get(denied.href, { Cookie: `${NONCE_COOKIE}=${started.nonce}` });
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("did not approve");
		expect(store.get("fake", alice)?.tokens).toBeUndefined();
	});

	it("works with a bare-origin server URL (no path or trailing slash)", async () => {
		const bareSpec = (): McpOAuthServer => ({ name: "fake", url: fake.origin });
		const app = await boot({ server: bareSpec });
		expect(fake.origin.endsWith("/")).toBe(false);
		expect(app.oauth.connectedServicesFor(alice)).toEqual([{ server: "fake", url: fake.origin, status: "needs_sign_in", signIn: "callback" }]);
		await signInDirect(app, alice);
		// pi-mcp saves serverUrl with a trailing slash (`String(new URL(u))`), while the configured spec has none.
		expect(store.get("fake", alice)?.serverUrl).toBe(`${fake.origin}/`);
		expect(app.oauth.connectedServicesFor(alice)[0]).toMatchObject({ url: fake.origin, status: "signed_in" });
		const client = await app.oauth.clientFor(bareSpec(), alice);
		await client.callTool("anything");
		expect(fake.calls).toHaveLength(1);
	});

	it("validates ?origin= on /start and derives Secure consistently on set and clear", async () => {
		const allowedHttps = "https://agent.example.com";
		const app = await boot({ origins: allowedHttps });
		// Direct listener: allowed https origin upgrades redirect_uri and sets + clears `; Secure` even over plain HTTP upstream.
		const started = await startDirect(app, alice, `server=fake&origin=${encodeURIComponent(allowedHttps)}`);
		expect(started.res.status).toBe(302);
		expect(new URL(started.location).searchParams.get("redirect_uri")).toBe(`${allowedHttps}/api/mcp/oauth/callback`);
		expect(started.res.headers.get("set-cookie")).toContain("; Secure");
		const back = new URL(await fake.authorize(started.location));
		const done = await get(`${app.origin}/api/mcp/oauth/callback${back.search}`, { Cookie: `${NONCE_COOKIE}=${started.nonce}` });
		expect(done.status).toBe(200);
		expect(done.headers.get("set-cookie")).toContain("Max-Age=0; Secure");

		// Direct listener: foreign or path-bearing ?origin= is refused.
		expect((await startDirect(app, bob, `server=fake&origin=${encodeURIComponent("https://evil.example")}`)).res.status).toBe(400);
		expect((await startDirect(app, bob, `server=fake&origin=${encodeURIComponent("https://agent.example.com/extra")}`)).res.status).toBe(400);

		// Ingress listener: same-host http→https upgrade is accepted; foreign origin is refused.
		const httpsSelf = app.origin.replace(/^http:/, "https:");
		const ingOk = await get(`${app.origin}/api/mcp/oauth/start?server=fake&origin=${encodeURIComponent(httpsSelf)}`, ingressHeaders(bob));
		expect(ingOk.status).toBe(302);
		expect(new URL(ingOk.headers.get("location")!).searchParams.get("redirect_uri")).toBe(`${httpsSelf}${INGRESS}/api/mcp/oauth/callback`);
		const ingForeign = await get(`${app.origin}/api/mcp/oauth/start?server=fake&origin=${encodeURIComponent("https://evil.example")}`, ingressHeaders(bob));
		expect(ingForeign.status).toBe(400);
	});

	it("redacts secrets in rendered error pages and stderr logs, and keeps the Ingress back link on 500s", async () => {
		const secret = "super-secret-token-xyz";
		const redact = (t: string) => t.replaceAll(secret, "[REDACTED]");
		const app = await boot({ redact });
		fake.tokenErrorDetail = `upstream leaked ${secret}`;
		const { callback, nonce } = await approvedDirect(app, alice);
		const failed = await get(callback, { Cookie: `${NONCE_COOKIE}=${nonce}` });
		expect(failed.status).toBe(400);
		const html = await failed.text();
		expect(html).toContain("[REDACTED]");
		expect(html).not.toContain(secret);

		// Force an unexpected non-McpOAuthError throw inside startSignIn on Ingress to test 500 logging + Ingress back link.
		const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const boomSpy = vi.spyOn(app.oauth, "startSignIn").mockRejectedValueOnce(new Error(`boom ${secret}`));
		try {
			const res500 = await get(`${app.origin}/api/mcp/oauth/start?server=fake`, ingressHeaders(alice));
			expect(res500.status).toBe(500);
			const body500 = await res500.text();
			expect(body500).toContain(`href="${INGRESS}/"`);
			expect(body500).not.toContain(secret);
			expect(spy).toHaveBeenCalledWith("[mcp-oauth] sign-in route failed:", "boom [REDACTED]");
		} finally {
			boomSpy.mockRestore();
			spy.mockRestore();
		}
	});
});

describe("the pasted-address fallback", () => {
	it("completes from the address the person pastes, once, only for them, only for a paste-flow start", async () => {
		const app = await boot();
		expect(await app.oauth.signIn({ userId: alice }, { server: "fake" })).toEqual({ signedIn: false, startPath: "/api/mcp/oauth/start?server=fake" });
		expect(await app.oauth.signIn({ userId: alice }, { server: "fake", redirectUrl: "" })).toEqual({ signedIn: false, startPath: "/api/mcp/oauth/start?server=fake&mode=paste" });
		await expect(app.oauth.signIn({ userId: alice }, { server: "fake", redirectUrl: "not an address" })).rejects.toThrow(McpOAuthError);
		await expect(app.oauth.signIn({ userId: alice }, { server: "fake", redirectUrl: "http://127.0.0.1/callback?error=access_denied" })).rejects.toThrow(McpOAuthError);

		const started = await startDirect(app, alice, "server=fake&mode=paste");
		expect(started.res.headers.get("set-cookie")).toBeNull();
		expect(fake.registeredRedirects[0]).toEqual(["http://127.0.0.1/callback"]);
		const pasted = await fake.authorize(started.location);

		// A malformed or truncated paste keeps the active pending sign-in intact so the person can retry.
		await expect(app.oauth.signIn({ userId: alice }, { server: "fake", redirectUrl: "http://127.0.0.1/callback?code=only" })).rejects.toThrow(McpOAuthError);
		await expect(app.oauth.signIn({ userId: bob }, { server: "fake", redirectUrl: pasted })).rejects.toThrow(McpOAuthError); // someone else's sign-in
		const wrongPath = pasted.replace("/callback", "/elsewhere");
		await expect(app.oauth.signIn({ userId: alice }, { server: "fake", redirectUrl: wrongPath })).rejects.toThrow(McpOAuthError);
		expect(fake.tokenRequests).toEqual([]);

		expect(await app.oauth.signIn({ userId: alice }, { server: "fake", redirectUrl: pasted })).toEqual({ signedIn: true });
		expect(fake.tokenRequests).toEqual(["authorization_code"]);
		await expect(app.oauth.signIn({ userId: alice }, { server: "fake", redirectUrl: pasted })).rejects.toThrow(/not started here|ran out of time/);
		expect(store.get("fake", alice)?.tokens?.access_token).toBeTruthy();
	});

	it("does not accept a pasted address for a sign-in that started with the app's callback", async () => {
		const app = await boot();
		const started = await approvedDirect(app, alice);
		await expect(app.oauth.signIn({ userId: alice }, { server: "fake", redirectUrl: started.callback })).rejects.toThrow(McpOAuthError);
		expect(fake.tokenRequests).toEqual([]);
	});
});

describe("a provider that accepts only https or loopback redirects", () => {
	it("the first click already leads to the copy-the-address sign-in, and it completes", async () => {
		fake.strictRedirects = true;
		const app = await boot(); // the app's own callback address (plain http, not the bare loopback one) is refused at registration
		const started = await startDirect(app, alice);
		expect(started.res.status).toBe(200); // a page, not a redirect and not an error
		expect(started.res.headers.get("set-cookie")).toBeNull();
		const html = await started.res.text();
		expect(html).toContain("Sign in by copying the address");
		expect(html).toContain("Continue to fake");
		expect(html).toContain("http://127.0.0.1/callback");
		expect(html).not.toContain("invalid_redirect_uri");
		expect(fake.registeredRedirects).toEqual([["http://127.0.0.1/callback"]]);
		expect(app.oauth.connectedServicesFor(alice)[0]).toMatchObject({ signIn: "paste" });

		const link = /href="([^"]*\/authorize[^"]*)"/.exec(html)![1]!.replace(/&amp;/g, "&");
		const pasted = await fake.authorize(link);
		expect(pasted).toMatch(/^http:\/\/127\.0\.0\.1\/callback\?/);
		expect(await app.oauth.signIn({ userId: alice }, { server: "fake", redirectUrl: pasted })).toEqual({ signedIn: true });
		expect(store.get("fake", alice)?.tokens?.access_token).toBeTruthy();
		// The provider still refuses the callback address: the next sign-in is a paste sign-in again.
		expect(app.oauth.connectedServicesFor(alice)[0]).toMatchObject({ signIn: "paste" });
	});

	it("forgetting a person also forgets that their provider only takes the copy-the-address sign-in", async () => {
		fake.strictRedirects = true;
		const app = await boot();
		await startDirect(app, alice);
		expect(app.oauth.connectedServicesFor(alice)[0]).toMatchObject({ signIn: "paste" });
		await app.oauth.forgetUser(alice);
		expect(app.oauth.connectedServicesFor(alice)[0]).toMatchObject({ signIn: "callback" });
	});

	it("a provider that accepts the callback address keeps the callback flow", async () => {
		const app = await boot();
		const started = await startDirect(app, alice);
		expect(started.res.status).toBe(302);
		expect(fake.registeredRedirects).toEqual([[`${app.origin}/api/mcp/oauth/callback`]]);
		expect(app.oauth.connectedServicesFor(alice)[0]).toMatchObject({ signIn: "callback" });
	});

	it("when even the loopback address is refused, the page says so in plain words with a short detail, not the raw JSON", async () => {
		fake.refuseRegistrations = true;
		const app = await boot();
		const started = await startDirect(app, alice);
		expect(started.res.status).toBe(400);
		const html = await started.res.text();
		expect(html).toContain("refused to register Jeffi");
		expect(html).toContain("redirect_uris must use https");
		expect(html).not.toContain("invalid_redirect_uri");
		// Nothing worked, so nothing is remembered: a provider that refused for a moment keeps the normal sign-in.
		expect(app.oauth.connectedServicesFor(alice)[0]).toMatchObject({ signIn: "callback" });
	});
});

describe("one sign-in per person", () => {
	it("keeps tokens and the registered client apart: nobody uses another person's", async () => {
		const app = await boot();
		await signInDirect(app, alice);
		await expect(app.oauth.clientFor(spec(), bob)).rejects.toMatchObject({ name: "McpOAuthSignInRequired", server: "fake", userId: bob });
		await signInDirect(app, bob);

		expect(new Set(fake.registrations).size).toBe(2); // each person registered their own client
		const a = store.get("fake", alice)!;
		const b = store.get("fake", bob)!;
		expect(a.clientInformation!.client_id).not.toBe(b.clientInformation!.client_id);
		expect(a.tokens!.access_token).not.toBe(b.tokens!.access_token);
		await (await app.oauth.clientFor(spec(), alice)).callTool("t");
		await (await app.oauth.clientFor(spec(), bob)).callTool("t");
		expect(fake.calls).toEqual([a.tokens!.access_token, b.tokens!.access_token]);

		await app.oauth.signOut({ userId: bob }, { server: "fake" }); // only their own
		expect(store.get("fake", bob)).toBeUndefined();
		expect(store.get("fake", alice)?.tokens?.access_token).toBe(a.tokens!.access_token);
		await expect(app.oauth.clientFor(spec(), bob)).rejects.toMatchObject({ name: "McpOAuthSignInRequired" });
		expect(store.allSecretValues()).toContain(a.tokens!.refresh_token);
		expect(store.allSecretValues()).not.toContain(b.tokens!.refresh_token);
	});

	it("refuses a restricted account, a disabled one, and one demoted after signing in", async () => {
		const app = await boot();
		expect(app.oauth.mayUse(alice) && app.oauth.mayUse(bob)).toBe(true);
		expect(app.oauth.mayUse(carol)).toBe(false);
		expect(app.oauth.mayUse(987654)).toBe(false);
		expect(app.oauth.connectedServicesFor(carol)).toEqual([]);
		await expect(app.oauth.clientFor(spec(), carol)).rejects.toThrow(McpOAuthError);
		await expect(app.oauth.startSignIn({ userId: carol, server: "fake", mode: "callback", listener: "direct", redirectUrl: `${app.origin}/x` })).rejects.toThrow(/admins and members/);
		await expect(app.oauth.signIn({ userId: carol }, { server: "fake" })).rejects.toThrow(McpOAuthError);
		expect((await get(`${app.origin}/api/mcp/oauth/start?server=fake`, { Cookie: `jeffi_session=${sessionOf(carol)}` })).status).toBe(403);
		expect(fake.registrations).toEqual([]);

		await signInDirect(app, dana);
		const client = await app.oauth.clientFor(spec(), dana);
		const savedDana = store.get("fake", dana)!;
		store.save("fake", dana, { ...savedDana, tokens: { access_token: savedDana.tokens!.access_token, token_type: "Bearer" } });
		const waiting = await approvedDirect(app, dana);
		auth.updateUserPolicy(dana, { role: "restricted" }); // fires auth.onUserRevoked → oauth.forgetUser(dana)
		await expect(client.callTool("t")).rejects.toThrow(); // pooled connection closed at once on revocation, before any clientFor
		expect((await get(waiting.callback, { Cookie: `${NONCE_COOKIE}=${waiting.nonce}` })).status).toBe(400); // pending sign-in dropped
		await expect(app.oauth.clientFor(spec(), dana)).rejects.toThrow(McpOAuthError);
		auth.updateUserPolicy(dana, { role: "member" });
	});
});

describe("tokens: refresh, pool, forget", () => {
	it("renews an expired token with rotation, once for concurrent calls, and asks to sign in when the provider refuses", async () => {
		const app = await boot();
		await signInDirect(app, alice);
		const first = store.get("fake", alice)!;
		store.save("fake", alice, { ...first, tokensExpireAt: Date.now() - 1000 });
		const client = await app.oauth.clientFor(spec(), alice);
		await client.callTool("t");
		const second = store.get("fake", alice)!;
		expect(fake.tokenRequests).toEqual(["authorization_code", "refresh_token"]);
		expect(second.tokens!.access_token).not.toBe(first.tokens!.access_token);
		expect(second.tokens!.refresh_token).not.toBe(first.tokens!.refresh_token); // rotated, and saved
		expect(fake.calls).toEqual([second.tokens!.access_token]);
		expect(store.allSecretValues()).toContain(second.tokens!.access_token);

		fake.revokeAccess(second.tokens!.access_token); // the server rejects it: two calls at once share one refresh
		await Promise.all([client.callTool("t"), client.callTool("t")]);
		expect(fake.tokenRequests.filter((t) => t === "refresh_token")).toHaveLength(2);
		const third = store.get("fake", alice)!;
		expect(third.tokens!.refresh_token).not.toBe(second.tokens!.refresh_token);

		fake.refuseRefresh = true;
		fake.revokeAccess(third.tokens!.access_token);
		await expect(client.callTool("t")).rejects.toMatchObject({ name: "McpOAuthSignInRequired", server: "fake", userId: alice });
		await expect(app.oauth.clientFor(spec(), alice)).rejects.toMatchObject({ name: "McpOAuthSignInRequired" });
	});

	it("steps up with a browser redirect on insufficient_scope instead of refreshing the narrow token", async () => {
		const scopedSpec = (): McpOAuthServer => ({ name: "fake", url: fake.mcpUrl, oauth: { scope: "read" } });
		const app = await boot({ server: scopedSpec });
		await signInDirect(app, alice);
		expect(fake.authorizedScopes).toEqual(["read"]);
		const client = await app.oauth.clientFor(scopedSpec(), alice);
		await client.callTool("t");

		// Server now demands "write"; the stored refresh_token for "read" is still valid, so without the saved challenge
		// startSignIn would silently refresh "read" and return 200 Already connected instead of redirecting for "read write".
		fake.requiredScope = "write";
		await expect(client.callTool("t")).rejects.toMatchObject({ name: "McpOAuthSignInRequired", server: "fake", userId: alice });
		const stepUp = await startDirect(app, alice);
		expect(stepUp.res.status).toBe(302);
		expect(new URL(stepUp.location).searchParams.get("scope")).toBe("read write");
		const cb = await fake.authorize(stepUp.location);
		expect((await get(cb, { Cookie: `${NONCE_COOKIE}=${stepUp.nonce}` })).status).toBe(200);

		const upgraded = await app.oauth.clientFor(scopedSpec(), alice);
		await upgraded.callTool("t");
		expect(fake.calls).toHaveLength(2);
	});

	it("shares one connection between concurrent callers, and closes an idle one", async () => {
		const app = await boot({ idleMs: 40 });
		await signInDirect(app, alice);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let firstClient;
		try {
			const clients = await Promise.all([app.oauth.clientFor(spec(), alice), app.oauth.clientFor(spec(), alice), app.oauth.clientFor(spec(), alice)]);
			expect(new Set(clients).size).toBe(1);
			expect(fake.initializes).toBe(1);
			firstClient = clients[0];
			await vi.advanceTimersByTimeAsync(50);
		} finally {
			vi.useRealTimers();
		}
		const again = await app.oauth.clientFor(spec(), alice);
		expect(again).not.toBe(firstClient);
		expect(fake.initializes).toBe(2);
	});

	it("gives up waiting for a connection when the caller's signal aborts, and the connection carries on for the others", async () => {
		const app = await boot();
		await signInDirect(app, bob);
		await expect(app.oauth.clientFor(spec(), bob, AbortSignal.abort(new Error("stop")))).rejects.toThrow("stop");
		await (await app.oauth.clientFor(spec(), bob)).callTool("t");
		expect(fake.initializes).toBe(1);
	});

	it("forgets a server: pooled connections and waiting sign-ins always, stored sign-ins on purge", async () => {
		const app = await boot();
		await signInDirect(app, alice);
		const client = await app.oauth.clientFor(spec(), alice);
		const waiting = await approvedDirect(app, bob);
		await app.oauth.forget("fake");
		await expect(client.callTool("t")).rejects.toThrow();
		expect(store.get("fake", alice)?.tokens).toBeDefined(); // a restart of the connection, not a sign-out
		expect((await get(waiting.callback, { Cookie: `${NONCE_COOKIE}=${waiting.nonce}` })).status).toBe(400);
		expect(store.get("fake", bob)?.tokens).toBeUndefined();
		await app.oauth.forget("fake", { purge: true });
		expect(store.get("fake", alice)).toBeUndefined();
		expect(app.oauth.connectedServicesFor(alice)[0]).toMatchObject({ status: "needs_sign_in" });
	});

	it("lists a lapsed sign-in without a refresh token as expired and treats it as signed out", async () => {
		const app = await boot();
		store.save("fake", alice, { serverUrl: fake.mcpUrl, tokens: { access_token: "a", token_type: "Bearer" }, tokensExpireAt: clock - 1 });
		expect(app.oauth.connectedServicesFor(alice)[0]).toMatchObject({ status: "expired", expiresAt: clock - 1 });
		expect(app.oauth.signedInCount("fake")).toBe(0);
		await expect(app.oauth.clientFor(spec(), alice)).rejects.toMatchObject({ name: "McpOAuthSignInRequired", server: "fake", userId: alice });
		expect(fake.calls).toEqual([]);
		store.save("fake", alice, { serverUrl: "https://moved.example/mcp", tokens: { access_token: "a", token_type: "Bearer" } });
		expect(app.oauth.connectedServicesFor(alice)[0]).toMatchObject({ status: "needs_sign_in" });
	});
});

describe("pending sign-ins", () => {
	const entry = (state: string, userId: number) => ({
		state,
		server: "fake",
		userId,
		mode: "callback" as const,
		listener: "direct" as const,
		redirectUrl: "http://x/cb",
		serverUrl: "http://x/mcp",
		authorization: { kind: "redirect", state } as unknown as McpSignInRedirect,
	});

	it("are used once, expire after ten minutes, and are limited per person and in all", () => {
		let now = 1000;
		const pending = new PendingSignIns(() => now);
		pending.add(entry("s1", 1));
		expect(pending.peek("s1")).toBeDefined();
		expect(pending.consume("s1")?.state).toBe("s1");
		expect(pending.consume("s1")).toBeUndefined();
		pending.add(entry("s2", 1));
		now += PENDING_TTL_MS;
		expect(pending.consume("s2")).toBeUndefined();

		for (let i = 0; i < 20; i++) pending.add(entry(`mine-${i}`, 2));
		expect(pending.size).toBe(8);
		expect(pending.peek("mine-0")).toBeUndefined();
		expect(pending.peek("mine-19")).toBeDefined();
		for (let i = 0; i < 100; i++) pending.add(entry(`p-${i}`, 100 + i));
		expect(pending.size).toBe(64);
		pending.forgetServer("fake");
		expect(pending.size).toBe(0);
	});
});
