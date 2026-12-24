import { execFileSync } from "node:child_process";
import { assistant, expect, send, test, tool } from "../lib/fixtures.ts";

test.use({ daemonOptions: { trust: [] } });

test("untrusted host → scan → fingerprint shown → accept → connected", async ({ app }) => {
	const row = app.locator(".host", { hasText: "rig-lab" });
	await expect(row).toContainText("untrusted");
	await row.getByRole("button", { name: "Scan host key…" }).click();
	const shown = row.locator(".fingerprint").first();
	await expect(shown).toHaveText(/^SHA256:/);
	// The fingerprint matches what the host really presents (independent ssh-keyscan + ssh-keygen).
	const scanned = execFileSync("sh", ["-c", "ssh-keyscan -p 22201 -t ed25519 127.0.0.1 2>/dev/null | ssh-keygen -lf -"]).toString();
	expect(scanned).toContain((await shown.textContent())!);
	await expect(row.locator(".key-type").first()).toHaveText("ED25519");
	await row.getByRole("button", { name: "Accept key" }).click();
	await expect(row).not.toContainText("untrusted");
	await expect(row.locator(".host-platform")).toContainText("linux/", { timeout: 20_000 });
	await expect(app.locator(".host", { hasText: "rig-prod" })).toContainText("untrusted");
	await send(app, "fail rig-lab");
	await expect(assistant(app, "does not exist")).toBeVisible({ timeout: 30_000 });
	await expect(tool(app, "missing.conf").locator(".out-pre")).toContainText("No such file");
});
