/**
 * Coming back to an open page inside Home Assistant. The Supervisor's Ingress session lasts 15 minutes and Home Assistant
 * renews it when the page is shown again, at the same moment Jeffi reconnects: for a short while everything is refused
 * with 401 in front of Jeffi. The stand-in Supervisor below is in front of a real server's Ingress listener and does that.
 */
import { createServer, request, type IncomingMessage } from "node:http";
import { connect, createServer as createTcpServer, type Socket } from "node:net";
import type { Page } from "@playwright/test";
import { expect, test } from "../lib/fixtures.ts";

const BASE = "/api/hassio_ingress/e2e";
const PERSON = { "x-remote-user-id": "e2e-person", "x-remote-user-name": "robin", "x-remote-user-display-name": "Robin" };

const freePort = () =>
	new Promise<number>((resolve) => {
		const s = createTcpServer().listen(0, "127.0.0.1", () => {
			const { port } = s.address() as { port: number };
			s.close(() => resolve(port));
		});
	});

async function startSupervisor(ingressPort: number) {
	const sockets = new Set<Socket>();
	let refusal: number | undefined;
	const asked: string[] = [];
	const forward = (req: IncomingMessage) => ({ path: req.url!.slice(BASE.length), headers: { ...req.headers, ...PERSON, "x-forwarded-host": req.headers.host! } });
	const server = createServer((req, res) => {
		if (refusal !== undefined && req.url!.slice(BASE.length).startsWith("/api/")) {
			asked.push(req.url!);
			res.writeHead(refusal, { "content-type": "text/plain" }).end(`${refusal}`);
			return;
		}
		const up = request({ host: "127.0.0.1", port: ingressPort, method: req.method, ...forward(req) }, (r) => {
			res.writeHead(r.statusCode ?? 502, r.headers);
			r.pipe(res);
		});
		up.on("error", () => res.writeHead(502).end());
		req.pipe(up);
	});
	server.on("upgrade", (req, socket: Socket, head) => {
		if (refusal !== undefined) return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
		const up = connect(ingressPort, "127.0.0.1", () => {
			const { path, headers } = forward(req);
			up.write(`GET ${path} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${String(v)}`).join("\r\n")}\r\n\r\n`);
			up.write(head);
			socket.pipe(up).pipe(socket);
		});
		sockets.add(socket);
		up.on("error", () => socket.destroy());
		socket.on("error", () => up.destroy());
		socket.on("close", () => sockets.delete(socket));
	});
	const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
	return {
		url: `http://127.0.0.1:${port}${BASE}/`,
		asked,
		/** The session ran out (or the app is away): refuse every call and drop the open sockets, as a slept phone finds them. */
		refuse(status = 401) {
			refusal = status;
			for (const s of sockets) s.destroy();
		},
		renew() {
			refusal = undefined;
		},
		close() {
			server.closeAllConnections();
			server.close();
		},
	};
}

async function setHidden(page: Page, hidden: boolean): Promise<void> {
	await page.evaluate((value) => {
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (value ? "hidden" : "visible") });
		document.dispatchEvent(new Event("visibilitychange"));
	}, hidden);
}

const ingressPort = await freePort();
test.use({ daemonOptions: { env: { INGRESS_PORT: String(ingressPort), INGRESS_PEER: "127.0.0.1" }, hosts: [], trust: [] } });

async function open(page: Page, url: string): Promise<void> {
	await page.addInitScript(() => localStorage.setItem("jeffi.tour", "done"));
	await page.goto(url);
	await expect(page.locator(".composer-input")).toBeVisible();
	await expect(page.locator(".transcript-loading")).toHaveCount(0);
	await expect(page.locator(".conn-banner")).toHaveCount(0);
}

test("an answer that comes at once flashes no connecting text", async ({ page, daemon }) => {
	expect(daemon.url).toBeTruthy();
	const supervisor = await startSupervisor(ingressPort);
	try {
		await page.addInitScript(() => {
			new MutationObserver(() => {
				if (document.body?.textContent?.includes("Connecting…")) document.documentElement.dataset.flashed = "yes";
			}).observe(document, { childList: true, subtree: true, characterData: true });
		});
		await open(page, supervisor.url);
		expect(await page.evaluate(() => document.documentElement.dataset.flashed)).toBeUndefined();
	} finally {
		supervisor.close();
	}
});

test("coming back while the Ingress session is being renewed keeps the chat and what was typed", async ({ page, daemon }) => {
	expect(daemon.url).toBeTruthy();
	const supervisor = await startSupervisor(ingressPort);
	try {
		await open(page, supervisor.url);
		await page.locator(".composer-input").fill("half a sentence");
		// Every full-page card the person could be shown, however briefly.
		await page.evaluate(() => {
			new MutationObserver(() => {
				if (document.querySelector(".auth-screen")) document.documentElement.dataset.flashed = "yes";
			}).observe(document.body, { childList: true, subtree: true });
		});

		await setHidden(page, true);
		supervisor.refuse();
		await expect(page.locator(".conn-banner")).toBeVisible();
		const whileHidden = supervisor.asked.length;
		await page.waitForTimeout(4_000);
		// A hidden tab asks at most what was already on its way, never the sign-in state again and again.
		expect(supervisor.asked.length - whileHidden).toBeLessThanOrEqual(1);

		await setHidden(page, false);
		await page.waitForTimeout(2_000); // Home Assistant renews the session a moment later
		await expect(page.locator(".conn-banner")).toContainText("reconnecting");
		await expect(page.locator(".conn-banner")).not.toContainText("session may have ended");
		supervisor.renew();

		await expect(page.locator(".conn-banner")).toHaveCount(0, { timeout: 20_000 });
		await expect(page.locator(".composer-input")).toHaveValue("half a sentence");
		expect(await page.evaluate(() => document.documentElement.dataset.flashed)).toBeUndefined();
	} finally {
		supervisor.close();
	}
});

test("a refusal that does not pass ends in one card, which reloads the page", async ({ page, daemon }) => {
	expect(daemon.url).toBeTruthy();
	const supervisor = await startSupervisor(ingressPort);
	try {
		await open(page, supervisor.url);
		supervisor.refuse();
		const card = page.getByTestId("auth-unreachable");
		await expect(card).toContainText("Home Assistant needs to sign you in again.", { timeout: 30_000 });
		await expect(card).not.toContainText(/\d{3}/);
		const settled = supervisor.asked.length;
		await page.waitForTimeout(3_000);
		expect(supervisor.asked.length).toBe(settled);
		supervisor.renew();
		await card.getByRole("button", { name: "Reload the page" }).click();
		await expect(page.locator(".composer-input")).toBeVisible();
	} finally {
		supervisor.close();
	}
});

test("an app that is restarting gets the same patience, then a plain card", async ({ page, daemon }) => {
	expect(daemon.url).toBeTruthy();
	const supervisor = await startSupervisor(ingressPort);
	try {
		await page.addInitScript(() => localStorage.setItem("jeffi.tour", "done"));
		supervisor.refuse(502);
		await page.goto(supervisor.url);
		const card = page.getByTestId("auth-unreachable");
		await expect(page.getByRole("status")).toHaveText("Connecting…");
		await page.waitForTimeout(4_000);
		await expect(card).toHaveCount(0);
		await expect(card).toContainText("Can't reach Jeffi. It may be restarting.", { timeout: 30_000 });
		supervisor.renew();
		await card.getByRole("button", { name: "Try again" }).click();
		await expect(page.locator(".composer-input")).toBeVisible();
	} finally {
		supervisor.close();
	}
});
