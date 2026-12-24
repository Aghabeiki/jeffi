/**
 * Screenshots of the real stack with real data, desktop and phone, into packages/e2e/screens/ for review. Each also
 * asserts nothing overflows the viewport horizontally (long real output must wrap or scroll inside its block).
 */
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { E2E_VAULT_PASSWORD, MCP_TEST_SERVER, REPO } from "../lib/daemon.ts";
import { assistant, expect, focusedApproval, send, test } from "../lib/fixtures.ts";
import { onRig, uniq } from "../lib/rig.ts";

const SCREENS = join(REPO, "packages", "e2e", "screens");

function shooter(app: Page, size: string) {
	return async (name: string) => {
		await app.waitForTimeout(300);
		const overflow = await app.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
		expect(overflow, `${name}: page overflows horizontally`).toBeLessThanOrEqual(0);
		await app.screenshot({ path: join(SCREENS, `${name}-${size}.png`) });
	};
}

const SIZES = [
	{ name: "desktop", viewport: { width: 1440, height: 900 } },
	{ name: "phone", viewport: { width: 390, height: 844 } },
];

for (const size of SIZES) {
	test.describe(size.name, () => {
		test.use({ viewport: size.viewport, hasTouch: size.name === "phone", isMobile: size.name === "phone" });

		test(`real data screens (${size.name})`, async ({ app }) => {
			const shot = shooter(app, size.name);
			await send(app, "investigate rig-lab");
			await expect(assistant(app, "Investigated")).toBeVisible({ timeout: 30_000 });
			await shot("investigate");
			await send(app, `edit rig-lab ${uniq()}`);
			await expect(assistant(app, "Updated")).toBeVisible({ timeout: 30_000 });
			await shot("diff");
			await send(app, "fail rig-lab");
			await expect(assistant(app, "does not exist")).toBeVisible({ timeout: 30_000 });
			await send(app, "shadow rig-lab");
			await focusedApproval(app);
			await app.keyboard.press("3");
			await app.getByLabel("Note for the agent").press("Enter");
			await expect(assistant(app, "not allowed")).toBeVisible({ timeout: 30_000 });
			await shot("fail-and-blocked");
			await send(app, "long rig-lab 40");
			await expect(app.locator(".out-pre", { hasText: "tick 6 of 40" })).toBeVisible({ timeout: 30_000 });
			await shot("long-running");
			await app.locator(".composer-input").press("Escape");
			await expect(app.locator(".tool-diag", { hasText: "Interrupted" })).toBeVisible();
			await send(app, `touch rig-prod ${uniq()}`);
			await expect(app.locator(".approval-active")).toBeVisible({ timeout: 30_000 });
			await shot("approval");
			await focusedApproval(app);
			await app.keyboard.press("3");
			await app.getByLabel("Note for the agent").fill("Do not touch prod during business hours; use rig-lab and send me the diff first.");
			await app.getByLabel("Note for the agent").press("Enter");
			await expect(assistant(app, "finished: error")).toBeVisible({ timeout: 30_000 });
			await shot("denied");
			await send(app, "break");
			await expect(app.locator(".row-failure")).toBeVisible({ timeout: 30_000 });
			await shot("run-failed");
			if (size.name === "phone") {
				await app.getByRole("button", { name: "Show sidebar" }).click();
				await shot("sidebar");
			}
		});
	});
}

/** Everything on at once: vault, MCP, sub-agents, the privileged approval, settings. */
for (const size of SIZES) {
	test.describe(`${size.name}, everything on`, () => {
		test.use({
			viewport: size.viewport,
			hasTouch: size.name === "phone",
			isMobile: size.name === "phone",
			daemonOptions: {
				vault: true,
				mcp: [{ name: "test", command: process.execPath, args: [MCP_TEST_SERVER] }],
				policy: { tools: { mcp__test__echo: "read" } },
			},
		});

		test(`all features screens (${size.name})`, async ({ app }) => {
			const shot = shooter(app, size.name);
			const phone = size.name === "phone";
			const sidebar = async (open: boolean) => {
				if (!phone) return;
				if (open) await app.getByRole("button", { name: "Show sidebar" }).click();
				else await app.locator(".backdrop").click({ position: { x: 385, y: 420 } });
				await expect(app.locator(".sidebar")).toHaveClass(open ? /open/ : /^(?!.*\bopen\b)/);
			};
			await expect(app.locator(".f-vault")).toContainText("locked");
			await sidebar(true);
			await shot("all-sidebar");
			await sidebar(false);

			await send(app, "delegate rig-lab");
			await expect(assistant(app, "The investigator subagent looked at rig-lab")).toBeVisible({ timeout: 30_000 });
			await send(app, "mcp echo test hello");
			await expect(assistant(app, "The MCP tool echo answered")).toBeVisible({ timeout: 30_000 });
			await shot("all-subagent-mcp");

			// A privileged write: the prompt says it runs with the vault identity, then the call waits for the vault.
			const write = uniq();
			await send(app, `privileged rig-prod ${write}`);
			const prompt = app.locator(".approval-active");
			await expect(prompt).toBeVisible({ timeout: 30_000 });
			await expect(prompt.getByTestId("approval-identity")).toContainText("privileged");
			await expect(prompt.getByTestId("approval-identity")).toContainText("admin");
			await shot("all-approval-privileged");
			await prompt.getByRole("option", { name: /^❯?\s*1\. Yes$/ }).click();
			const dialog = app.getByRole("dialog", { name: "Vault" });
			await expect(dialog).toBeVisible({ timeout: 30_000 });
			await shot("all-vault-dialog");
			await dialog.getByLabel("Bitwarden master password").fill(E2E_VAULT_PASSWORD);
			await dialog.getByLabel("Bitwarden master password").press("Enter");
			await expect(assistant(app, "ran as admin")).toBeVisible({ timeout: 30_000 });
			await expect(app.locator(".f-vault")).toContainText("unlocked");
			execSafe(() => onRig("rig-prod", `rm -f /srv/admin/e2e-${write}`));

			await app.locator(".composer-input").fill("/");
			await expect(app.locator(".slash-popup")).toBeVisible();
			await shot("all-slash");
			await app.locator(".composer-input").fill("/model");
			await app.locator(".composer-input").press("Enter");
			await expect(app.getByTestId("models-screen")).toBeVisible();
			await shot("all-settings");
			await app.getByRole("button", { name: "Close settings" }).click();
			await expect(app.getByTestId("models-screen")).toHaveCount(0);
		});
	});
}

function execSafe(fn: () => unknown): void {
	try {
		fn();
	} catch {
		/* cleanup only */
	}
}
