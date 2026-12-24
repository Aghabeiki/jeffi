/**
 * Settings → Vault at phone size (390×844): log bw in with email + master password + two-step code, end to end with
 * the fake `bw` (never the real Bitwarden). A wrong code gets a clear message and a fresh try; the right one logs in;
 * then unlock and lock. The master password and the codes reach nothing: not the page after sending, the daemon log,
 * the audit log, the data dir or web storage, and the password file bw read is gone.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { E2E_VAULT_PASSWORD } from "../lib/daemon.ts";
import { allFilesText } from "../lib/files.ts";
import { expect, test } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

const EMAIL = "owner@e2e.example";
const TOTP = "246810";
const WRONG = "999111";
const SESSION = "FAKE-LOGIN-SESSION-KEY-must-not-be-kept-7f3a";

test.use({
	viewport: { width: 390, height: 844 },
	hasTouch: true,
	isMobile: true,
	daemonOptions: { uiVault: { clientId: "user.unused", clientSecret: "unused-secret-000000", email: EMAIL, account: { twoFactor: [0, 1], codes: { "0": TOTP, "1": "135791" } } } },
});

async function openVault(app: Page) {
	return openSettings(app, "vault");
}

async function expectNoOverflow(app: Page, where: string): Promise<void> {
	const report = await app.evaluate(() => {
		const width = document.documentElement.clientWidth;
		const sheet = document.querySelector<HTMLElement>('[data-testid="vault-screen"]');
		const past = [...document.querySelectorAll<HTMLElement>('[data-testid="vault-screen"] input, [data-testid="vault-screen"] button, [data-testid="vault-screen"] select')]
			.filter((el) => el.offsetParent !== null)
			.map((el) => ({ id: el.getAttribute("aria-label") ?? el.id ?? el.textContent ?? el.tagName, right: Math.round(el.getBoundingClientRect().right) }))
			.filter((el) => el.right > width);
		return { page: document.documentElement.scrollWidth - width, sheet: sheet ? sheet.scrollWidth - sheet.clientWidth : 0, past };
	});
	expect(report, `${where}: horizontal overflow`).toEqual({ page: 0, sheet: 0, past: [] });
}

async function logIn(screen: ReturnType<Page["getByRole"]>) {
	await screen.getByLabel("Email", { exact: true }).fill(EMAIL);
	await screen.getByLabel("Master password", { exact: true }).fill(E2E_VAULT_PASSWORD);
	await screen.getByLabel("Two-step method").selectOption({ label: "Authenticator app" });
	await screen.getByRole("button", { name: "Log in" }).click();
	await expect(screen.getByRole("heading", { name: "Two-step login" })).toBeVisible({ timeout: 30_000 });
	await expect(screen).toContainText("Enter the 6-digit code from your authenticator app");
	await expect(screen).toContainText(`Logging in as ${EMAIL}`);
}

test("email + master password → two-step code (wrong, then right) → logged in → unlock → lock", async ({ app, daemon }) => {
	const screen = await openVault(app);
	await screen.getByRole("button", { name: "Turn on" }).click();
	await expect(screen.getByTestId("vault-enabled")).toHaveText("On");
	await expect(screen.getByTestId("vault-account")).toHaveText("Not logged in");
	// Email + master password is the default way, next to the API key.
	await expect(screen.getByLabel("Email + master password")).toBeChecked();
	await expect(screen.getByLabel("API key", { exact: true })).not.toBeChecked();
	await expectNoOverflow(app, "login form");

	// A wrong code: a clear message, back to the form with the email kept and the password cleared.
	await logIn(screen);
	await expectNoOverflow(app, "code step");
	await screen.getByLabel("Two-step code").fill(WRONG);
	await screen.getByRole("button", { name: "Verify" }).click();
	await expect(screen.getByRole("alert")).toContainText("Bitwarden did not accept that code; log in again to get a new one");
	await expect(screen.getByLabel("Email", { exact: true })).toHaveValue(EMAIL);
	await expect(screen.getByLabel("Master password", { exact: true })).toHaveValue("");
	await expectNoOverflow(app, "wrong code");

	// Again, with the right code.
	await logIn(screen);
	await screen.getByLabel("Two-step code").fill(TOTP);
	await screen.getByRole("button", { name: "Verify" }).click();
	await expect(screen.getByTestId("vault-account")).toHaveText(`Logged in as ${EMAIL}`, { timeout: 30_000 });
	await expect(screen.getByRole("button", { name: "Log out" })).toBeVisible();
	// Logging in does not unlock.
	await expect(screen.getByTestId("vault-state")).toHaveText("Locked");
	await expectNoOverflow(app, "logged in");

	const field = screen.getByLabel("Bitwarden master password");
	await field.fill(E2E_VAULT_PASSWORD);
	await field.press("Enter");
	await expect(screen.getByTestId("vault-state")).toHaveText("Unlocked", { timeout: 30_000 });
	await screen.getByRole("button", { name: "Lock now" }).click();
	await expect(screen.getByTestId("vault-state")).toHaveText("Locked");

	// The password file bw read is gone; secrets went nowhere.
	const records = readFileSync(join(daemon.dataDir, "bw", "fake-bw-logins.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { passwordFile?: string; fileMode?: string });
	expect(records.length).toBeGreaterThan(0);
	for (const r of records) {
		expect(r.fileMode).toBe("600");
		expect(existsSync(r.passwordFile!)).toBe(false);
	}
	const runs = readFileSync(join(daemon.dataDir, "bw", "fake-bw-runs.jsonl"), "utf8");
	for (const secret of [E2E_VAULT_PASSWORD, TOTP, WRONG]) expect(runs).not.toContain(secret);
	for (const secret of [E2E_VAULT_PASSWORD, TOTP, WRONG, SESSION]) {
		expect(daemon.log).not.toContain(secret);
		expect(daemon.auditText()).not.toContain(secret);
		expect(allFilesText(daemon.dataDir, [join(daemon.dataDir, "bw")])).not.toContain(secret);
		expect(await app.content()).not.toContain(secret);
	}
	expect(await app.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))).not.toContain(E2E_VAULT_PASSWORD);
});
