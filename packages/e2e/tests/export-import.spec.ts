/**
 * Settings → Account → Export / Import at phone size (390×844), against two real servers: settings made in the UI of
 * the first are downloaded as one file (no secret in it, the secrets to enter again listed by name), checked and imported
 * into a fresh second server, which then shows them. A file with one bad section changes nothing there.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { Daemon, REPO, SESSION_COOKIE } from "../lib/daemon.ts";
import { expect, test } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, daemonOptions: { hosts: [] } });

const BRAVE_KEY = "brave-e2e-key-SECRET-77889900";
const SCREENS = join(REPO, "packages", "e2e", "screens");

async function open(app: Page, id: string, _screenId: string) {
	return openSettings(app, id.replace("sidebar-", "").replace("browser-settings", "browser") as Parameters<typeof openSettings>[1]);
}

async function noOverflow(app: Page, what: string) {
	const overflow = await app.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
	expect(overflow, `${what}: page overflows horizontally`).toBeLessThanOrEqual(0);
}

test("export from one Jeffi, import into a fresh one; a bad file changes nothing", async ({ app, browser }) => {
	// ---- Settings in the first server's UI: a name, and Brave search with a key.
	let screen = await open(app, "sidebar-general", "general-screen");
	await screen.getByTestId("general-name").fill("backup lab");
	await screen.getByTestId("general-maxTurns").fill("25");
	await screen.getByTestId("owner-save").click();
	await expect(screen.getByTestId("owner-saved")).toBeVisible();
	await app.getByRole("button", { name: "Close settings" }).click();
	screen = await open(app, "sidebar-search", "search-screen");
	await screen.getByTestId("search-provider-brave").check();
	await screen.getByTestId("search-key").fill(BRAVE_KEY);
	await screen.getByTestId("owner-save").click();
	await expect(screen.getByTestId("owner-saved")).toBeVisible();
	await app.getByRole("button", { name: "Close settings" }).click();

	// ---- Export: one JSON file, the settings in it, no secret.
	const account = await openSettings(app, "account");
	await expect(account.getByTestId("export-download")).toBeVisible();
	await noOverflow(app, "account with export/import");
	const [download] = await Promise.all([app.waitForEvent("download"), account.getByTestId("export-download").click()]);
	expect(download.suggestedFilename()).toMatch(/^jeffi-settings-\d{4}-\d{2}-\d{2}\.json$/);
	const work = mkdtempSync(join(tmpdir(), "jeffi-export-"));
	const file = join(work, "settings.json");
	try {
		await download.saveAs(file);
		const text = readFileSync(file, "utf8");
		expect(text).not.toContain(BRAVE_KEY);
		expect(text).not.toContain("e2e-admin-password");
		const doc = JSON.parse(text) as { format: string; sections: Record<string, any>; reenter: { name: string }[] };
		expect(doc.format).toBe("jeffi-settings");
		expect(doc.sections.general).toMatchObject({ name: "backup lab", maxTurns: 25 });
		expect(doc.sections.search).toEqual({ provider: "brave" });
		expect(doc.reenter.map((r) => r.name)).toContain("search/brave");

		// ---- A second, fresh the server: import through its Account screen.
		const other = new Daemon({ hosts: [] });
		await other.start();
		const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
		try {
			await context.addCookies([{ name: SESSION_COOKIE, value: other.session!, url: other.url, httpOnly: true, sameSite: "Strict" }]);
			const page = await context.newPage();
			await page.addInitScript(() => localStorage.setItem("jeffi.tour", "done"));
			await page.goto(other.url);
			await expect(page.locator(".composer-input")).toBeVisible();
			const screen2 = await openSettings(page, "account");

			// A bad file: not JSON, then a section the policy refuses. Nothing changes.
			const notJson = join(work, "not-json.json");
			writeFileSync(notJson, "this is not json");
			await screen2.getByTestId("import-file").setInputFiles(notJson);
			await expect(screen2.getByTestId("import-error")).toContainText("not valid JSON");
			const weaker = join(work, "weaker.json");
			const bad = { ...doc, sections: { general: { ...doc.sections.general, name: "must not apply" }, policy: { ...doc.sections.policy, overrides: [{ match: { host: "prod-1" }, interactive: { forbidden: { prod: "allow" } } }] } } };
			writeFileSync(weaker, JSON.stringify(bad));
			await screen2.getByTestId("import-file").setInputFiles(weaker);
			await expect(screen2.getByTestId("import-error")).toContainText("Nothing was imported");
			await expect(screen2.getByTestId("import-apply")).toHaveCount(0);

			// The real file: checked first (what would change), then imported.
			await screen2.getByTestId("import-file").setInputFiles(file);
			const report = screen2.getByTestId("import-report");
			await expect(report).toContainText("General: ");
			await expect(report).toContainText("would change");
			await noOverflow(page, "import report");
			await screen2.getByTestId("import-report").scrollIntoViewIfNeeded();
			await page.screenshot({ path: join(SCREENS, "export-import-phone.png") });
			await screen2.getByTestId("import-apply").click();
			await expect(screen2.getByTestId("import-done")).toContainText("Imported");
			// The Brave key is not in the file: the screen says to enter it again.
			await expect(screen2.getByTestId("import-missing")).toContainText("search/brave");
			await noOverflow(page, "import done");

			// Applied live: the name is on the health endpoint, and the screens show the settings.
			expect(((await (await fetch(`${other.url}/api/health`)).json()) as { name: string }).name).toBe("backup lab");
			await page.getByRole("button", { name: "Close settings" }).click();
			await openSettings(page, "general");
			await expect(page.getByTestId("general-name")).toHaveValue("backup lab");
			await expect(page.getByTestId("general-maxTurns")).toHaveValue("25");
			await page.getByRole("button", { name: "Close settings" }).click();
			await openSettings(page, "search");
			await expect(page.getByTestId("search-provider-brave")).toBeChecked();
			// No key came with it.
			await expect(page.getByTestId("search-screen")).not.toContainText(BRAVE_KEY.slice(-4));
		} finally {
			await context.close();
			await other.dispose();
		}
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
});
