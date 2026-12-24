/**
 * The Settings dialog, at any size. On a desktop the Settings button in the sidebar opens it on a section; on a phone it
 * opens the section menu (full screen) and tapping an entry opens that section, a back arrow returns to the menu.
 */
import type { Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";

export type SettingsSection =
	| "general" | "models" | "prompt" | "memory" | "agents" | "runbooks" | "packages" | "terminal"
	| "hosts" | "mcp" | "vault"
	| "policy"
	| "search" | "browser" | "notify" | "observability"
	| "account" | "appearance";

/** Open Settings on `section` (opening the dialog first when it is closed); returns that section's pane (`<section>-screen`). */
export async function openSettings(app: Page, section: SettingsSection): Promise<Locator> {
	const dialog = app.getByTestId("settings-dialog");
	if (!(await dialog.isVisible())) {
		const gear = app.getByTestId("sidebar-settings");
		// A phone keeps the sidebar in a drawer until "Show sidebar" opens it (it may already be open).
		if ((await app.locator("aside.sidebar.open").count()) === 0 && (await app.getByRole("button", { name: "Show sidebar" }).isVisible())) {
			await app.getByRole("button", { name: "Show sidebar" }).click();
		}
		await gear.click();
		await expect(dialog).toBeVisible();
	}
	const item = app.getByTestId(`settings-nav-${section}`);
	if (!(await item.isVisible())) await app.getByTestId("settings-back").click(); // phone: back to the menu
	await item.click();
	const pane = app.getByTestId(`${section}-screen`);
	await expect(pane).toBeVisible();
	return pane;
}

/** Close the dialog with its ✕ button. */
export async function closeSettings(app: Page): Promise<void> {
	await app.getByRole("button", { name: "Close settings" }).click();
	await expect(app.getByTestId("settings-dialog")).toHaveCount(0);
}
