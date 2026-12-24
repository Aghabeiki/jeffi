/**
 * The one Settings dialog: what the sidebar keeps, the section menu (desktop) and the list → detail flow (phone), the
 * accessibility contract (dialog role, focus trap, Escape, nav with aria-current), deep links from other screens, and
 * the Appearance theme (kept on this device, applied before the page paints).
 */
import { expect, test, send } from "../lib/fixtures.ts";
import { closeSettings, openSettings } from "../lib/settings.ts";

const SECTION_BUTTONS = ["hosts", "prompt", "agents", "runbooks", "mcp", "account", "models", "general", "search", "browser-settings", "notify", "policy"];

test.describe("desktop", () => {
	test.use({ viewport: { width: 1440, height: 900 } });

	test("the sidebar keeps one Settings button, not one per screen", async ({ app }) => {
		const side = app.locator("aside.sidebar");
		await expect(side.getByTestId("sidebar-settings")).toBeVisible();
		await expect(side.getByTestId("sidebar-get-started")).toBeVisible();
		for (const id of SECTION_BUTTONS) await expect(side.getByTestId(`sidebar-${id}`)).toHaveCount(0);
	});

	test("dialog semantics: menu is a nav with aria-current, focus is trapped, Escape closes and returns focus", async ({ app }) => {
		const opener = app.getByTestId("sidebar-settings");
		await opener.click();
		const dialog = app.getByRole("dialog", { name: "Settings" });
		await expect(dialog).toBeVisible();
		await expect(dialog).toHaveAttribute("aria-modal", "true");
		const nav = dialog.getByRole("navigation", { name: "Settings sections" });
		await expect(nav).toBeVisible();
		await expect(nav.locator("[aria-current=page]")).toHaveCount(1);
		await expect(nav.getByTestId("settings-nav-general")).toHaveAttribute("aria-current", "page");
		await nav.getByTestId("settings-nav-models").click();
		await expect(nav.getByTestId("settings-nav-models")).toHaveAttribute("aria-current", "page");
		await expect(nav.getByTestId("settings-nav-general")).not.toHaveAttribute("aria-current", "page");
		await expect(app.getByTestId("models-screen")).toBeVisible();
		// Groups.
		for (const g of ["Home", "Agent", "Safety", "Homelab", "You"]) await expect(nav.getByRole("group", { name: g, exact: true })).toBeVisible();
		// Tab stays inside the dialog.
		for (let i = 0; i < 40; i++) {
			await app.keyboard.press("Tab");
			expect(await app.evaluate(() => !!document.activeElement?.closest("[data-testid=settings-dialog]"))).toBe(true);
		}
		await app.keyboard.press("Escape");
		await expect(dialog).toHaveCount(0);
		await expect(opener).toBeFocused();
	});

	test("opens on the last section used", async ({ app }) => {
		await openSettings(app, "policy");
		await expect(app.getByTestId("settings-nav-policy")).toHaveAttribute("aria-current", "page");
		await closeSettings(app);
		await app.getByTestId("sidebar-settings").click();
		await expect(app.getByTestId("settings-nav-policy")).toHaveAttribute("aria-current", "page");
		await expect(app.getByTestId("policy-screen")).toBeVisible();
	});

	test("a slash command opens the dialog at the right section", async ({ app }) => {
		await send(app, "/model");
		await expect(app.getByTestId("models-screen")).toBeVisible();
		await expect(app.getByTestId("settings-nav-models")).toHaveAttribute("aria-current", "page");
	});
});

test.describe("phone", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("the menu fills the screen; a tap opens a section; the back arrow returns; touch targets are 44px", async ({ app }) => {
		await app.getByRole("button", { name: "Show sidebar" }).click();
		expect((await app.getByTestId("sidebar-settings").boundingBox())!.height).toBeGreaterThanOrEqual(44);
		await app.getByTestId("sidebar-settings").click();
		const dialog = app.getByTestId("settings-dialog");
		await expect(dialog).toBeVisible();
		const box = await dialog.boundingBox();
		expect(box!.width).toBeGreaterThanOrEqual(389);
		expect(box!.height).toBeGreaterThanOrEqual(843);
		await expect(app.getByTestId("settings-back")).toHaveCount(0);
		await expect(app.getByTestId("models-screen")).toHaveCount(0);

		const small = await app.evaluate(() =>
			[...document.querySelectorAll<HTMLElement>("[data-testid=settings-dialog] .settings-menu-item, [data-testid=settings-dialog] .icon-btn")]
				.map((el) => ({ id: el.dataset.testid ?? el.className, h: Math.round(el.getBoundingClientRect().height), w: Math.round(el.getBoundingClientRect().width) }))
				.filter((e) => e.h < 44 || e.w < 44),
		);
		expect(small).toEqual([]);

		await app.getByTestId("settings-nav-models").click();
		await expect(app.getByTestId("models-screen")).toBeVisible();
		await expect(app.getByRole("navigation", { name: "Settings sections" })).toHaveCount(0);
		await expect(app.getByRole("heading", { name: "Models" })).toBeVisible();
		const back = app.getByTestId("settings-back");
		expect((await back.boundingBox())!.height).toBeGreaterThanOrEqual(44);
		await back.click();
		await expect(app.getByTestId("models-screen")).toHaveCount(0);
		await expect(app.getByRole("navigation", { name: "Settings sections" })).toBeVisible();
		await app.keyboard.press("Escape");
		await expect(dialog).toHaveCount(0);
	});

	test("a deep link opens the section directly, and back goes to the menu", async ({ app }) => {
		await send(app, "/model");
		await expect(app.getByTestId("models-screen")).toBeVisible();
		await app.getByTestId("settings-back").click();
		await expect(app.getByTestId("settings-nav-hosts")).toBeVisible();
	});
});

test.describe("appearance", () => {
	test.use({ viewport: { width: 1440, height: 900 } });

	test("pick a theme: applied at once, kept on this device, applied before the first paint after a reload", async ({ app }) => {
		const pane = await openSettings(app, "appearance");
		const bg = () => app.evaluate(() => getComputedStyle(document.body).backgroundColor);
		const darkBg = await bg();
		await pane.getByTestId("theme-light").click();
		await expect(pane.getByTestId("theme-light")).toHaveAttribute("aria-pressed", "true");
		await expect.poll(bg).not.toBe(darkBg);
		expect(await app.evaluate(() => document.documentElement.style.colorScheme)).toBe("light");
		expect(await app.evaluate(() => localStorage.getItem("jeffi.theme"))).toBe("light");
		expect(await app.evaluate(() => document.querySelector('meta[name="theme-color"]')?.getAttribute("content"))).toBe("#faf9f5");

		// The inline script in index.html sets the page colour before any script of the app runs.
		await app.reload();
		await expect(app.locator(".composer-input")).toBeVisible();
		expect(await app.evaluate(() => document.documentElement.dataset.theme)).toBe("light");
		const nord = await openSettings(app, "appearance");
		await nord.getByTestId("theme-nord").click();
		expect(await app.evaluate(() => document.documentElement.style.getPropertyValue("--bg"))).toBe("#2e3440");
		await nord.getByTestId("theme-jeffi").click();
		expect(await app.evaluate(() => document.documentElement.style.getPropertyValue("--bg"))).toBe("#141413");
	});

	test("the page colour comes from the inline script, before the app bundle runs", async ({ page, daemon }) => {
		await page.addInitScript(() => localStorage.setItem("jeffi.theme", "light"));
		await page.route("**/assets/index-*.js", (r) => r.abort());
		await page.goto(daemon.url);
		await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgb(250, 249, 245)");
		expect(await page.evaluate(() => document.documentElement.style.colorScheme)).toBe("light");
	});

	test("auto follows the OS colour scheme", async ({ app, page }) => {
		const pane = await openSettings(app, "appearance");
		await pane.getByTestId("theme-auto").click();
		await page.emulateMedia({ colorScheme: "light" });
		await expect.poll(() => app.evaluate(() => document.documentElement.dataset.theme)).toBe("light");
		await page.emulateMedia({ colorScheme: "dark" });
		await expect.poll(() => app.evaluate(() => document.documentElement.dataset.theme)).toBe("jeffi");
	});
});
