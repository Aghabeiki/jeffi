/**
 * Behind a reverse proxy / tunnel: the proxy rewrites Host to Jeffi's own address while the browser's Origin is the
 * public https address. Jeffi refuses that Origin until it is listed (JEFFI_ORIGINS here); then login and the WebSocket
 * work through the proxy, the cookie is Secure, and an unlisted origin is still refused.
 *
 * Some preview gateways go further: it re-opens the WebSocket upstream itself, with Origin
 * `http://127.0.0.1:<port>`, the browser's subprotocols, and NO cookie. The page then authenticates the socket with a
 * one-time ticket offered as a subprotocol (POST /api/auth/ws-ticket).
 */
import { connect } from "node:net";
import { createServer, request, type Server } from "node:http";
import WebSocket from "ws";
import { E2E_ADMIN } from "../lib/daemon.ts";
import { startGateway } from "../lib/gateway.ts";
import { assistant, expect, send, test } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

const FAKE = "https://pv-e2e.example.net";

/** A tiny proxy: forwards everything to `target` with Host rewritten to the target's own address. */
function startProxy(target: URL): Promise<{ server: Server; port: number }> {
	const server = createServer((req, res) => {
		const up = request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } }, (r) => {
			res.writeHead(r.statusCode ?? 502, r.headers);
			r.pipe(res);
		});
		up.on("error", () => res.writeHead(502).end());
		req.pipe(up);
	});
	server.on("upgrade", (req, socket, head) => {
		const up = connect(Number(target.port), target.hostname, () => {
			const headers = { ...req.headers, host: target.host };
			up.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
			up.write(head);
			socket.pipe(up).pipe(socket);
		});
		up.on("error", () => socket.destroy());
		socket.on("error", () => up.destroy());
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port })));
}

test.use({ daemonOptions: { env: { JEFFI_ORIGINS: FAKE } } });

test("login and websocket through a Host-rewriting proxy work for a listed origin only", async ({ daemon }) => {
	const { server, port } = await startProxy(new URL(daemon.url));
	const via = `http://127.0.0.1:${port}`;
	try {
		const login = (origin: string) =>
			fetch(`${via}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(E2E_ADMIN) });
		const bad = await login("https://evil.example");
		expect(bad.status).toBe(403);
		const good = await login(FAKE);
		expect(good.status).toBe(200);
		const setCookie = good.headers.get("set-cookie") ?? "";
		expect(setCookie).toContain("; Secure");
		expect(setCookie).toContain("SameSite=Strict");
		const cookie = setCookie.split(";")[0]!;

		const open = (origin: string) =>
			new Promise<string>((resolve) => {
				const ws = new WebSocket(`${via.replace(/^http/, "ws")}/ws`, { headers: { cookie }, origin });
				ws.once("message", () => {
					ws.close();
					resolve("open");
				});
				ws.once("unexpected-response", (_r, res) => resolve(`http ${res.statusCode}`));
				ws.once("error", () => resolve("error"));
			});
		expect(await open(FAKE)).toBe("open");
		expect(await open("https://evil.example")).toBe("http 403");
		expect(daemon.log).toContain(`[auth] refused origin https://evil.example (Jeffi sees itself as ${daemon.url})`);
	} finally {
		server.close();
	}
});

test("Settings → Account lists the env address read-only and edits the others", async ({ app }) => {
	await openSettings(app, "account");
	const section = app.locator("#account-addresses");
	await expect(section.getByTestId("address-list")).toContainText(`${FAKE}`);
	await expect(section.getByTestId("address-list")).toContainText("from JEFFI_ORIGINS");
	await expect(section.getByRole("button", { name: `Remove ${FAKE}` })).toHaveCount(0);
	await section.getByTestId("address-input").fill("https://*.example.net");
	await expect(section.getByText("No wildcards")).toBeVisible();
	await expect(section.getByTestId("address-add")).toBeDisabled();
	await section.getByTestId("address-input").fill("https://second.example.net");
	await section.getByTestId("address-add").click();
	await expect(section.getByTestId("address-list")).toContainText("https://second.example.net");
	await section.getByRole("button", { name: "Remove https://second.example.net" }).click();
	await expect(section.getByTestId("address-list")).not.toContainText("second.example.net");
});

test("through a gateway that re-opens the WebSocket without the cookie, the page logs in and chats (ticket subprotocol)", async ({ page, daemon }) => {
	const { server, port, log } = await startGateway(new URL(daemon.url));
	const via = `http://127.0.0.1:${port}`;
	try {
		await page.addInitScript(() => localStorage.setItem("jeffi.tour", "done"));
		await page.goto(via);
		const login = page.getByTestId("login");
		await expect(login).toBeVisible();
		await login.getByLabel("Username", { exact: true }).fill(E2E_ADMIN.username);
		await login.getByLabel("Password", { exact: true }).fill(E2E_ADMIN.password);
		await login.getByRole("button", { name: "Log in" }).click();
		await expect(page.locator(".composer-input")).toBeVisible();
		await expect(page.locator(".conn-banner")).toHaveCount(0);
		await send(page, "hello through the gateway");
		await expect(assistant(page, "You said: \u201chello through the gateway\u201d")).toBeVisible({ timeout: 30_000 });
		// The browser sent its cookie, the gateway dropped it upstream: the ticket did it. The daemon selected the fixed
		// protocol, never the ticket.
		const used = log.upstream.find((u) => u.selected !== "");
		expect(used).toBeDefined();
		expect(used!.browserCookie).toBe(true);
		expect(used!.protocols[0]).toBe("jeffi.v1");
		expect(used!.protocols[1]).toMatch(/^jeffi\.ticket\.[A-Za-z0-9_-]{43}$/);
		expect(used!.selected).toBe("jeffi.v1");
		const ticket = used!.protocols[1]!.slice("jeffi.ticket.".length);
		expect(daemon.log).not.toContain(ticket);
		// A replay of that ticket (e.g. from a proxy log) is refused with the "logged out" close code.
		const replay = await new Promise<number>((resolve) => {
			const ws = new WebSocket(`${daemon.url.replace(/^http/, "ws")}/ws`, used!.protocols, { origin: daemon.url });
			ws.on("close", (code) => resolve(code));
			ws.on("error", () => undefined);
		});
		expect(replay).toBe(4401);
		// A reload connects again with a fresh ticket.
		const before = log.upstream.length;
		await page.reload();
		await expect(page.locator(".composer-input")).toBeVisible();
		await expect(page.locator(".conn-banner")).toHaveCount(0);
		const again = log.upstream.slice(before).find((u) => u.selected === "jeffi.v1");
		expect(again?.protocols[1]).not.toBe(used!.protocols[1]);
		// Signing out elsewhere closes the gateway's socket with the "logged out" code: the page shows the login screen.
		await fetch(`${daemon.url}/api/auth/logout-others`, { method: "POST", headers: { "content-type": "application/json", origin: daemon.url, cookie: `jeffi_session=${daemon.session}` }, body: "{}" });
		await expect(page.getByTestId("login")).toBeVisible({ timeout: 30_000 });
	} finally {
		server.close();
	}
});
