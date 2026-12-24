/**
 * The vault, end to end: the server with the fake `bw` (never the real Bitwarden) holding the rig's admin key. Reads run as
 * `ops` (the observer key on disk); an approved write parks until the owner unlocks the vault in the UI, then runs as
 * `admin` with the key from the vault.
 */
import { execFileSync } from "node:child_process";
import { allFilesText, fakeBwFile } from "../lib/files.ts";
import { E2E_VAULT_PASSWORD } from "../lib/daemon.ts";
import { assistant, expect, send, test, tool } from "../lib/fixtures.ts";
import { uniq } from "../lib/rig.ts";

test.use({ daemonOptions: { vault: true } });

const ownerOf = (path: string): string | null => {
	try {
		return execFileSync("docker", ["exec", "jeffi-rig-prod", "stat", "-c", "%U", path], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
	} catch {
		return null;
	}
};

test("unlock from the prompt, then an approved privileged write runs as admin while reads stay ops", async ({ app, daemon }) => {
	const tag = uniq();
	await expect(app.locator(".f-vault")).toContainText("locked");
	await send(app, `privileged rig-prod ${tag}`);
	await expect(tool(app, /^whoami$/)).toHaveClass(/tool-ok/, { timeout: 30_000 });

	const prompt = app.locator(".approval-active");
	await expect(prompt).toBeVisible({ timeout: 30_000 });
	await expect(prompt.locator(".approval-vault")).toContainText("admin");
	await expect(prompt.locator(".approval-vault")).toContainText("rig-admin");
	await prompt.getByRole("option", { name: /^❯?\s*1\. Yes$/ }).click();

	// The approved call parks on the locked vault and the unlock dialog opens by itself.
	const dialog = app.getByRole("dialog", { name: "Vault" });
	await expect(dialog).toBeVisible({ timeout: 30_000 });
	await expect(dialog).toContainText("waiting for the vault");
	expect(ownerOf(`/srv/admin/e2e-${tag}`)).toBeNull();

	const field = dialog.getByLabel("Bitwarden master password");
	await field.fill("not the password");
	await field.press("Enter");
	await expect(dialog.getByRole("alert")).toContainText(/wrong master password/i);
	await expect(field).toHaveValue("");

	await field.fill(E2E_VAULT_PASSWORD);
	await field.press("Enter");
	await expect(dialog).toHaveCount(0, { timeout: 30_000 });
	await expect(app.locator(".f-vault")).toContainText("unlocked");
	await expect(assistant(app, "Privileged write on rig-prod: ran as admin")).toBeVisible({ timeout: 30_000 });
	expect(ownerOf(`/srv/admin/e2e-${tag}`)).toBe("admin");
	execFileSync("docker", ["exec", "jeffi-rig-prod", "rm", "-f", `/srv/admin/e2e-${tag}`]);

	// The master password went nowhere: not the audit log, not the data dir, not the page.
	expect(daemon.auditText()).not.toContain(E2E_VAULT_PASSWORD);
	expect(allFilesText(daemon.dataDir, [], fakeBwFile)).not.toContain(E2E_VAULT_PASSWORD);
	expect(daemon.log).not.toContain(E2E_VAULT_PASSWORD);
	expect(await app.content()).not.toContain(E2E_VAULT_PASSWORD);
	expect(await app.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))).not.toContain(E2E_VAULT_PASSWORD);

	// Lock from /vault lock: the footer follows.
	await send(app, "/vault lock");
	await expect(app.locator(".f-vault")).toContainText(/^(vault )?locked/);
});

test("vault_run: one approval per use, the secret is masked in the UI and kept out of the data dir", async ({ app, daemon }) => {
	// Unlock first from the footer.
	await app.locator(".f-vault").click();
	const dialog = app.getByRole("dialog", { name: "Vault" });
	await dialog.getByLabel("Bitwarden master password").fill(E2E_VAULT_PASSWORD);
	await dialog.getByRole("button", { name: "Unlock" }).click();
	await expect(dialog).toHaveCount(0, { timeout: 30_000 });

	await send(app, "vaultrun rig-lab");
	const prompt = app.locator(".approval-active");
	await expect(prompt).toBeVisible({ timeout: 30_000 });
	await expect(prompt.locator(".approval-vault")).toContainText("api-token");
	await expect(prompt.locator(".approval-vault")).toContainText("Vault secrets are approved one use at a time");
	// No standing "don't ask again" for a secret.
	await expect(prompt.getByRole("option")).toHaveCount(2);
	// Keys keep their meaning when option 2 is not offered: 3 is still "No".
	await expect(prompt.getByRole("option").nth(1)).toContainText(/3\.\s*No/);
	await prompt.getByRole("option", { name: /^❯?\s*1\. Yes$/ }).click();
	await expect(assistant(app, /vault_run on rig-lab: ok/)).toBeVisible({ timeout: 30_000 });
	await expect(tool(app, /token is/)).toContainText("token is ***");

	const secret = "tok_E2E_secret_value_42";
	expect(await app.content()).not.toContain(secret);
	expect(daemon.auditText()).not.toContain(secret);
	expect(allFilesText(daemon.dataDir, [], fakeBwFile)).not.toContain(secret);
});
