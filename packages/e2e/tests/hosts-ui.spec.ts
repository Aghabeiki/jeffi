/**
 * Settings → Hosts at phone size (390×844), against a real server with no hosts and the Docker SSH rig:
 * add rig-lab from the UI (the server scans its host key, the owner compares the fingerprint on the same screen with what
 * ssh-keyscan sees, then saves), run a command on it through the chat (scripted model), change its tier, remove it.
 * Everything is live (no restart) and lands in the hosts database; removing forgets the host key.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { HostStore } from "../../server/src/hosts/store.ts";
import { targetKeyAlias } from "../../server/src/hosts/target.ts";
import { TrustStore } from "../../server/src/hosts/trust.ts";
import { assistant, expect, send, test } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, daemonOptions: { hosts: [], trust: [] } });

const SCREENS = join(import.meta.dirname, "..", "screens");

function rigFingerprints(port: number): string[] {
	const keys = execFileSync("ssh-keyscan", ["-p", String(port), "-t", "ed25519,ecdsa,rsa", "127.0.0.1"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
	return execFileSync("ssh-keygen", ["-lf", "-"], { input: keys })
		.toString()
		.split("\n")
		.map((l) => l.trim().split(/\s+/)[1])
		.filter((f): f is string => f !== undefined && f.startsWith("SHA256:"));
}

function stored(dataDir: string) {
	const store = new HostStore(dataDir);
	try {
		return store.list();
	} finally {
		store.close();
	}
}

async function openSidebar(app: Page) {
	await app.getByRole("button", { name: "Show sidebar" }).click();
	return app.locator("aside.sidebar");
}

async function expectNoOverflow(app: Page, where: string): Promise<void> {
	const report = await app.evaluate(() => {
		const width = document.documentElement.clientWidth;
		const sheet = document.querySelector<HTMLElement>('[data-testid="hosts-screen"]');
		const past = [...document.querySelectorAll<HTMLElement>('[data-testid="hosts-screen"] input, [data-testid="hosts-screen"] select, [data-testid="hosts-screen"] button, [data-testid="hosts-screen"] code')]
			.filter((el) => el.offsetParent !== null && !(el instanceof HTMLInputElement && el.type === "radio"))
			.map((el) => ({ id: el.dataset.testid ?? el.getAttribute("aria-label") ?? el.tagName, right: Math.round(el.getBoundingClientRect().right) }))
			.filter((el) => el.right > width);
		return { page: document.documentElement.scrollWidth - width, sheet: sheet ? sheet.scrollWidth - sheet.clientWidth : 0, past };
	});
	expect(report, `${where}: horizontal overflow`).toEqual({ page: 0, sheet: 0, past: [] });
}

test("add a host from the UI with fingerprint confirmation, use it from chat, change its tier, remove it", async ({ app, daemon }) => {
	const side = await openSidebar(app);
	await expect(side.getByTestId("hosts-empty")).toBeVisible();
	const screen = await openSettings(app, "hosts");
	await expect(screen.getByTestId("hosts-screen-empty")).toBeVisible();
	await expect(screen.getByTestId("hosts-agent-key")).toContainText("ssh-ed25519 ");
	await expectNoOverflow(app, "hosts list (empty)");

	// Add: the form, then the scan, then the fingerprint confirmation, all on this screen.
	await screen.getByTestId("hosts-add").click();
	await screen.getByTestId("host-name").fill("rig-lab");
	await screen.getByTestId("host-address").fill("127.0.0.1");
	await screen.getByTestId("host-port").fill("22201");
	await screen.getByTestId("host-user").fill("ops");
	await expect(screen.getByTestId("host-tier-prod")).toBeChecked(); // the default
	await screen.locator("label", { has: app.getByTestId("host-tier-lab") }).click();
	await expect(screen.getByTestId("host-tier-lab")).toBeChecked();
	await expectNoOverflow(app, "add host form");
	await app.screenshot({ path: join(SCREENS, "hosts-add.png") });
	await screen.getByTestId("host-submit").click();
	const confirm = screen.getByTestId("host-confirm");
	await expect(confirm).toBeVisible({ timeout: 30_000 });
	await expect(confirm).toContainText("ops@127.0.0.1:22201");
	const shown = await confirm.getByTestId("host-fingerprint").allTextContents();
	expect(shown.length).toBeGreaterThan(0);
	const real = rigFingerprints(22201);
	for (const fingerprint of shown) expect(real).toContain(fingerprint);
	// Nothing is stored or trusted before the owner confirms.
	expect(stored(daemon.dataDir)).toEqual([]);
	await expectNoOverflow(app, "fingerprint confirmation");
	await app.screenshot({ path: join(SCREENS, "hosts-confirm.png") });
	await confirm.getByTestId("host-trust").click();

	const row = screen.getByTestId("hosts-row-rig-lab");
	await expect(row).toBeVisible();
	await expect(screen.getByTestId("hosts-source-rig-lab")).toHaveText("added here");
	await expect(row).toContainText("connected", { timeout: 30_000 });
	await expect(row.locator(".tier")).toHaveText(/lab/i);
	await app.screenshot({ path: join(SCREENS, "hosts-list.png") });
	const record = stored(daemon.dataDir)[0]!;
	expect(record).toMatchObject({ name: "rig-lab", address: "127.0.0.1", port: 22201, user: "ops", tier: "lab", identity: "none", source: "owner-ui" });
	{
		const trust = new TrustStore(daemon.dataDir);
		expect(trust.key("127.0.0.1", 22201)?.fingerprints).toContain(shown[0]);
		trust.close();
	}
	const known = join(daemon.dataDir, "ssh", "known_hosts");
	expect(readFileSync(known, "utf8")).toMatch(new RegExp(`^${targetKeyAlias("127.0.0.1", 22201)} `, "m"));

	// Use it from chat, no restart.
	await app.getByRole("button", { name: "Close settings" }).click();
	await send(app, "investigate rig-lab");
	await expect(assistant(app, /Investigated rig-lab/)).toBeVisible({ timeout: 30_000 });

	// Edit the tier from the sidebar row (opens the screen on that host).
	await (await openSidebar(app)).getByTestId("host-open-rig-lab").click();
	await expect(screen.getByTestId("hosts-editor")).toBeVisible();
	await screen.locator("label", { has: app.getByTestId("host-tier-prod") }).click();
	await expect(screen.getByTestId("host-submit")).toHaveText("Save"); // no new address: no scan
	await expectNoOverflow(app, "edit host");
	await screen.getByTestId("host-submit").click();
	await expect(screen.getByTestId("hosts-row-rig-lab").locator(".tier")).toHaveText(/prod/i);
	expect(stored(daemon.dataDir)[0]!.tier).toBe("prod");

	// Remove: gone at once, key forgotten, row deleted.
	await screen.getByTestId("hosts-row-rig-lab").click();
	await screen.getByTestId("host-remove").click();
	await screen.getByTestId("host-remove-confirm").click();
	await expect(screen.getByTestId("hosts-screen-empty")).toBeVisible();
	expect(stored(daemon.dataDir)).toEqual([]);
	expect(readFileSync(known, "utf8")).not.toContain(targetKeyAlias("127.0.0.1", 22201));
	await app.getByRole("button", { name: "Close settings" }).click();
	await expect((await openSidebar(app)).getByTestId("hosts-empty")).toBeVisible();
});
