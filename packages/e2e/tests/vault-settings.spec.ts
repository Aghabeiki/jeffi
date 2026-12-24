import { join } from "node:path";
/**
 * Settings → Vault at phone size (390×844), end to end with the fake `bw` (never the real Bitwarden): the vault is off at first;
 * the owner turns the vault on, picks a self-hosted server, logs bw in with a personal API key, unlocks,
 * the agent lists the vault in the next message, and the owner locks it again. The API key and the master password
 * reach nothing: not the page after sending, the daemon log, the audit log or the data dir.
 */
import type { Locator, Page } from "@playwright/test";
import { allFilesText } from "../lib/files.ts";
import { E2E_VAULT_PASSWORD } from "../lib/daemon.ts";
import { assistant, expect, send, test } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

const CLIENT_ID = "user.5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d";
const CLIENT_SECRET = "test-only-client-secret-e2e-0000";
const EMAIL = "owner@e2e.example";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, daemonOptions: { uiVault: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, email: EMAIL } } });

async function openVault(app: Page) {
	return openSettings(app, "vault");
}

/** No horizontal overflow: neither the page, nor the settings sheet, nor any control past the viewport's right edge. */
async function expectNoOverflow(app: Page, where: string): Promise<void> {
	const report = await app.evaluate(() => {
		const width = document.documentElement.clientWidth;
		const sheet = document.querySelector<HTMLElement>('[data-testid="vault-screen"]');
		const past = [...document.querySelectorAll<HTMLElement>('[data-testid="vault-screen"] input, [data-testid="vault-screen"] button')]
			.filter((el) => el.offsetParent !== null)
			.map((el) => ({ id: el.getAttribute("aria-label") ?? el.id ?? el.textContent ?? el.tagName, right: Math.round(el.getBoundingClientRect().right) }))
			.filter((el) => el.right > width);
		return { page: document.documentElement.scrollWidth - width, sheet: sheet ? sheet.scrollWidth - sheet.clientWidth : 0, past };
	});
	expect(report, `${where}: horizontal overflow`).toEqual({ page: 0, sheet: 0, past: [] });
}

const SHOTS = process.env.FIX_SHOTS;

/**
 * Unlocked: the Policy lists the real Bitwarden folder names to pick from, and warns in red about a configured folder that
 * does not exist. Picks `jeffi`, types a folder that is not there, checks the warning (and screenshots it), removes it
 * and saves the policy.
 */
async function chooseFolders(app: Page, screen: Locator, size: string): Promise<void> {
	await expect(screen.getByTestId("vault-folder-picker")).toContainText("Folders in your vault");
	await screen.getByTestId("vault-folder-pick").filter({ hasText: "jeffi" }).click();
	await expect(screen.getByLabel("Folder 1")).toHaveValue("jeffi");
	await expect(screen.getByTestId("vault-no-folders")).toHaveCount(0);
	// Picked folders leave the picker.
	await expect(screen.getByTestId("vault-folder-pick")).toHaveCount(0);
	await screen.getByRole("button", { name: "+ Add folder" }).click();
	await screen.getByRole("textbox", { name: "Folder 2" }).fill("gone-folder");
	await expect(screen.getByTestId("vault-folder-missing")).toHaveCount(1);
	await expect(screen.getByTestId("vault-folder-missing")).toContainText('The folder "gone-folder" does not exist in your Bitwarden vault');
	await expect(screen.getByTestId("vault-folder-missing")).toHaveCSS("color", /rgb/);
	if (SHOTS) {
		await screen.getByTestId("vault-folder-missing").scrollIntoViewIfNeeded();
		await app.screenshot({ path: join(SHOTS, `fix-vault-folder-warning-${size}.png`) });
	}
	await screen.getByRole("button", { name: "Remove folder gone-folder" }).click();
	await expect(screen.getByTestId("vault-folder-missing")).toHaveCount(0);
	await screen.getByRole("button", { name: "Save policy" }).click();
	await expect(screen.getByRole("button", { name: "Save policy" })).toBeDisabled();
}

test("enable → self-hosted server → API-key login → unlock → the agent lists the vault → lock", async ({ app, daemon }) => {
	// Off at first: /vault opens Settings → Vault instead of an unlock dialog.
	await expect(app.locator(".f-vault")).toHaveCount(0);
	let screen = await openVault(app);
	await expect(screen.getByTestId("vault-enabled")).toHaveText("Off");
	await expect(screen.getByTestId("vault-bw-row")).toContainText("Installed (2026.11.1)");
	await expect(screen.getByTestId("vault-account")).toHaveText("Not logged in");
	// Email + master password is the default; this test uses the API key.
	await screen.getByLabel("API key", { exact: true }).check();
	await expect(screen).toContainText("Account settings → Security → Keys → View API key");
	await expectNoOverflow(app, "off");

	// Turn it on: applies at once.
	await screen.getByRole("button", { name: "Turn on" }).click();
	await expect(screen.getByTestId("vault-enabled")).toHaveText("On");
	await expect(screen.getByTestId("vault-state")).toHaveText("Locked");
	// A fresh install has no default folder: the agent sees nothing until the owner chooses.
	await expect(screen.getByTestId("vault-no-folders")).toContainText("Choose the folders");
	await expect(screen.getByLabel("Folder 1")).toHaveCount(0);

	// Self-hosted server, saved while logged out.
	await screen.getByLabel("Self-hosted (Vaultwarden)").check();
	await screen.getByLabel("Server URL").fill("https://vw.e2e.example");
	await screen.getByRole("button", { name: "Save server" }).click();
	await expect(screen).toContainText("bw is set to https://vw.e2e.example");
	await expectNoOverflow(app, "server");

	// A wrong key: a fixed error, the fields are cleared.
	await screen.getByLabel("client_id").fill(CLIENT_ID);
	await screen.getByLabel("client_secret").fill("not-the-right-secret-000");
	await screen.getByRole("button", { name: "Log in" }).click();
	await expect(screen.getByRole("alert")).toContainText("did not accept the API key");
	await expect(screen.getByLabel("client_secret")).toHaveValue("");

	await screen.getByLabel("client_id").fill(CLIENT_ID);
	await screen.getByLabel("client_secret").fill(CLIENT_SECRET);
	await screen.getByRole("button", { name: "Log in" }).click();
	await expect(screen.getByTestId("vault-account")).toHaveText(`Logged in as ${EMAIL}`, { timeout: 30_000 });
	await expect(screen.getByRole("button", { name: "Log out" })).toBeVisible();
	// Logged in: the server choice is locked.
	await expect(screen.getByLabel("Self-hosted (Vaultwarden)")).toBeDisabled();
	await expectNoOverflow(app, "logged in");

	// Unlock with the master password.
	const field = screen.getByLabel("Bitwarden master password");
	await field.fill(E2E_VAULT_PASSWORD);
	await field.press("Enter");
	await expect(screen.getByTestId("vault-state")).toHaveText("Unlocked", { timeout: 30_000 });
	await expect(screen.getByRole("button", { name: "Lock now" })).toBeVisible();
	await expectNoOverflow(app, "unlocked");
	await chooseFolders(app, screen, "phone");
	await app.getByRole("button", { name: "Close settings" }).click();

	// The next message can use the vault: vault_list runs (no restart) and shows names only.
	await expect(app.locator(".f-vault")).toContainText("unlocked");
	await send(app, "vaultlist");
	await expect(assistant(app, "The vault has:")).toBeVisible({ timeout: 30_000 });
	await expect(assistant(app, "api-token")).toBeVisible();
	await expect(app.locator("body")).not.toContainText("tok_E2E_secret_value_42");

	// Lock now from the screen.
	screen = await openVault(app);
	await screen.getByRole("button", { name: "Lock now" }).click();
	await expect(screen.getByTestId("vault-state")).toHaveText("Locked");
	await app.getByRole("button", { name: "Close settings" }).click();
	await expect(app.locator(".f-vault")).toContainText(/locked/);

	// The API key and the master password went nowhere.
	for (const secret of [CLIENT_SECRET, E2E_VAULT_PASSWORD, "not-the-right-secret-000"]) {
		expect(daemon.log).not.toContain(secret);
		expect(daemon.auditText()).not.toContain(secret);
		expect(allFilesText(daemon.dataDir, [join(daemon.dataDir, "bw")])).not.toContain(secret);
		expect(await app.content()).not.toContain(secret);
	}
	expect(await app.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))).not.toContain(CLIENT_SECRET);
});

test.describe("desktop", () => {
	test.use({ viewport: { width: 1440, height: 900 }, hasTouch: false, isMobile: false });

	test("the Policy warns about a folder that does not exist and lists the real folders (desktop)", async ({ app }) => {
		const screen = await openVault(app);
		await screen.getByRole("button", { name: "Turn on" }).click();
		await expect(screen.getByTestId("vault-enabled")).toHaveText("On");
		// Locked: no check is possible, and the picker is not there.
		await expect(screen.getByTestId("vault-folder-picker")).toHaveCount(0);
		await screen.getByLabel("API key", { exact: true }).check();
		await screen.getByLabel("client_id").fill(CLIENT_ID);
		await screen.getByLabel("client_secret").fill(CLIENT_SECRET);
		await screen.getByRole("button", { name: "Log in" }).click();
		await expect(screen.getByTestId("vault-account")).toHaveText(`Logged in as ${EMAIL}`, { timeout: 30_000 });
		await screen.getByRole("button", { name: "+ Add folder" }).click();
		await screen.getByRole("textbox", { name: "Folder 1" }).fill("gone-folder");
		await expect(screen.getByTestId("vault-folders-locked")).toContainText("Unlock the vault");
		await expect(screen.getByTestId("vault-folder-missing")).toHaveCount(0);
		await screen.getByRole("textbox", { name: "Folder 1" }).fill("");
		const field = screen.getByLabel("Bitwarden master password");
		await field.fill(E2E_VAULT_PASSWORD);
		await field.press("Enter");
		await expect(screen.getByTestId("vault-state")).toHaveText("Unlocked", { timeout: 30_000 });
		await chooseFolders(app, screen, "desktop");
		await screen.getByRole("button", { name: "Lock now" }).click();
		// Locked again: the picker goes away.
		await expect(screen.getByTestId("vault-folder-picker")).toHaveCount(0);
	});
});
