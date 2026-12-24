import { test as base, expect, type Page } from "@playwright/test";
import { Daemon, type DaemonOptions, SESSION_COOKIE } from "./daemon.ts";

export { expect };

type Fixtures = {
	daemonOptions: DaemonOptions;
	/** Let the first-run guided tour start (off by default: every other spec marks it as already seen). */
	firstVisit: boolean;
	daemon: Daemon;
	/** Open the UI signed in as the admin (the session cookie in the browser context), connected, on the root conversation. */
	app: Page;
};

export const test = base.extend<Fixtures>({
	daemonOptions: [{}, { option: true }],
	firstVisit: [false, { option: true }],
	daemon: async ({ daemonOptions }, use, testInfo) => {
		const daemon = new Daemon(daemonOptions);
		await daemon.start();
		await use(daemon);
		if (testInfo.status !== testInfo.expectedStatus) await testInfo.attach("server.log", { body: daemon.log, contentType: "text/plain" });
		await daemon.dispose();
	},
	app: async ({ page, daemon, firstVisit }, use) => {
		await page.context().addCookies([{ name: SESSION_COOKIE, value: daemon.session!, url: daemon.url, httpOnly: true, sameSite: "Strict" }]);
		await page.addInitScript(
			({ firstVisit }) => {
				if (!firstVisit && !localStorage.getItem("jeffi.tour")) localStorage.setItem("jeffi.tour", "done");
			},
			{ firstVisit },
		);
		await page.goto(daemon.url);
		await expect(page.locator(".composer-input")).toBeVisible();
		await expect(page.locator(".conn-banner")).toHaveCount(0);
		// "Connected" means the root conversation is loaded: before the first hello there is no banner at all (the phase is "connecting"),
		// so a test that kills or freezes the daemon right away would race the very first connection.
		await expect(page.locator(".transcript-loading")).toHaveCount(0);
		await use(page);
	},
});

/** Type a message (or slash command) and send it (tapping Send on touch devices where Enter inserts a newline). */
export async function send(page: Page, text: string): Promise<void> {
	const input = page.locator(".composer-input");
	await input.fill(text);
	if (await page.evaluate(() => window.matchMedia?.("(pointer: coarse)")?.matches === true)) {
		await page.getByTestId("composer-send").click();
	} else {
		await input.press("Enter");
	}
}

/** The tool call row whose summary contains `text`. */
export function tool(page: Page, text: string | RegExp) {
	return page.locator(".tool").filter({ has: page.locator(".tool-summary", { hasText: text }) });
}

/**
 * The active approval prompt, once it has taken keyboard focus. The prompt answers digit keys only when focus is inside
 * it (never from the composer, by design), and it takes focus a frame or more after it becomes visible: a digit pressed
 * in between is typed into the composer instead. Wait for this before pressing 1/2/3.
 */
export async function focusedApproval(page: Page, timeout = 30_000) {
	const prompt = page.locator(".approval-active");
	await expect(prompt).toBeVisible({ timeout });
	await expect(prompt).toBeFocused();
	return prompt;
}

export function assistant(page: Page, text: string | RegExp) {
	return page.locator(".row-assistant .said").filter({ hasText: text });
}
