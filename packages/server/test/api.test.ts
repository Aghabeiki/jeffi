import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Item, ServerFrame, ToolResultItem } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { CLOSE_UNAUTHORIZED } from "@jeffi/shared/protocol";
import WebSocket from "ws";
import { parseFingerprints } from "../src/hosts/fingerprints.ts";
import { resetAdmin } from "../src/auth/cli.ts";
import { isTrustedProxy, LoginLimiter, ownOrigin } from "../src/auth/http.ts";
import { verifyPassword } from "../src/auth/password.ts";
import { offeredTicket, WS_TICKET_TTL_MS, WsTickets } from "../src/auth/ws-tickets.ts";
import { createScriptedGuard } from "./fallback-guard.ts";
import type { App } from "../src/app.ts";
import { answer, boot, fauxModels, removeDir, sessionCookie, TEST_ADMIN, TestClient, tempDir, toolCall, waitFor } from "./helpers.ts";

let app: App | undefined;
let dir: string | undefined;
const clients: TestClient[] = [];

afterEach(async () => {
	for (const client of clients.splice(0)) client.close();
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
});

/** All items a client received for a conversation, from snapshots and deltas, deduplicated by id. */
function itemsOf(client: TestClient, conversationId: string): Item[] {
	const byId = new Map<string, Item>();
	for (const frame of client.frames) {
		if ((frame.type === "snapshot" || frame.type === "items") && frame.conversationId === conversationId) {
			for (const item of frame.items) byId.set(item.id, item);
		}
	}
	return [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

describe("WebSocket API", () => {
	it("runs a tool-using turn end to end on a host", async () => {
		dir = await tempDir();
		const { faux, setup } = fauxModels();
		faux.setResponses([
			toolCall("bash", { host: "lab", command: "printf 'port=80\\npassword=hunter2\\n' > app.conf && cat app.conf" }, "c1"),
			toolCall("edit", { host: "lab", path: "app.conf", edits: [{ oldText: "port=80", newText: "port=8080" }] }, "c2"),
			toolCall("read", { host: "lab", path: "app.conf" }, "c3"),
			answer("Changed the port to 8080 on lab."),
		]);
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup } });
		const client = await TestClient.connect(app.url);
		clients.push(client);
		const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		expect(hello.agent).toMatchObject({ name: "Jeffi", protocol: 1, modelReady: true, vault: "absent" });
		expect(hello.hosts.map((h) => [h.name, h.tier, h.status])).toEqual([
			["lab", "lab", "unknown"],
			["prod", "prod", "unknown"],
		]);
		const root = hello.rootConversationId;
		expect(hello.conversations.find((c) => c.id === root)).toMatchObject({ kind: "chat", title: "Main" });

		expect((await client.request({ type: "subscribe", conversationId: root })).ok).toBe(true);
		const snapshot = await client.next<Extract<ServerFrame, { type: "snapshot" }>>((f) => f.type === "snapshot");
		expect(snapshot.live.status).toBe("idle");

		const ack = await client.request({ type: "submit", conversationId: root, text: "Change the port on lab to 8080", requestId: "req-1" });
		expect(ack.ok).toBe(true);
		await waitFor(() => itemsOf(client, root).some((i) => i.type === "assistant" && i.text.includes("8080")), 15_000, "final answer");

		const items = itemsOf(client, root);
		expect(items[0]).toMatchObject({ type: "user", text: "Change the port on lab to 8080", source: "owner" });
		const results = items.filter((i): i is ToolResultItem => i.type === "tool_result");
		expect(results.map((r) => [r.name, r.host, r.isError])).toEqual([
			["bash", "lab", false],
			["edit", "lab", false],
			["read", "lab", false],
		]);
		const [bash, edit, read] = results as [ToolResultItem, ToolResultItem, ToolResultItem];
		expect(bash.exitCode).toBe(0);
		expect(bash.arguments).toMatchObject({ host: "lab" });
		// Secrets in tool output never leave the process.
		expect(bash.output).toContain("port=80");
		expect(bash.output).not.toContain("hunter2");
		expect(bash.verdict).toMatchObject({ action: "allow", rule: "test.allow" });
		expect(edit.diff).toContain("+port=8080");
		expect(read.output).toContain("port=8080");
		expect(JSON.stringify(client.frames)).not.toContain("hunter2");
		// The tool really ran in the lab host's environment.
		expect(readFileSync(join(dir, "hosts", "lab", "app.conf"), "utf8")).toContain("port=8080");

		const live = [...client.frames].reverse().find((f): f is Extract<ServerFrame, { type: "live" }> => f.type === "live");
		expect(live?.live.usage.outputTokens).toBeGreaterThan(0);
	});

	it("reports an unknown host to the model without running anything", async () => {
		dir = await tempDir();
		const { faux, setup } = fauxModels();
		faux.setResponses([toolCall("bash", { host: "nope", command: "true" }, "c1"), answer("ok")]);
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup } });
		const client = await TestClient.connect(app.url);
		clients.push(client);
		const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		await client.request({ type: "subscribe", conversationId: hello.rootConversationId });
		await client.request({ type: "submit", conversationId: hello.rootConversationId, text: "go", requestId: "x" });
		const result = await waitFor(
			() => itemsOf(client, hello.rootConversationId).find((i): i is ToolResultItem => i.type === "tool_result"),
			10_000,
			"tool result",
		);
		expect(result).toMatchObject({ isError: true, diagnostic: "blocked" });
		expect(result.output).toContain('Unknown host "nope"');
	});

	it("submit is idempotent by requestId", async () => {
		dir = await tempDir();
		const { faux, setup } = fauxModels();
		faux.setResponses([answer("first"), answer("second")]);
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup } });
		const client = await TestClient.connect(app.url);
		clients.push(client);
		const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		const root = hello.rootConversationId;
		await client.request({ type: "subscribe", conversationId: root });
		const a = await client.request({ type: "submit", conversationId: root, text: "hello", requestId: "same-id" });
		await waitFor(() => itemsOf(client, root).some((i) => i.type === "assistant"), 10_000, "answer");
		// A reconnecting client re-sends the same frame.
		const other = await TestClient.connect(app.url);
		clients.push(other);
		const b = await other.request({ type: "submit", conversationId: root, text: "hello", requestId: "same-id" });
		expect(a.ok && b.ok).toBe(true);
		expect(a.ok && a.data).toEqual(b.ok && b.data);
		await new Promise((r) => setTimeout(r, 300));
		const users = itemsOf(client, root).filter((i) => i.type === "user");
		expect(users).toHaveLength(1);
		expect(faux.getPendingResponseCount()).toBe(1);
	});

	it("creates conversations and lists them", async () => {
		dir = await tempDir();
		const { faux, setup } = fauxModels();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup } });
		const client = await TestClient.connect(app.url);
		clients.push(client);
		await client.next((f) => f.type === "hello");
		const ack = await client.request({ type: "new_conversation", title: "Disk check" });
		expect(ack.ok).toBe(true);
		const id = (ack.ok && (ack.data as { conversationId: string }).conversationId) as string;
		const list = await client.next<Extract<ServerFrame, { type: "conversations" }>>((f) => f.type === "conversations" && f.conversations.some((c) => c.id === id));
		expect(list.conversations.find((c) => c.id === id)).toMatchObject({ kind: "chat", title: "Disk check", status: "idle" });
		const bad = await client.request({ type: "subscribe", conversationId: "999999" });
		expect(bad).toMatchObject({ ok: false });
	});
});

function closeOf(url: string, headers: Record<string, string>, origin?: string): Promise<{ code: number; reason: string; frames: number } | { status: number }> {
	return new Promise((resolve) => {
		const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws`, { headers, ...(origin === undefined ? {} : { origin }) });
		let frames = 0;
		socket.on("message", () => frames++);
		socket.on("close", (code, reason) => resolve({ code, reason: reason.toString(), frames }));
		socket.on("unexpected-response", (_req, res) => resolve({ status: res.statusCode ?? 0 }));
		socket.on("error", () => undefined);
	});
}

const post = (url: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
	fetch(`${url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: url, ...headers }, body: JSON.stringify(body) });
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0]!;

describe("auth", () => {
	it("first visit creates the admin; then login, sessions, logout; health and hooks stay open", async () => {
		dir = await tempDir();
		const { faux, setup } = fauxModels();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup } });
		const url = app.url;
		const health = await fetch(`${url}/api/health`);
		expect(health.status).toBe(200);
		expect(await health.json()).toMatchObject({ ok: true, protocol: 1, modelReady: true });
		expect((await fetch(`${url}/api/anything`)).status).toBe(401);
		expect(await (await fetch(`${url}/api/auth/state`)).json()).toMatchObject({ needsSetup: true });
		// Login before setup, short passwords, and a form post are refused.
		expect((await post(url, "/api/auth/login", TEST_ADMIN)).status).toBe(409);
		expect((await post(url, "/api/auth/setup", { username: "owner", password: "short" })).status).toBe(400);
		expect((await fetch(`${url}/api/auth/setup`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "username=a&password=bbbbbbbbbb" })).status).toBe(415);
		expect((await post(url, "/api/auth/setup", TEST_ADMIN, { Origin: "https://evil.example" })).status).toBe(403);
		const created = await post(url, "/api/auth/setup", TEST_ADMIN);
		expect(created.status).toBe(201);
		// Creating the admin is not a login: the UI shows the login screen next.
		expect(created.headers.get("set-cookie")).toBeNull();
		expect(await (await fetch(`${url}/api/auth/state`)).json()).toMatchObject({ needsSetup: false });
		const login = await post(url, "/api/auth/login", TEST_ADMIN);
		const setCookie = login.headers.get("set-cookie")!;
		expect(setCookie).toMatch(/^jeffi_session=[\w-]{40,}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
		const first = cookieOf(login);
		// Only one admin, ever.
		expect((await post(url, "/api/auth/setup", { username: "second", password: "another-password" })).status).toBe(409);
		expect(await (await fetch(`${url}/api/auth/state`, { headers: { cookie: first } })).json()).toMatchObject({ needsSetup: false, user: { username: "owner" }, sessions: 1 });
		expect((await fetch(`${url}/api/anything`, { headers: { cookie: first } })).status).toBe(404);
		// Wrong password; then a second session.
		expect((await post(url, "/api/auth/login", { username: "owner", password: "wrong-password" })).status).toBe(401);
		expect((await post(url, "/api/auth/login", { username: "nobody", password: TEST_ADMIN.password })).status).toBe(401);
		const second = cookieOf(await post(url, "/api/auth/login", TEST_ADMIN));
		// The database keeps only hashes of the session ids.
		const db = readFileSync(join(dir, "jeffi.sqlite")).toString("latin1") + readFileSync(join(dir, "jeffi.sqlite-wal")).toString("latin1");
		expect(db).not.toContain(first.split("=")[1]);
		expect(db).not.toContain(TEST_ADMIN.password);
		// A socket per session; signing out the others closes the first one's socket with CLOSE_UNAUTHORIZED.
		const a = await TestClient.connect(url, first);
		clients.push(a);
		await a.next((f) => f.type === "hello");
		const closed = new Promise<number>((resolve) => a.socket.on("close", (code) => resolve(code)));
		const others = await post(url, "/api/auth/logout-others", {}, { cookie: second });
		expect(await others.json()).toEqual({ ended: 1 });
		expect(await closed).toBe(CLOSE_UNAUTHORIZED);
		expect((await fetch(`${url}/api/anything`, { headers: { cookie: first } })).status).toBe(401);
		// Change password (needs the current one); the session that asked stays.
		expect((await post(url, "/api/auth/password", { current: "nope-nope-nope", password: "new-password-123" }, { cookie: second })).status).toBe(400);
		expect((await post(url, "/api/auth/password", { current: TEST_ADMIN.password, password: "new-password-123" }, { cookie: second })).status).toBe(200);
		expect((await post(url, "/api/auth/login", TEST_ADMIN)).status).toBe(401);
		expect((await post(url, "/api/auth/login", { username: "OWNER", password: "new-password-123" })).status).toBe(200);
		// Logout ends the session and clears the cookie.
		const out = await post(url, "/api/auth/logout", {}, { cookie: second });
		expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
		expect((await fetch(`${url}/api/anything`, { headers: { cookie: second } })).status).toBe(401);
	});

	it("the socket needs a live session and Jeffi's own Origin", async () => {
		dir = await tempDir();
		const { faux, setup } = fauxModels();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup } });
		const cookie = await sessionCookie(app.url);
		// No or a bad cookie: a completed upgrade closed with CLOSE_UNAUTHORIZED and no frames (browsers cannot see a 401).
		for (const bad of [{}, { cookie: "jeffi_session=not-a-session" }] as Record<string, string>[]) {
			expect(await closeOf(app.url, bad, app.url)).toEqual({ code: CLOSE_UNAUTHORIZED, reason: "unauthorized", frames: 0 });
		}
		// Another site's page (or no Origin at all) is refused before any upgrade.
		expect(await closeOf(app.url, { cookie }, "https://evil.example")).toEqual({ status: 403 });
		expect(await closeOf(app.url, { cookie }, app.url.replace("127.0.0.1", "localhost"))).toEqual({ status: 403 });
		expect(await closeOf(app.url, { cookie })).toEqual({ status: 403 });
		const ok = await TestClient.connect(app.url);
		clients.push(ok);
		const hello = await ok.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		expect(Math.abs(hello.serverTime - Date.now())).toBeLessThan(5_000);
		// `approvals` always follows `hello`.
		expect(ok.frames.map((f) => f.type).slice(0, 2)).toEqual(["hello", "approvals"]);
		// Sessions survive a restart (they are in the database).
		const url = app.url;
		await app.close();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup }, heartbeatMs: 100 });
		expect(await (await fetch(`${app.url}/api/auth/state`, { headers: { cookie } })).json()).toMatchObject({ user: { username: "owner" } });
		expect(url).not.toBe("");
		// reset-admin --clear (another process in production) ends everything at once: the open socket closes.
		const again = await TestClient.connect(app.url, cookie);
		clients.push(again);
		await again.next((f) => f.type === "hello");
		const closed = new Promise<number>((resolve) => again.socket.on("close", (code) => resolve(code)));
		const lines: string[] = [];
		expect(await resetAdmin(["--clear"], dir, (l) => lines.push(l))).toBe(0);
		expect(await closed).toBe(CLOSE_UNAUTHORIZED);
		expect(await (await fetch(`${app.url}/api/auth/state`, { headers: { cookie } })).json()).toMatchObject({ needsSetup: true });
	});

	it("hashes with scrypt, limits failed logins, and trusts X-Forwarded-Proto only from private addresses", async () => {
		dir = await tempDir();
		const { faux, setup } = fauxModels();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup } });
		await sessionCookie(app.url);
		const { DatabaseSync } = await import("node:sqlite");
		const db = new DatabaseSync(join(dir, "jeffi.sqlite"), { readOnly: true });
		const hash = (db.prepare("SELECT password_hash FROM users").get() as { password_hash: string }).password_hash;
		db.close();
		expect(hash).toMatch(/^scrypt\$32768\$8\$1\$/);
		expect(await verifyPassword(TEST_ADMIN.password, hash)).toBe(true);
		expect(await verifyPassword(`${TEST_ADMIN.password}x`, hash)).toBe(false);
		let now = 1_000_000;
		const limiter = new LoginLimiter(() => now);
		for (let i = 0; i < 10; i++) limiter.fail("10.0.0.9");
		expect(limiter.retryAfter("10.0.0.9")).toBeGreaterThan(0);
		expect(limiter.retryAfter("10.0.0.8")).toBe(0);
		now += 15 * 60_000 + 1;
		expect(limiter.retryAfter("10.0.0.9")).toBe(0);
		for (const a of ["127.0.0.1", "::ffff:127.0.0.1", "::1", "10.1.2.3", "172.17.0.1", "192.168.1.5", "fd00::1"]) expect(isTrustedProxy(a), a).toBe(true);
		for (const a of ["8.8.8.8", "::ffff:8.8.8.8", "172.32.0.1", "2001:db8::1", undefined]) expect(isTrustedProxy(a), String(a)).toBe(false);
		const req = (remote: string, headers: Record<string, string>) => ({ headers, socket: { remoteAddress: remote } }) as never;
		expect(ownOrigin(req("127.0.0.1", { host: "ops.example", "x-forwarded-proto": "https" }))).toBe("https://ops.example");
		expect(ownOrigin(req("8.8.8.8", { host: "ops.example", "x-forwarded-proto": "https" }))).toBe("http://ops.example");
		// Too many wrong passwords from one address: 429 with Retry-After, even for the right one.
		for (let i = 0; i < 10; i++) expect((await post(app.url, "/api/auth/login", { username: "owner", password: `wrong-${i}-xxxx` })).status).toBe(401);
		const limited = await post(app.url, "/api/auth/login", TEST_ADMIN);
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
	});
});

/** Open /ws offering subprotocols (no cookie unless given): the first frame's type or the close code, and the selected protocol. */
function openWith(url: string, protocols: string[], headers: Record<string, string> = {}, origin: string | null = url): Promise<{ first?: string; code?: number; status?: number; protocol: string }> {
	return new Promise((resolve) => {
		const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws`, protocols, { headers, ...(origin === null ? {} : { origin }) });
		socket.once("message", (data) => {
			const first = (JSON.parse(String(data)) as { type: string }).type;
			resolve({ first, protocol: socket.protocol });
			socket.close();
		});
		socket.on("close", (code) => resolve({ code, protocol: socket.protocol }));
		socket.on("unexpected-response", (_req, res) => resolve({ status: res.statusCode ?? 0, protocol: "" }));
		socket.on("error", () => undefined);
	});
}

describe("WebSocket tickets (proxies that drop the cookie on the upgrade)", () => {
	const ticketOf = async (url: string, cookie: string) => {
		const res = await post(url, "/api/auth/ws-ticket", {}, { cookie });
		expect(res.status).toBe(200);
		return ((await res.json()) as { ticket: string }).ticket;
	};

	it("POST /api/auth/ws-ticket needs a session, Jeffi's Origin and JSON; it renews the cookie", async () => {
		dir = await tempDir();
		const { faux, setup } = fauxModels();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup } });
		const cookie = await sessionCookie(app.url);
		expect((await post(app.url, "/api/auth/ws-ticket", {})).status).toBe(401);
		expect((await post(app.url, "/api/auth/ws-ticket", {}, { cookie: "jeffi_session=nope" })).status).toBe(401);
		expect((await post(app.url, "/api/auth/ws-ticket", {}, { cookie, Origin: "https://evil.example" })).status).toBe(403);
		expect((await fetch(`${app.url}/api/auth/ws-ticket`, { method: "POST", headers: { cookie, Origin: app.url, "Content-Type": "text/plain" }, body: "{}" })).status).toBe(415);
		expect((await fetch(`${app.url}/api/auth/ws-ticket`, { headers: { cookie } })).status).toBe(405);
		const res = await post(app.url, "/api/auth/ws-ticket", {}, { cookie });
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		// The 101 of a ticket socket cannot renew the cookie (it goes through the proxy's own upstream socket): this does.
		expect(res.headers.get("set-cookie")).toBe(`${cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`);
		const { ticket } = (await res.json()) as { ticket: string };
		expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
	});

	it("a ticket opens the socket without a cookie, once; the selected protocol is jeffi.v1, never the ticket", async () => {
		dir = await tempDir();
		const { faux, setup } = fauxModels();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup } });
		const cookie = await sessionCookie(app.url);
		const ticket = await ticketOf(app.url, cookie);
		expect(await openWith(app.url, ["jeffi.v1", `jeffi.ticket.${ticket}`])).toEqual({ first: "hello", protocol: "jeffi.v1" });
		// Used: the same ticket again is refused with the code the client treats as "logged out".
		expect(await openWith(app.url, ["jeffi.v1", `jeffi.ticket.${ticket}`])).toEqual({ code: CLOSE_UNAUTHORIZED, protocol: "jeffi.v1" });
		// Malformed, unknown, or two tickets.
		const other = await ticketOf(app.url, cookie);
		for (const bad of ["short", "x".repeat(43), `${other}!`]) expect(await openWith(app.url, ["jeffi.v1", `jeffi.ticket.${bad}`]), bad).toEqual({ code: CLOSE_UNAUTHORIZED, protocol: "jeffi.v1" });
		expect(await openWith(app.url, ["jeffi.v1", `jeffi.ticket.${other}`, `jeffi.ticket.${await ticketOf(app.url, cookie)}`])).toEqual({ code: CLOSE_UNAUTHORIZED, protocol: "jeffi.v1" });
		// No cookie and no ticket: still refused.
		expect(await openWith(app.url, ["jeffi.v1"])).toEqual({ code: CLOSE_UNAUTHORIZED, protocol: "jeffi.v1" });
		expect(await openWith(app.url, [])).toEqual({ code: CLOSE_UNAUTHORIZED, protocol: "" });
		// A ticket does not bypass the Origin check (and is not spent by a refused Origin).
		const third = await ticketOf(app.url, cookie);
		expect(await openWith(app.url, ["jeffi.v1", `jeffi.ticket.${third}`], {}, "https://evil.example")).toEqual({ status: 403, protocol: "" });
		expect(await openWith(app.url, ["jeffi.v1", `jeffi.ticket.${third}`], {}, null)).toEqual({ status: 403, protocol: "" });
		expect(await openWith(app.url, ["jeffi.v1", `jeffi.ticket.${third}`])).toEqual({ first: "hello", protocol: "jeffi.v1" });
		// Offered without jeffi.v1, the ticket is never selected as the protocol (the handshake fails instead).
		const fourth = await ticketOf(app.url, cookie);
		const echoed = await openWith(app.url, [`jeffi.ticket.${fourth}`]);
		expect(echoed.protocol).not.toContain(fourth);
		// The cookie path still works, with or without jeffi.v1 offered.
		expect(await openWith(app.url, [], { cookie })).toEqual({ first: "hello", protocol: "" });
		expect(await openWith(app.url, ["jeffi.v1"], { cookie })).toEqual({ first: "hello", protocol: "jeffi.v1" });
		expect(app.url).not.toBe("");
	});

	it("a ticket dies with its session, and a ticket socket closes when its session ends", async () => {
		dir = await tempDir();
		const { faux, setup } = fauxModels();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup } });
		const cookie = await sessionCookie(app.url);
		const second = cookieOf(await post(app.url, "/api/auth/login", TEST_ADMIN));
		// A socket opened with a ticket of `second` closes with CLOSE_UNAUTHORIZED on its logout.
		const live = new WebSocket(`${app.url.replace(/^http/, "ws")}/ws`, ["jeffi.v1", `jeffi.ticket.${await ticketOf(app.url, second)}`], { origin: app.url });
		await new Promise((resolve) => live.once("message", resolve));
		const closed = new Promise<number>((resolve) => live.on("close", (code) => resolve(code)));
		const unused = await ticketOf(app.url, second);
		expect((await post(app.url, "/api/auth/logout", {}, { cookie: second })).status).toBe(200);
		expect(await closed).toBe(CLOSE_UNAUTHORIZED);
		// An unused ticket of the ended session is refused.
		expect(await openWith(app.url, ["jeffi.v1", `jeffi.ticket.${unused}`])).toEqual({ code: CLOSE_UNAUTHORIZED, protocol: "jeffi.v1" });
		// A ticket issued before reset-admin --clear (another process: no in-memory purge) is refused too.
		const before = await ticketOf(app.url, cookie);
		expect(await resetAdmin(["--clear"], dir, () => undefined)).toBe(0);
		expect(await openWith(app.url, ["jeffi.v1", `jeffi.ticket.${before}`])).toEqual({ code: CLOSE_UNAUTHORIZED, protocol: "jeffi.v1" });
	});

	it("tickets expire after 30 s, are rate-limited per session, and the header parser finds exactly one", () => {
		let now = 1_000_000;
		const tickets = new WsTickets(() => now);
		const a = tickets.issue("s1")!;
		const b = tickets.issue("s1")!;
		expect(a).not.toBe(b);
		expect(tickets.consume(a)).toBe("s1");
		expect(tickets.consume(a)).toBeUndefined();
		now += WS_TICKET_TTL_MS;
		expect(tickets.consume(b)).toBeUndefined();
		const c = tickets.issue("s2")!;
		tickets.dropEnded((hash) => hash !== "s2");
		expect(tickets.consume(c)).toBeUndefined();
		// 30 per session per minute.
		now += 120_000;
		for (let i = 0; i < 30; i++) expect(tickets.issue("s3")).toBeDefined();
		expect(tickets.issue("s3")).toBeUndefined();
		expect(tickets.issue("s4")).toBeDefined();
		now += 60_001;
		expect(tickets.issue("s3")).toBeDefined();
		const t = "A".repeat(43);
		expect(offeredTicket(undefined)).toBeUndefined();
		expect(offeredTicket("jeffi.v1")).toBeUndefined();
		expect(offeredTicket(`jeffi.v1, jeffi.ticket.${t}`)).toBe(t);
		expect(offeredTicket(`jeffi.v1, jeffi.ticket.${t}, jeffi.ticket.${t}`)).toBe("");
		expect(offeredTicket("jeffi.v1, jeffi.ticket.bad")).toBe("");
	});
});

describe("protocol extras", () => {
	it("sends heartbeats with the server clock", async () => {
		dir = await tempDir();
		const { faux, setup } = fauxModels();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup }, heartbeatMs: 100 });
		const client = await TestClient.connect(app.url);
		clients.push(client);
		const beat = await client.next<Extract<ServerFrame, { type: "heartbeat" }>>((f) => f.type === "heartbeat", 2_000);
		expect(Math.abs(beat.serverTime - Date.now())).toBeLessThan(5_000);
		// The ws client answers pings, so the server keeps the socket over several intervals.
		await new Promise((r) => setTimeout(r, 450));
		expect(client.socket.readyState).toBe(WebSocket.OPEN);
	});

	it("terminates a socket that stops answering pings", async () => {
		dir = await tempDir();
		const { faux, setup } = fauxModels();
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup }, heartbeatMs: 100 });
		const socket = new WebSocket(`${app.url.replace(/^http/, "ws")}/ws`, { autoPong: false, headers: { cookie: await sessionCookie(app.url) }, origin: app.url });
		const closed = new Promise<number>((resolve) => socket.on("close", (code) => resolve(code)));
		const started = Date.now();
		const code = await closed;
		// terminate() drops the TCP connection: no close frame, so the client sees 1006.
		expect(code).toBe(1006);
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	it("carries the submit requestId on the user item and on queued inputs, and reports run usage", async () => {
		dir = await tempDir();
		const { faux, setup } = fauxModels();
		let release: () => void = () => undefined;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		faux.setResponses([async () => (await gate, answer("first done")), answer("second done")]);
		app = await boot({ dataDir: dir, guard: createScriptedGuard(), faux: { faux, setup } });
		const client = await TestClient.connect(app.url);
		clients.push(client);
		const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		const root = hello.rootConversationId;
		await client.request({ type: "subscribe", conversationId: root });
		await client.request({ type: "submit", conversationId: root, text: "one", requestId: "rq-1" });
		await client.request({ type: "submit", conversationId: root, text: "two", requestId: "rq-2" });
		const queued = await client.next<Extract<ServerFrame, { type: "live" }>>((f) => f.type === "live" && f.live.queue.length > 0);
		expect(queued.live.queue[0]).toMatchObject({ text: "two", requestId: "rq-2", mode: "follow_up" });
		release();
		await waitFor(() => itemsOf(client, root).some((i) => i.type === "assistant" && i.text === "second done"), 10_000, "both answers");
		const users = itemsOf(client, root).filter((i) => i.type === "user");
		expect(users.map((u) => [u.text, u.type === "user" ? u.requestId : undefined])).toEqual([
			["one", "rq-1"],
			["two", "rq-2"],
		]);
		const last = await client.next<Extract<ServerFrame, { type: "live" }>>((f) => f.type === "live" && f.live.status === "idle" && f.live.runUsage !== undefined);
		expect(last.live.runUsage?.outputTokens).toBeGreaterThan(0);
		expect(last.live.usage.outputTokens).toBeGreaterThanOrEqual(last.live.runUsage!.outputTokens);
	});

	it("parses ssh-keygen fingerprint lines, ED25519 first", () => {
		expect(parseFingerprints(["3072 SHA256:rsa jeffi-x (RSA)", "256 SHA256:ed jeffi-x (ED25519)"]).map((k) => [k.fingerprint, k.keyType, k.bits])).toEqual([
			["SHA256:ed", "ED25519", 256],
			["SHA256:rsa", "RSA", 3072],
		]);
	});
});
