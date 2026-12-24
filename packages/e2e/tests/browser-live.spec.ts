/**
 * The browser live view over VNC, end to end: the agent opens a test page in its browser (the real Chromium container,
 * headful on Xvfb, x11vnc on a Unix socket), the owner watches it through a preview gateway
 * (which re-opens WebSockets without the cookie, so the VNC socket authenticates with a one-time ticket), takes control,
 * clicks and types into the page with the mouse/keyboard (desktop) or touch and the on-screen keyboard path (phone), and
 * the test site sees the effect. Scale (fit, 1:1, zoom, pinch) and full screen on both. Screens go to $LIVE_SHOTS
 * (default packages/e2e/screens) as live-*.png.
 */
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { browserSiteHost, REPO } from "../lib/daemon.ts";
import { startGateway } from "../lib/gateway.ts";
import { assistant, expect, send, test } from "../lib/fixtures.ts";

const SHOTS = process.env.LIVE_SHOTS ?? join(REPO, "packages", "e2e", "screens");
const PORT = 43000 + (process.pid % 8000);
// The Docker host's address on the browser network: asked for when the suite runs (beforeAll), not when the spec loads.
let HOST = "";
let SITE = "";

/**
 * The test page: a big button over the top half and a big text field lower down (fixed positions, so a point on the
 * screen is easy to aim at). Both report to /hit.
 */
const PAGE = `<!doctype html><meta charset="utf-8"><title>Live test</title>
<style>body{margin:0;font-family:sans-serif}#b{position:fixed;left:0;top:0;width:100vw;height:50vh;font-size:40px;background:#2a6}
#t{position:fixed;left:10vw;top:60vh;width:80vw;height:20vh;font-size:40px}</style>
<button id="b" onclick="fetch('/hit?b=clicked');this.textContent='clicked'">Click me</button>
<input id="t" autocomplete="off" oninput="fetch('/hit?t='+encodeURIComponent(this.value))">`;

let server: Server;
const hits: string[] = [];

test.beforeAll(async () => {
	HOST = browserSiteHost();
	SITE = `http://${HOST}:${PORT}`;
	server = createServer((req, res) => {
		const url = req.url ?? "";
		if (url === "/live") return res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
		if (url.startsWith("/hit?")) {
			hits.push(decodeURIComponent(url.slice(5)));
			return res.writeHead(204).end();
		}
		res.writeHead(404).end();
	});
	await new Promise<void>((r) => server.listen(PORT, HOST, () => r()));
});
test.afterAll(async () => {
	server.closeAllConnections();
	await new Promise<void>((r) => server.close(() => r()));
});

test.use({ daemonOptions: { browser: true } });

/** Open Jeffi through the gateway (its cookie set for the gateway's origin, as a logged-in browser would have it). */
async function openViaGateway(page: Page, daemon: { url: string; session?: string }) {
	const gateway = await startGateway(new URL(daemon.url));
	const via = `http://127.0.0.1:${gateway.port}`;
	await page.context().addCookies([{ name: "jeffi_session", value: daemon.session!, url: via, httpOnly: true, sameSite: "Strict" }]);
	await page.addInitScript(() => localStorage.setItem("jeffi.tour", "done"));
	await page.goto(via);
	await expect(page.locator(".composer-input")).toBeVisible();
	await expect(page.locator(".conn-banner")).toHaveCount(0);
	return gateway;
}

/** A point on the remote screen (fractions of its width/height) in page coordinates. */
async function at(canvas: Locator, fx: number, fy: number): Promise<{ x: number; y: number }> {
	const box = (await canvas.boundingBox())!;
	return { x: box.x + box.width * fx, y: box.y + box.height * fy };
}

async function startLive(page: Page) {
	await send(page, `browse ${SITE}/live`);
	await expect(assistant(page, /Browsed it\. Screenshot taken\./)).toBeVisible({ timeout: 60_000 });
	const live = page.getByTestId("browser-live");
	await live.getByTestId("browser-watch").click();
	const status = page.getByTestId("live-status");
	await expect(status).toHaveAttribute("data-state", "connected", { timeout: 30_000 });
	const canvas = page.getByTestId("browser-live-vnc").locator("canvas");
	await expect(canvas).toBeVisible();
	await expect(page.getByTestId("browser-live-vnc")).toHaveAttribute("data-fb", "1280x800");
	return { live, status, canvas };
}

const scaleOf = async (page: Page) => Number(await page.getByTestId("browser-live-vnc").getAttribute("data-scale"));

// The button covers the page's top half (screen y 87..487 of 800: Chromium's toolbar is above the page), the field
// page y 60%..80% (screen y 480..640).
const BUTTON = { fx: 0.5, fy: 0.3 };
const FIELD = { fx: 0.5, fy: 0.73 };

test("desktop: watch through a cookie-dropping gateway (ticket), take control, click and type; scale and full screen", async ({ page, daemon }) => {
	const gateway = await openViaGateway(page, daemon);
	try {
		const { live, status, canvas } = await startLive(page);
		await expect(status).toHaveText("view only");
		// The VNC socket went through the gateway without the cookie: the ticket in the subprotocols did it.
		const vnc = gateway.log.upstream.find((u) => u.path.startsWith("/ws/browser-vnc") && u.selected !== "");
		expect(vnc).toBeDefined();
		expect(vnc!.path).toMatch(/[?&]mode=view/);
		expect(vnc!.browserCookie).toBe(true);
		expect(vnc!.protocols[0]).toBe("jeffi.v1");
		expect(vnc!.protocols[1]).toMatch(/^jeffi\.ticket\./);
		expect(vnc!.selected).toBe("jeffi.v1");
		expect(daemon.log).not.toContain(vnc!.protocols[1]!.slice("jeffi.ticket.".length));

		// View only: a click does nothing on the page.
		const button = await at(canvas, BUTTON.fx, BUTTON.fy);
		await page.mouse.click(button.x, button.y);
		await page.waitForTimeout(1000);
		expect(hits).not.toContain("b=clicked");

		// Take control: the agent is paused, the owner's click and typing reach the page.
		await page.getByTestId("live-control").click();
		await expect(status).toHaveText("in control", { timeout: 30_000 });
		await expect(live.locator(".live-badge", { hasText: "agent paused" })).toBeVisible();
		await page.mouse.click(button.x, button.y);
		await expect.poll(() => hits.includes("b=clicked"), { timeout: 15_000 }).toBe(true);
		const field = await at(canvas, FIELD.fx, FIELD.fy);
		await page.mouse.click(field.x, field.y);
		await page.waitForTimeout(300);
		await page.keyboard.type("hello", { delay: 60 });
		await expect.poll(() => hits.includes("t=hello"), { timeout: 15_000 }).toBe(true);
		await page.waitForTimeout(500);
		await page.screenshot({ path: join(SHOTS, "live-desktop.png") });

		// Scale: 1:1 shows the screen at its size, fit shrinks it into the panel, zoom steps.
		await page.getByTestId("live-actual").click();
		await expect.poll(() => scaleOf(page)).toBe(1);
		await expect.poll(async () => Math.round((await canvas.boundingBox())!.width)).toBe(1280);
		await page.getByTestId("live-fit").click();
		await expect.poll(() => scaleOf(page)).toBeLessThan(1);
		const fit = await scaleOf(page);
		await page.getByTestId("live-zoom-in").click();
		await expect.poll(() => scaleOf(page)).toBeGreaterThan(fit);
		await page.getByTestId("live-zoom-out").click();
		await page.getByTestId("live-zoom-out").click();
		await expect.poll(() => scaleOf(page)).toBeLessThan(fit);

		// Full screen (the Fullscreen API, or the overlay where it is refused), fit upscales to the whole window.
		await page.getByTestId("live-fit").click();
		await page.getByTestId("live-fullscreen").click();
		const stage = page.getByTestId("live-stage");
		await expect(stage).not.toHaveAttribute("data-fullscreen", "off");
		await expect.poll(async () => (await page.getByTestId("live-scroller").boundingBox())!.height).toBeGreaterThan(700);
		await page.waitForTimeout(500);
		await page.screenshot({ path: join(SHOTS, "live-fullscreen-desktop.png") });
		await page.getByTestId("live-fullscreen").click();
		await expect(stage).toHaveAttribute("data-fullscreen", "off");

		// Release: view only again, the agent may act.
		await page.getByTestId("live-control").click();
		await expect(status).toHaveText("view only", { timeout: 30_000 });
		await expect(live.locator(".live-badge", { hasText: "agent paused" })).toHaveCount(0);
	} finally {
		gateway.server.close();
	}
});

test.describe("phone", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("phone: tap to click, the on-screen keyboard path to type, pinch to zoom, key bar, full screen", async ({ page, daemon }) => {
		const gateway = await openViaGateway(page, daemon);
		try {
			const { status, canvas } = await startLive(page);
			await page.getByTestId("live-control").click();
			await expect(status).toHaveText("in control", { timeout: 30_000 });
			await expect(page.getByTestId("live-keybar")).toBeVisible();
			await expect(page.getByTestId("live-keyboard")).toBeVisible();
			await page.screenshot({ path: join(SHOTS, "live-phone.png") });

			const before = hits.length;
			const button = await at(canvas, BUTTON.fx, BUTTON.fy);
			await page.touchscreen.tap(button.x, button.y);
			await expect.poll(() => hits.slice(before).includes("b=clicked"), { timeout: 15_000 }).toBe(true);
			const field = await at(canvas, FIELD.fx, FIELD.fy);
			await page.touchscreen.tap(field.x, field.y);
			await page.waitForTimeout(500);
			// The keyboard button focuses the hidden input the phone's keyboard types into; its input becomes key presses.
			await page.getByTestId("live-keyboard").click();
			await expect(page.getByTestId("live-kbd")).toBeFocused();
			await page.keyboard.type("abc", { delay: 80 });
			await expect.poll(() => hits.slice(before).includes("t=abc"), { timeout: 15_000 }).toBe(true);
			// The key bar: Backspace removes the last character.
			await page.getByTestId("live-keybar").getByRole("button", { name: "Backspace" }).click();
			await expect.poll(() => hits.slice(before).includes("t=ab"), { timeout: 15_000 }).toBe(true);

			// Pinch out zooms the view (never sent to the page as Ctrl+wheel).
			const fit = await scaleOf(page);
			const cdp = await page.context().newCDPSession(page);
			const c = await at(canvas, 0.5, 0.5);
			const touch = (type: "touchStart" | "touchMove" | "touchEnd", d: number) =>
				cdp.send("Input.dispatchTouchEvent", {
					type,
					touchPoints: type === "touchEnd" ? [] : [{ x: c.x - d, y: c.y, id: 1 }, { x: c.x + d, y: c.y, id: 2 }],
				});
			await touch("touchStart", 20);
			for (let d = 25; d <= 120; d += 5) {
				await touch("touchMove", d);
				await page.waitForTimeout(16);
			}
			await touch("touchEnd", 0);
			await expect.poll(() => scaleOf(page)).toBeGreaterThan(fit * 1.5);
			await page.getByTestId("live-fit").click();
			await expect.poll(() => scaleOf(page)).toBeCloseTo(fit, 2);

			await page.getByTestId("live-fullscreen").click();
			await expect(page.getByTestId("live-stage")).not.toHaveAttribute("data-fullscreen", "off");
			await page.waitForTimeout(500);
			await page.screenshot({ path: join(SHOTS, "live-fullscreen-phone.png") });
			await page.getByTestId("live-fullscreen").click();
			await expect(page.getByTestId("live-stage")).toHaveAttribute("data-fullscreen", "off");
		} finally {
			gateway.server.close();
		}
	});
});
