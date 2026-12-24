/**
 * Settings → General, Web search, Browser and Notifications at phone size (390×844), against a real server: each screen
 * saves, applies at once (no restart) and survives a page reload. The Brave key and the notification token are write-only:
 * after saving, neither is in the page, the daemon log or the data directory's files other than the settings database.
 */
import type { Page } from "@playwright/test";
import { allFilesText } from "../lib/files.ts";
import { expect, test } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const BRAVE_KEY = "brave-e2e-key-SECRET-77889900";
const NOTIFY_TOKEN = "notify-e2e-token-SECRET-1122334455";

async function open(app: Page, id: string, _screenId: string) {
	return openSettings(app, id.replace("sidebar-", "").replace("browser-settings", "browser") as Parameters<typeof openSettings>[1]);
}

async function expectNoOverflow(app: Page, screenId: string, where: string): Promise<void> {
	const report = await app.evaluate((sid) => {
		const width = document.documentElement.clientWidth;
		const sheet = document.querySelector<HTMLElement>(`[data-testid="${sid}"]`);
		const past = [...document.querySelectorAll<HTMLElement>(`[data-testid="${sid}"] input, [data-testid="${sid}"] button, [data-testid="${sid}"] textarea, [data-testid="${sid}"] select`)]
			.filter((el) => el.offsetParent !== null)
			.map((el) => ({ id: el.id || el.textContent || el.tagName, right: Math.round(el.getBoundingClientRect().right) }))
			.filter((el) => el.right > width);
		return { page: document.documentElement.scrollWidth - width, sheet: sheet ? sheet.scrollWidth - sheet.clientWidth : 0, past };
	}, screenId);
	expect(report, `${where}: horizontal overflow`).toEqual({ page: 0, sheet: 0, past: [] });
}

async function save(screen: ReturnType<Page["getByTestId"]>) {
	await screen.getByTestId("owner-save").click();
	await expect(screen.getByTestId("owner-saved")).toBeVisible();
}

test("General, Web search, Browser and Notifications save, apply live and survive a reload", async ({ app, daemon }) => {
	// ---- General
	let screen = await open(app, "sidebar-general", "general-screen");
	await expect(screen.getByTestId("general-maxTurns")).toHaveValue("60");
	await expectNoOverflow(app, "general-screen", "general");
	await screen.getByTestId("general-name").fill("lab agent");
	await screen.getByTestId("general-maxTurns").fill("0");
	await expect(screen.getByTestId("owner-problem")).toContainText("Steps per reply");
	await expect(screen.getByTestId("owner-save")).toBeDisabled();
	await screen.getByTestId("general-maxTurns").fill("25");
	await screen.getByTestId("general-approvalTimeoutMinutes").fill("45");
	await save(screen);
	// Live: the name is on the health endpoint at once.
	expect(((await (await fetch(`${daemon.url}/api/health`)).json()) as { name: string }).name).toBe("lab agent");
	await app.getByRole("button", { name: "Close settings" }).click();

	// ---- Web search
	screen = await open(app, "sidebar-search", "search-screen");
	await expect(screen.getByTestId("search-status")).toContainText("Reading web pages works; search is off.");
	await screen.getByTestId("search-provider-searxng").check();
	await screen.getByTestId("search-url").fill("http://searxng.e2e.example:8080");
	await save(screen);
	await expect(screen.getByTestId("search-status")).toContainText("Search is on, through SearXNG.");
	await screen.getByTestId("search-provider-brave").check();
	await expect(screen.getByTestId("search-needs-key")).toContainText("Needs a key; search stays off.");
	await screen.getByTestId("search-key").fill(BRAVE_KEY);
	await expectNoOverflow(app, "search-screen", "search");
	await save(screen);
	await expect(screen.getByTestId("search-status")).toContainText("Search is on, through Brave Search.");
	// Write-only: the field is cleared and the page shows only the last four characters.
	await expect(screen.getByTestId("search-key")).toHaveValue("");
	await expect(screen).toContainText(BRAVE_KEY.slice(-4));
	await app.getByRole("button", { name: "Close settings" }).click();

	// ---- Browser
	screen = await open(app, "sidebar-browser-settings", "browser-screen");
	await expect(screen.getByTestId("browser-caps")).toContainText("At most 2 browsers at once and 120 minutes each");
	await screen.getByTestId("browser-enabled").check();
	await screen.getByTestId("browser-maxSessions").fill("3");
	await expect(screen.getByTestId("owner-problem")).toContainText("Browsers at once");
	await screen.getByTestId("browser-maxSessions").fill("1");
	await screen.getByTestId("browser-idleMinutes").fill("5");
	await expectNoOverflow(app, "browser-screen", "browser");
	await save(screen);
	await app.getByRole("button", { name: "Close settings" }).click();

	// ---- Notifications
	screen = await open(app, "sidebar-notify", "notify-screen");
	await screen.getByTestId("notify-url").fill("http://127.0.0.1:9/notify");
	await screen.getByTestId("notify-format").selectOption("ntfy");
	await screen.getByTestId("notify-token").fill(NOTIFY_TOKEN);
	await screen.getByTestId("notify-heartbeat").fill("http://127.0.0.1:9/ping");
	await screen.getByTestId("notify-interval").fill("120");
	await expectNoOverflow(app, "notify-screen", "notifications");
	await save(screen);
	await expect(screen.getByTestId("notify-token")).toHaveValue("");
	await app.getByRole("button", { name: "Close settings" }).click();

	// ---- A reload brings every value back from the server.
	await app.reload();
	await expect(app.locator(".composer-input")).toBeVisible();
	screen = await open(app, "sidebar-general", "general-screen");
	await expect(screen.getByTestId("general-name")).toHaveValue("lab agent");
	await expect(screen.getByTestId("general-maxTurns")).toHaveValue("25");
	await expect(screen.getByTestId("general-approvalTimeoutMinutes")).toHaveValue("45");
	await app.getByRole("button", { name: "Close settings" }).click();
	screen = await open(app, "sidebar-search", "search-screen");
	await expect(screen.getByTestId("search-provider-brave")).toBeChecked();
	await expect(screen).toContainText(BRAVE_KEY.slice(-4));
	await app.getByRole("button", { name: "Close settings" }).click();
	screen = await open(app, "sidebar-browser-settings", "browser-screen");
	await expect(screen.getByTestId("browser-enabled")).toBeChecked();
	await expect(screen.getByTestId("browser-maxSessions")).toHaveValue("1");
	await expect(screen.getByTestId("browser-idleMinutes")).toHaveValue("5");
	await app.getByRole("button", { name: "Close settings" }).click();
	screen = await open(app, "sidebar-notify", "notify-screen");
	await expect(screen.getByTestId("notify-url")).toHaveValue("http://127.0.0.1:9/notify");
	await expect(screen.getByTestId("notify-format")).toHaveValue("ntfy");
	await expect(screen.getByTestId("notify-heartbeat")).toHaveValue("http://127.0.0.1:9/ping");
	await expect(screen.getByTestId("notify-interval")).toHaveValue("120");
	await expect(screen).toContainText(NOTIFY_TOKEN.slice(-4));

	// ---- The secrets reach nothing but the settings database.
	const page = await app.content();
	for (const secret of [BRAVE_KEY, NOTIFY_TOKEN]) {
		expect(page).not.toContain(secret);
		expect(daemon.log).not.toContain(secret);
		expect(allFilesText(daemon.dataDir, [], (name) => name.startsWith("jeffi.sqlite"))).not.toContain(secret);
	}
});
