/**
 * Settings → Observability, at desktop (1440×900) and phone (390×844) size, against a real server: the screen opens, a
 * source is saved against a fake HTTP server started here and its Test button answers, and the secret is write-only.
 * Screenshots (light and dark) go to $E2E_SHOTS when it is set.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { allFilesText } from "../lib/files.ts";
import { expect, test } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

const SIZES = [
	{ name: "desktop", viewport: { width: 1440, height: 900 }, phone: false },
	{ name: "phone", viewport: { width: 390, height: 844 }, phone: true },
];
const SHOTS = process.env.E2E_SHOTS;
const TOKEN = "vm-e2e-bearer-TOKEN-5566778899";

let site: Server;
let siteUrl = "";
const seen: { url: string; authorization?: string }[] = [];
test.beforeAll(async () => {
	site = createServer((req, res) => {
		seen.push({ url: req.url ?? "", ...(req.headers.authorization === undefined ? {} : { authorization: req.headers.authorization }) });
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ status: "success", data: { version: "v1.99.0-e2e" } }));
	});
	await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
	siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});
test.afterAll(async () => {
	await new Promise<void>((r) => site.close(() => r()));
});

async function theme(app: Page, name: "light" | "jeffi" | "nord"): Promise<void> {
	await openSettings(app, "appearance");
	await app.getByTestId(`theme-${name}`).click();
}

async function expectNoOverflow(app: Page, screenId: string): Promise<void> {
	const report = await app.evaluate((sid) => {
		const width = document.documentElement.clientWidth;
		const past = [...document.querySelectorAll<HTMLElement>(`[data-testid="${sid}"] input, [data-testid="${sid}"] button, [data-testid="${sid}"] select`)]
			.filter((el) => el.offsetParent !== null)
			.filter((el) => el.getBoundingClientRect().right > width)
			.map((el) => el.id || el.textContent || el.tagName);
		return { page: document.documentElement.scrollWidth - width, past };
	}, screenId);
	expect(report).toEqual({ page: 0, past: [] });
}

for (const size of SIZES) {
	test.describe(size.name, () => {
		test.use({ viewport: size.viewport, ...(size.phone ? { hasTouch: true, isMobile: true } : {}) });

		test(`the Observability screen opens; a source saves and tests (${size.name})`, async ({ app, daemon }) => {
			let screen = await openSettings(app, "observability");
			await expect(screen.getByTestId("observability-intro")).toContainText("metrics_query");
			await expect(screen.getByTestId("obs-victoriametrics-status")).toContainText("Not set up");
			await expect(screen.getByTestId("obs-beszel-url")).toBeVisible();
			const vm = screen.getByTestId("obs-victoriametrics-url");
			await vm.fill(siteUrl);
			await screen.getByTestId("obs-victoriametrics-auth").selectOption("bearer");
			await expect(screen.getByTestId("obs-victoriametrics-problem")).toContainText("bearer token");
			await expect(screen.getByTestId("obs-victoriametrics-test")).toBeDisabled();
			await screen.getByTestId("obs-victoriametrics-secret").fill(TOKEN);
			await screen.getByTestId("obs-beszel-url").fill("http://beszel.e2e.example:8090");
			await screen.getByTestId("obs-beszel-auth").selectOption("password");
			await expect(screen.getByTestId("obs-beszel-hint")).toContainText("read-only user");
			await expectNoOverflow(app, "observability-screen");

			// Test uses what is typed, before anything is saved.
			await screen.getByTestId("obs-victoriametrics-test").click();
			await expect(screen.getByTestId("obs-victoriametrics-test-result")).toContainText("VictoriaMetrics answered");
			await expect(screen.getByTestId("obs-victoriametrics-test-result")).toContainText("v1.99.0-e2e");
			expect(seen.at(-1)).toMatchObject({ url: "/api/v1/status/buildinfo", authorization: `Bearer ${TOKEN}` });

			// Beszel needs an email and a password: the Save bar says so for the whole form.
			await expect(screen.getByTestId("obs-beszel-problem")).toContainText("account email");
			await expect(screen.getByTestId("owner-save")).toBeDisabled();
			await screen.getByTestId("obs-beszel-url").fill("");
			await expect(screen.getByTestId("obs-beszel-problem")).toHaveCount(0);

			await screen.getByTestId("owner-save").click();
			await expect(screen.getByTestId("owner-saved")).toBeVisible();
			await expect(screen.getByTestId("obs-victoriametrics-status")).toContainText("metrics_query");
			await expect(screen.getByTestId("obs-victoriametrics-secret")).toHaveValue("");
			await expect(screen.getByTestId("obs-victoriametrics-secret")).toHaveAttribute("placeholder", "unchanged");
			await expect(screen.getByText(`…${TOKEN.slice(-4)}`)).toBeVisible();

			// Test again with nothing typed: the saved token is used.
			seen.length = 0;
			await screen.getByTestId("obs-victoriametrics-test").click();
			await expect(screen.getByTestId("obs-victoriametrics-test-result")).toContainText("answered");
			expect(seen.at(-1)?.authorization).toBe(`Bearer ${TOKEN}`);

			// Survives a reload; the token is nowhere on the page or in the files that must not hold it.
			await app.reload();
			await expect(app.locator(".composer-input")).toBeVisible();
			screen = await openSettings(app, "observability");
			await expect(screen.getByTestId("obs-victoriametrics-url")).toHaveValue(siteUrl);
			expect(await app.content()).not.toContain(TOKEN);
			expect(daemon.log).not.toContain(TOKEN);
			expect(allFilesText(daemon.dataDir, [], (name) => name.startsWith("jeffi.sqlite"))).not.toContain(TOKEN);

			// Screenshots, both themes (desktop and phone).
			if (SHOTS) {
				for (const t of ["light", "jeffi"] as const) {
					await theme(app, t);
					const pane = await openSettings(app, "observability");
					await pane.scrollIntoViewIfNeeded();
					await app.screenshot({ path: join(SHOTS, `observability-${t === "jeffi" ? "dark" : "light"}-${size.name}.png`) });
				}
			}
		});
	});
}
