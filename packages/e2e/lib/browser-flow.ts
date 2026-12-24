/**
 * The browser, end to end (tests/browser.spec.ts and tests/browser-gatekeeper.spec.ts): the server with `browser:` (the real
 * Chromium container, docker/browser) and a local site on the Docker host's LAN address (the browser has a normal network). Compact rendering (action +
 * origin badge, collapsed snapshot, screenshot thumbnail), the live view panel, and the per-site approval for
 * interacting. `direct`: the server is a local process running the Docker CLI; screens go to packages/e2e/screens/browser-*.png.
 * `gatekeeper`: the production shape, the server in its container without Docker, the gatekeeper container beside it.
 */
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { browserSiteHost, REPO } from "./daemon.ts";
import { assistant, expect, send, test } from "./fixtures.ts";

const SCREENS = join(REPO, "packages", "e2e", "screens");
const docker = (args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();

export function browserFlow(mode: "direct" | "gatekeeper"): void {
	const PORT = 41000 + (process.pid % 8000) + (mode === "gatekeeper" ? 1 : 0);
	// The Docker host's address on the browser network: asked for when the suite runs, not when the spec loads.
	let SITE = "";
	let server: Server;
	const hits: string[] = [];
	const shot = (page: import("@playwright/test").Page, name: string) => (mode === "direct" ? page.screenshot({ path: join(SCREENS, name) }) : Promise.resolve());

	test.beforeAll(async () => {
		const HOST = browserSiteHost();
		SITE = `http://${HOST}:${PORT}`;
		server = createServer((req, res) => {
			hits.push(req.url ?? "");
			if (req.url === "/status") {
				res.writeHead(200, { "content-type": "text/html" }).end(
					`<!doctype html><meta charset="utf-8"><title>Router status</title><body style="font-family:sans-serif"><h1>Router status</h1><p>WAN: up · 41 days</p><p>Clients: 23</p><a href="/clients">Client list</a></body>`,
				);
			} else if (req.url === "/clients") {
				res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Clients</title><body><h1>Clients</h1><ul><li>laptop</li><li>printer</li></ul></body>`);
			} else res.writeHead(404).end();
		});
		await new Promise<void>((r) => server.listen(PORT, HOST, () => r()));
	});
	test.afterAll(async () => {
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
	});

	test.use({ daemonOptions: { browser: true, ...(mode === "gatekeeper" ? { container: true } : {}) } });

	test(`browse (${mode}): compact rendering, screenshot thumbnail, live view, and a per-site approval to click`, async ({ app, daemon }) => {
		if (mode === "gatekeeper") {
			// The production shape: the server has no Docker socket and no Docker CLI; only the gatekeeper mounts the socket.
			const jeffi = JSON.parse(docker(["inspect", daemon.containerId("jeffi")]))[0];
			expect(jeffi.Mounts.map((m: { Destination: string }) => m.Destination)).not.toContain("/var/run/docker.sock");
			expect(docker(["exec", jeffi.Id, "sh", "-c", "command -v docker || echo none"])).toBe("none");
			const gk = JSON.parse(docker(["inspect", daemon.containerId("gatekeeper")]))[0];
			expect(gk.Mounts.map((m: { Destination: string }) => m.Destination)).toContain("/var/run/docker.sock");
			expect([gk.HostConfig.NetworkMode, gk.HostConfig.ReadonlyRootfs, gk.HostConfig.CapDrop]).toEqual(["none", true, ["ALL"]]);
			expect(daemon.log).toMatch(/browser: on \(gatekeeper \/run\/gatekeeper\/gatekeeper\.sock/);
		}
		await send(app, `browse ${SITE}/status`);
		await expect(assistant(app, /Browsed it\. Screenshot taken\./)).toBeVisible({ timeout: 60_000 });
		if (mode === "gatekeeper") {
			// The browser container is the gatekeeper's, with its Chromium sandbox on.
			const ids = docker(["ps", "-q", "--filter", `label=jeffi.gatekeeper=${daemon.gatekeeperInstance}`]).split("\n").filter(Boolean);
			expect(ids).toHaveLength(1);
			const browser = JSON.parse(docker(["inspect", ids[0]!]))[0];
			// Its only network is the dedicated open bridge (a normal network, no IPv6, no container-to-container traffic).
			expect(browser.HostConfig.NetworkMode).toBe("jeffi-browser-net");
			expect(Object.keys(browser.NetworkSettings.Networks)).toEqual(["jeffi-browser-net"]);
			const network = JSON.parse(docker(["network", "inspect", "jeffi-browser-net"]))[0];
			expect([network.Driver, network.Internal, network.EnableIPv6, network.Options["com.docker.network.bridge.enable_icc"]]).toEqual(["bridge", false, false, "false"]);
			expect(browser.Config.Env).toContain("CHROMIUM_SANDBOX=1");
		}
		const rows = app.locator(".tool").filter({ has: app.locator(".browser-action") });
		await expect(rows).toHaveCount(3);
		await expect(rows.first().locator("[data-testid=browser-origin]")).toHaveText(SITE);
		const snap = app.getByTestId("browser-snapshot");
		await expect(snap).toContainText(/Snapshot · \d+ interactive element/);
		await snap.click();
		await expect(app.locator(".tool-body").filter({ hasText: "Router status" }).first()).toBeVisible();
		const thumb = app.getByTestId("browser-screenshot").locator("img");
		await expect(thumb).toBeVisible();
		await expect.poll(() => thumb.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(100);

		// The live view: the conversation's browser, watched on demand.
		const live = app.getByTestId("browser-live");
		await expect(live).toContainText(`${SITE}/status`);
		// The browser has a screen (Xvfb + headful Chromium): the live view is VNC through the server, view only at first.
		await app.getByTestId("browser-watch").click();
		await expect(app.getByTestId("live-status")).toHaveAttribute("data-state", "connected", { timeout: 30_000 });
		await expect(app.getByTestId("live-status")).toHaveText("view only");
		await expect(app.getByTestId("browser-live-vnc").locator("canvas")).toBeVisible();
		await expect(app.getByTestId("browser-live-vnc")).toHaveAttribute("data-fb", "1280x800"); // the screen is the configured viewport (default 1280×800)
		await shot(app, "browser-live-desktop.png");

		// Interacting asks, naming the site and the element.
		await send(app, `browseclick ${SITE}/status`);
		const prompt = app.locator(".approval-active");
		await expect(prompt).toBeVisible({ timeout: 60_000 });
		await expect(prompt.getByTestId("browser-approval")).toContainText(SITE);
		await expect(prompt.getByTestId("browser-approval")).toContainText(/link "Client list"/);
		await shot(app, "browser-approval-desktop.png");
		expect(hits).not.toContain("/clients");
		await prompt.getByRole("option", { name: /^❯?\s*1\. Yes$/ }).click();
		await expect(assistant(app, "Clicked through. Done.")).toBeVisible({ timeout: 60_000 });
		expect(hits).toContain("/clients");
		await expect(live).toContainText(`${SITE}/clients`);

		await thumb.click();
		await expect(app.locator(".browser-lightbox img")).toBeVisible();
		await shot(app, "browser-screenshot-full-desktop.png");
		await app.locator(".browser-lightbox").click();

		// Stop from the panel: the container goes, and so does the panel.
		await live.getByRole("button", { name: "stop" }).click();
		await expect(live).toHaveCount(0, { timeout: 20_000 });
		if (mode === "gatekeeper") {
			await expect.poll(() => docker(["ps", "-aq", "--filter", `label=jeffi.gatekeeper=${daemon.gatekeeperInstance}`]), { timeout: 20_000 }).toBe("");
		}
	});
}
