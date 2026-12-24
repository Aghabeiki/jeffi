import { type SettingsView, VAULT_TWO_FACTOR_METHODS, type VaultSettingsView } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { MockServer } from "../../mock/server.ts";
import { Controller } from "../../state/controller.ts";
import { initialState, reduce } from "../../state/store.ts";
import { accountLine, API_KEY_HELP, apiKeyProblem, codeHint, codeInput, loggedIn, loginCode, missingFolders, noFolders, passwordLoginProblem, pickableFolders, policyDirty, policyDraft, policyPatch, sameServer, serverChoice, vaultViewOf } from "./vault-lib.ts";

const view = (patch: Partial<VaultSettingsView> = {}): VaultSettingsView => ({
	enabled: true,
	folders: ["jeffi"],
	idleMinutes: 480,
	sshTtlMinutes: 60,
	server: { kind: "us" },
	bw: { installed: true, version: "2026.11.1" },
	account: { status: "locked", email: "me@example.com" },
	...patch,
});

describe("Settings → Vault helpers", () => {
	it("policy: trims and de-duplicates folders, validates minutes, empty list is allowed but flagged", () => {
		const d = policyDraft(view());
		expect(d).toEqual({ folders: ["jeffi"], idle: "480", ttl: "60" });
		expect(policyDirty(view(), d)).toBe(false);
		expect(policyPatch({ folders: [" ops ", "", "ops", "infra"], idle: "30", ttl: "15" })).toEqual({ ok: true, patch: { folders: ["ops", "infra"], idleMinutes: 30, sshTtlMinutes: 15 } });
		expect(policyPatch({ folders: [], idle: "0", ttl: "15" })).toMatchObject({ ok: false, error: expect.stringMatching(/Auto-lock/) });
		expect(policyPatch({ folders: [], idle: "10", ttl: "1.5" })).toMatchObject({ ok: false, error: expect.stringMatching(/SSH key lifetime/) });
		expect(policyPatch({ folders: [], idle: "10", ttl: "1441" })).toMatchObject({ ok: false });
		expect(policyPatch({ folders: ["  "], idle: "10", ttl: "10" })).toEqual({ ok: true, patch: { folders: [], idleMinutes: 10, sshTtlMinutes: 10 } });
		expect(noFolders({ folders: ["", " "], idle: "1", ttl: "1" })).toBe(true);
		expect(noFolders({ folders: ["x"], idle: "1", ttl: "1" })).toBe(false);
		expect(policyDirty(view(), { ...d, idle: "481" })).toBe(true);
		expect(policyDirty(view(), { ...d, folders: ["jeffi", " "] })).toBe(false);
	});

	it("server: us/eu need no URL; self-hosted needs https", () => {
		expect(serverChoice("eu", "")).toEqual({ ok: true, server: { kind: "eu" } });
		expect(serverChoice("custom", "")).toMatchObject({ ok: false });
		expect(serverChoice("custom", "vault.example.com")).toMatchObject({ ok: false });
		expect(serverChoice("custom", "http://vault.example.com")).toMatchObject({ ok: false, error: expect.stringMatching(/https/) });
		expect(serverChoice("custom", "http://localhost:8080")).toMatchObject({ ok: true });
		expect(serverChoice("custom", " https://vw.example.com ")).toEqual({ ok: true, server: { kind: "custom", url: "https://vw.example.com" } });
		expect(sameServer({ kind: "custom", url: "https://a.example/" }, { kind: "custom", url: "https://a.example" })).toBe(true);
		expect(sameServer({ kind: "us" }, { kind: "eu" })).toBe(false);
	});

	it("account line and API key checks", () => {
		expect(accountLine(view())).toBe("Logged in as me@example.com");
		expect(accountLine(view({ account: { status: "unauthenticated" } }))).toBe("Not logged in");
		expect(accountLine(view({ bw: { installed: false } }))).toBe("Bitwarden CLI not found");
		expect(loggedIn(view({ account: { status: "unlocked" } }))).toBe(true);
		expect(loggedIn(view({ account: { status: "unknown" } }))).toBe(false);
		expect(apiKeyProblem("", "x")).toMatch(/both/);
		expect(apiKeyProblem("organization.abc", "x")).toMatch(/user\./);
		expect(apiKeyProblem("user.abc", "s3cr3t")).toBeUndefined();
		expect(API_KEY_HELP).toBe("Bitwarden web vault → Account settings → Security → Keys → View API key");
	});

	it("email + master password: form checks, methods, code checks and hints per method", () => {
		expect(VAULT_TWO_FACTOR_METHODS.map((m) => [m.value, m.label])).toEqual([
			[0, "Authenticator app"],
			[1, "Email"],
			[3, "YubiKey OTP"],
		]);
		expect(passwordLoginProblem("", "pw")).toMatch(/email and master password/);
		expect(passwordLoginProblem("me@example.com", "")).toMatch(/email and master password/);
		expect(passwordLoginProblem("not-an-email", "pw")).toMatch(/email address/);
		expect(passwordLoginProblem("-o@example.com", "pw")).toMatch(/email address/);
		expect(passwordLoginProblem(" me@example.com ", "pw")).toBeUndefined();
		const totp = { kind: "two_factor", method: 0, email: "me@example.com", expiresAt: 0 } as const;
		const mail = { ...totp, method: 1 } as const;
		const yubi = { ...totp, method: 3 } as const;
		const device = { ...totp, kind: "new_device" } as const;
		expect(loginCode(" 123 456 ", totp)).toEqual({ ok: true, code: "123456" });
		expect(loginCode("", totp)).toMatchObject({ ok: false, error: "Enter the code." });
		expect(loginCode("12;34", mail)).toMatchObject({ ok: false });
		expect(loginCode("123456", yubi)).toMatchObject({ ok: false, error: expect.stringMatching(/YubiKey/) });
		expect(loginCode("cccccbdefghijklnrtuvcccccbdefghijklnrtuvcccc", yubi)).toMatchObject({ ok: true });
		expect(codeHint(totp)).toMatch(/authenticator app/);
		expect(codeHint(mail)).toBe("Bitwarden emailed a code to me@example.com. Enter it here.");
		expect(codeHint(yubi)).toMatch(/touch your YubiKey/);
		expect(codeHint(device)).toMatch(/^Bitwarden emailed a new-device verification code to me@example.com/);
		expect(codeInput(totp)).toEqual({ placeholder: "123456", inputMode: "numeric" });
		expect(codeInput(yubi).inputMode).toBe("text");
		expect(codeInput({ ...device, method: 3 }).inputMode).toBe("numeric");
	});

	it("the store keeps the view and the screen flag", () => {
		let s = reduce(initialState(), { type: "frame", frame: { type: "settings_view", view: asSettingsView(view()) } });
		expect(vaultViewOf(s.settingsViews.vault)?.enabled).toBe(true);
		s = reduce(s, { type: "settings_open", section: "vault" });
		expect(s.settings?.section).toBe("vault");
		expect(reduce(s, { type: "settings_open", section: "vault" })).toBe(s);
	});
});

const vs = (ctl: Controller) => vaultViewOf(ctl.state.settingsViews.vault);
/** A flat vault view as the generic RPC carries it: stored values, and the live facts as meta. */
const asSettingsView = (v: VaultSettingsView): SettingsView => {
	const { enabled, folders, idleMinutes, sshTtlMinutes, server, ...meta } = v;
	return { section: "vault", revision: 0, values: { enabled, folders, idleMinutes, sshTtlMinutes, server } as unknown as SettingsView["values"], meta: { server, ...meta } as unknown as SettingsView["meta"] };
};

describe("Settings → Vault against the in-browser mock", () => {
	it("turn off and on, log out and in with an API key, change the server only while logged out", async () => {
		const server = new MockServer({});
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		ctl.settingsOpen("vault"); // the view arrives when the screen asks for it, not on hello
		for (let i = 0; i < 100 && vs(ctl) === undefined; i++) await new Promise((r) => setTimeout(r, 20));
		expect(vs(ctl)?.enabled).toBe(true);
		expect(ctl.state.settings?.section).toBe("vault");

		expect((await ctl.vaultSettingsSave({ enabled: false })).ok).toBe(true);
		expect(ctl.state.vault?.state).toBe("absent");
		expect((await ctl.vaultSettingsSave({ enabled: true })).ok).toBe(true);
		expect(ctl.state.vault?.state).toBe("locked");

		await ctl.vaultSettingsSave({ server: { kind: "eu" } });
		expect(vs(ctl)?.server.kind).toBe("us");
		expect((await ctl.vaultLogout()).ok).toBe(true);
		expect(vs(ctl)?.account.status).toBe("unauthenticated");
		await ctl.vaultSettingsSave({ server: { kind: "eu" } });
		expect(vs(ctl)?.server.kind).toBe("eu");

		const bad = await ctl.vaultLogin("user.x", "wrong");
		expect(bad.ok).toBe(false);
		expect(JSON.stringify(ctl.state)).not.toContain("wrong");
		expect((await ctl.vaultLogin("user.x", "s3cr3t-value")).ok).toBe(true);
		expect(vs(ctl)?.account).toMatchObject({ status: "locked", serverUrl: "https://vault.bitwarden.eu" });
		// The key is never kept in the client state.
		expect(JSON.stringify(ctl.state)).not.toContain("s3cr3t-value");

		expect((await ctl.unlockVault("pw")).ok).toBe(true);
		expect(vs(ctl)?.account.status).toBe("unlocked");
		ctl.stop();
	});

	it("email + master password: two-step code (wrong, then right), new-device code, cancel; nothing secret is kept", async () => {
		const server = new MockServer({});
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		ctl.settingsOpen("vault");
		for (let i = 0; i < 100 && vs(ctl) === undefined; i++) await new Promise((r) => setTimeout(r, 20));
		expect((await ctl.vaultLogout()).ok).toBe(true);

		expect(await ctl.vaultLoginPassword("me@example.com", "wrong", 0)).toMatchObject({ ok: false, error: expect.stringMatching(/email or master password/) });
		expect(await ctl.vaultLoginPassword("me@example.com", "m4ster-pw-value", 1)).toEqual({ ok: true, data: { step: "code", kind: "two_factor" } });
		expect(vs(ctl)?.pendingLogin).toMatchObject({ kind: "two_factor", method: 1, email: "me@example.com" });
		expect(await ctl.vaultLoginCode("999999")).toMatchObject({ ok: false, error: expect.stringMatching(/did not accept that code/) });
		expect(vs(ctl)?.pendingLogin).toBeUndefined();
		expect(vs(ctl)?.lastError).toMatch(/did not accept that code/);

		expect((await ctl.vaultLoginPassword("me@example.com", "m4ster-pw-value", 0)).ok).toBe(true);
		expect(await ctl.vaultLoginCode("123456")).toEqual({ ok: true, data: { step: "done" } });
		expect(vs(ctl)?.account).toMatchObject({ status: "locked", email: "me@example.com" });
		expect(vs(ctl)?.pendingLogin).toBeUndefined();

		expect((await ctl.vaultLogout()).ok).toBe(true);
		expect(await ctl.vaultLoginPassword("new@example.com", "m4ster-pw-value", 0)).toEqual({ ok: true, data: { step: "code", kind: "new_device" } });
		expect((await ctl.vaultLoginCancel()).ok).toBe(true);
		expect(vs(ctl)?.pendingLogin).toBeUndefined();
		expect(JSON.stringify(ctl.state)).not.toContain("m4ster-pw-value");
		expect(JSON.stringify(ctl.state)).not.toContain("123456");
		ctl.stop();
	});
});

describe("Settings → Vault: real folders", () => {
	it("flags configured folders that do not exist in Bitwarden, and offers the ones not listed yet", () => {
		expect(missingFolders(["jeffi", " infra ", "jeffi", ""], ["infra", "personal"])).toEqual(["jeffi"]);
		expect(missingFolders(["infra"], ["infra"])).toEqual([]);
		expect(missingFolders([], ["infra"])).toEqual([]);
		const draft = { folders: ["infra", " "], idle: "1", ttl: "1" };
		expect(pickableFolders(draft, ["infra", "personal", "home"])).toEqual(["personal", "home"]);
	});

	it("the mock server lists folder names for the picker (names only)", async () => {
		const server = new MockServer({});
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		ctl.settingsOpen("vault");
		for (let i = 0; i < 100 && vs(ctl) === undefined; i++) await new Promise((r) => setTimeout(r, 20));
		expect(await ctl.vaultFolders()).toEqual({ ok: true, folders: ["jeffi-lab", "Infra", "Personal"] });
		ctl.stop();
	});
});
