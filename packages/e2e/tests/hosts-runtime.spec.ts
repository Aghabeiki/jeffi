/**
 * Direct targets end to end: the server starts with no hosts on the owner's list and nothing trusted. The agent (faux model,
 * `run` scenario) runs `uname -a` on ops@127.0.0.1:<rig-lab port>; the owner sees ONE first-contact card with the
 * fingerprints the server scanned (compared here with ssh-keyscan) and the credential it will use; on approval the command
 * runs; a second read on the same user@address needs no card. The approval makes the machine a normal stored host
 * (source `owner-chat`, shown "approved in chat", tier `unclassified` as on the card) with the confirmed key and the login
 * that worked. Settings → Hosts lists it, opens it in the editor, saves a tier; Remove forgets the host, its key and its
 * login, and nothing comes back after a daemon restart. Denying the card leaves nothing.
 *
 * A credential the agent names: the vault (fake `bw`) holds the rig's admin key as an item named by purpose
 * ("ssh-home-infra", nothing about the address). The agent calls bash on admin@127.0.0.1:<rig-lab> with
 * `credential: "ssh-home-infra"`; the card shows it as named by the agent; approve; unlock the vault; the output arrives;
 * a second call without `credential` reuses the remembered login with no card; the stored host's login is that vault item
 * by id.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HostStore } from "../../server/src/hosts/store.ts";
import { TrustStore } from "../../server/src/hosts/trust.ts";
import { E2E_VAULT_PASSWORD } from "../lib/daemon.ts";
import { assistant, expect, focusedApproval, send, test } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

test.use({ daemonOptions: { hosts: [], trust: [] } });

const PORT = 22201;
const TARGET = `ops@127.0.0.1:${PORT}`;

function scannedFingerprints(port: number): string[] {
	const keys = execFileSync("ssh-keyscan", ["-p", String(port), "-t", "ed25519,ecdsa,rsa", "127.0.0.1"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
	const out = execFileSync("ssh-keygen", ["-lf", "-"], { input: keys }).toString();
	return out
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

const knownHosts = (dataDir: string) => {
	const file = join(dataDir, "ssh", "known_hosts");
	return existsSync(file) ? readFileSync(file, "utf8") : "";
};

const HOST_NAME = `127.0.0.1-${PORT}`;

/** The trusted key and remembered logins for the rig endpoint, read from the daemon's database. */
function trustState(dataDir: string) {
	const trust = new TrustStore(dataDir);
	try {
		return { key: trust.key("127.0.0.1", PORT), logins: trust.logins("127.0.0.1", PORT) };
	} finally {
		trust.close();
	}
}

test("first contact: one card with the fingerprint, approve, output; the next read needs no card; one stored host approved in chat, editable and removable", async ({ app, daemon }) => {
	await send(app, `run ${TARGET} uname -a`);
	const prompt = await focusedApproval(app);
	await expect(app.locator(".approval")).toHaveCount(1);
	const card = prompt.getByTestId("approval-first-contact");
	await expect(card).toBeVisible();
	await expect(prompt.locator(".approval-title")).toHaveText("First contact");
	await expect(card.getByTestId("first-contact-target")).toHaveText(TARGET);
	await expect(card).toContainText("UNCLASSIFIED");
	await expect(card.getByTestId("first-contact-credentials")).toContainText("Jeffi's own SSH key");
	await expect(card).toContainText("uname -a");
	const shown = await card.getByTestId("first-contact-fingerprint").allTextContents();
	const expected = scannedFingerprints(PORT);
	expect(shown.length).toBeGreaterThan(0);
	for (const fingerprint of shown) expect(expected).toContain(fingerprint);
	// No "don't ask again" on a first contact.
	await expect(prompt.getByRole("option")).toHaveCount(2);

	await prompt.getByRole("option", { name: /1\. Yes, trust this key, log in and run it/ }).click();
	await expect(assistant(app, new RegExp(`On ${TARGET.replace(/\./g, "\\.")}:\\s*Linux jeffi-rig-lab`))).toBeVisible({ timeout: 30_000 });

	// Same user@address again: a read runs with no card.
	await send(app, `run ${TARGET} cat /etc/hostname`);
	await expect(assistant(app, new RegExp(`On ${TARGET.replace(/\./g, "\\.")}:\\s*jeffi-rig-lab\\s*$`))).toBeVisible({ timeout: 30_000 });
	await expect(app.locator(".approval")).toHaveCount(0);

	// Exactly one stored host: approved in chat, as on the card (unclassified), with the confirmed key and the login that worked.
	const hosts = stored(daemon.dataDir);
	expect(hosts).toHaveLength(1);
	expect(hosts[0]).toMatchObject({ name: HOST_NAME, address: "127.0.0.1", port: PORT, user: "ops", tier: "unclassified", identity: "none", source: "owner-chat" });
	const trusted = trustState(daemon.dataDir);
	for (const fingerprint of trusted.key?.fingerprints ?? []) expect(expected).toContain(fingerprint);
	expect(trusted.key?.fingerprints).toContain(shown[0]);
	expect(trusted.logins).toEqual([]); // the host record is the login now: no second copy
	expect(knownHosts(daemon.dataDir)).toMatch(/^jeffi-t-[0-9a-f]{20} /m);

	// Settings → Hosts: listed as approved in chat, and no longer under Trusted host keys.
	const screen = await openSettings(app, "hosts");
	const row = screen.getByTestId(`hosts-row-${HOST_NAME}`);
	await expect(row).toBeVisible();
	await expect(screen.getByTestId(`hosts-source-${HOST_NAME}`)).toHaveText("approved in chat");
	await expect(row).toContainText(TARGET);
	await expect(row.locator(".tier")).toHaveText(/unclassified/i);
	await expect(screen.getByTestId(`hosts-trusted-127.0.0.1:${PORT}`)).toHaveCount(0);

	// It opens in the editor with what was approved; give it a tier and save.
	await row.click();
	await expect(screen.getByTestId("hosts-editor")).toBeVisible();
	await expect(screen.getByTestId("host-address")).toHaveValue("127.0.0.1");
	await expect(screen.getByTestId("host-port")).toHaveValue(String(PORT));
	await expect(screen.getByTestId("host-user")).toHaveValue("ops");
	await screen.locator("label", { has: app.getByTestId("host-tier-lab") }).click();
	await expect(screen.getByTestId("host-submit")).toHaveText("Save"); // same address: no new scan
	await screen.getByTestId("host-submit").click();
	await expect(screen.getByTestId(`hosts-row-${HOST_NAME}`).locator(".tier")).toHaveText(/lab/i);
	expect(stored(daemon.dataDir)).toHaveLength(1);
	expect(stored(daemon.dataDir)[0]).toMatchObject({ name: HOST_NAME, tier: "lab", identity: "none", source: "owner-chat" });

	// Remove: the host, its key and its login are gone, and nothing comes back after a restart.
	await screen.getByTestId(`hosts-row-${HOST_NAME}`).click();
	await screen.getByTestId("host-remove").click();
	await screen.getByTestId("host-remove-confirm").click();
	await expect(screen.getByTestId("hosts-screen-empty")).toBeVisible();
	await expect(screen.getByTestId(`hosts-trusted-127.0.0.1:${PORT}`)).toHaveCount(0);
	expect(stored(daemon.dataDir)).toEqual([]);
	expect(trustState(daemon.dataDir)).toEqual({ key: undefined, logins: [] });
	expect(knownHosts(daemon.dataDir)).not.toContain("jeffi-t-");

	await daemon.stop();
	await daemon.start();
	expect(stored(daemon.dataDir)).toEqual([]);
	expect(trustState(daemon.dataDir)).toEqual({ key: undefined, logins: [] });
	await app.reload();
	const again = await openSettings(app, "hosts");
	await expect(again.getByTestId("hosts-screen-empty")).toBeVisible();
	await expect(again.getByTestId("hosts-trusted-empty")).toBeVisible();
});

test("first contact: deny leaves no host, no trusted key and no remembered login", async ({ app, daemon }) => {
	await send(app, `run ${TARGET} uname -a`);
	const prompt = await focusedApproval(app);
	await expect(prompt.getByTestId("approval-first-contact")).toBeVisible();
	await app.keyboard.press("3");
	await prompt.getByLabel("Note for the agent").press("Enter");
	await expect(assistant(app, /error — .*denied/)).toBeVisible({ timeout: 30_000 });
	expect(knownHosts(daemon.dataDir)).not.toContain("jeffi-t-");
	expect(stored(daemon.dataDir)).toEqual([]);
	const screen = await openSettings(app, "hosts");
	await expect(screen.getByTestId("hosts-trusted-empty")).toBeVisible();
});

test.describe("a credential the agent names", () => {
	test.use({ daemonOptions: { hosts: [], trust: [], vault: true, vaultKeyItems: [{ id: "item-home", name: "ssh-home-infra", notes: "root key for the home lab machines" }] } });

	test("the vault item named by purpose: shown on the card, used after approval and unlock; the next call reuses it with no card; stored as an approved host", async ({ app, daemon }) => {
		const ADMIN = `admin@127.0.0.1:${PORT}`;
		await send(app, `call bash ${JSON.stringify({ host: ADMIN, command: "whoami", credential: "ssh-home-infra" })}`);
		const prompt = await focusedApproval(app);
		const card = prompt.getByTestId("approval-first-contact");
		await expect(card.getByTestId("first-contact-target")).toHaveText(ADMIN);
		await expect(card.getByTestId("first-contact-agent-credential")).toHaveText("credential: ssh-home-infra (named by the agent)");
		await expect(card.getByTestId("first-contact-fingerprint").first()).toBeVisible();
		await expect(card.getByTestId("first-contact-vault-note")).toContainText("unlock");
		await prompt.getByRole("option", { name: /1\. Yes, trust this key, log in and run it/ }).click();

		// The vault is locked: the call waits for the owner to unlock it, then logs in with the named item.
		const dialog = app.getByRole("dialog", { name: "Vault" });
		await expect(dialog).toBeVisible({ timeout: 30_000 });
		const field = dialog.getByLabel("Bitwarden master password");
		await field.fill(E2E_VAULT_PASSWORD);
		await field.press("Enter");
		await expect(dialog).toHaveCount(0, { timeout: 30_000 });
		await expect(assistant(app, /bash:\s*admin\s*$/)).toBeVisible({ timeout: 30_000 });

		// Same target, no credential: the remembered login, no card.
		await send(app, `call bash ${JSON.stringify({ host: ADMIN, command: "id -un; cat /etc/hostname" })}`);
		await expect(assistant(app, /bash:\s*admin\s+jeffi-rig-lab/)).toBeVisible({ timeout: 30_000 });
		await expect(app.locator(".approval")).toHaveCount(0);

		// One stored host, approved in chat; its login is the vault item the agent named, by id. Nothing under Trusted host keys.
		const hosts = stored(daemon.dataDir);
		expect(hosts).toHaveLength(1);
		expect(hosts[0]).toMatchObject({ name: HOST_NAME, address: "127.0.0.1", port: PORT, user: "admin", tier: "unclassified", identity: "vault:item-home", source: "owner-chat" });
		expect(trustState(daemon.dataDir).logins).toEqual([]);
		const screen = await openSettings(app, "hosts");
		await expect(screen.getByTestId(`hosts-row-${HOST_NAME}`)).toBeVisible();
		await expect(screen.getByTestId(`hosts-source-${HOST_NAME}`)).toHaveText("approved in chat");
		await expect(screen.getByTestId(`hosts-trusted-127.0.0.1:${PORT}`)).toHaveCount(0);
	});
});
