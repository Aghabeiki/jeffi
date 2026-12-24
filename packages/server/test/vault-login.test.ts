/**
 * Settings → Vault: email + master password log in with the fake `bw` (never Bitwarden). bw's own prompts are answered
 * on a pipe (bw-login.ts): two-step (authenticator app, email, YubiKey OTP), new-device verification, wrong password,
 * wrong code, captcha, rate limit, timeouts. The master password and the codes never reach argv, the environment of
 * any bw process, a frame, the console, the audit log or the data dir; the password file is gone afterwards; the
 * session key bw prints is never kept.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ServerFrame, VAULT_TWO_FACTOR_METHODS, type VaultStatus, type VaultTwoFactorMethod } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { secretPaths } from "../src/config/guard.ts";
import { createGuard } from "../src/guard/index.ts";
import { checkCode } from "../src/vault/api.ts";
import { bwEnvironment } from "../src/vault/bw.ts";
import { BwPasswordLogin, classifyLoginError, LOGIN_ERRORS } from "../src/vault/bw-login.ts";
import { policyWithDefaultLabels } from "./policy-labels-fixture.ts";
import { answer, fauxModels, removeDir, TestClient, tempDir, testConfig } from "./helpers.ts";
import { allFilesText, FAKE_BW, MASTER, nextVaultView, readFakeVault, saveVault, seedState, writeFakeVault } from "./vault-helpers.ts";

const EMAIL = "owner@vault.example";
const CODES = { "0": "246810", "1": "135791", "3": "cccccbdefghijklnrtuvcccccbdefghijklnrtuvcccc" } as const;
const DEVICE_OTP = "864209";
const WRONG = "999111";
const SESSION = "FAKE-LOGIN-SESSION-KEY-must-not-be-kept-7f3a";

const dirs: string[] = [];
const logins: BwPasswordLogin[] = [];
let app: App | undefined;
const clients: TestClient[] = [];
afterEach(async () => {
	// Kill and wait: a bw still running would write into the dirs removed below.
	for (const l of logins.splice(0)) {
		l.cancel();
		await l.exited;
	}
	for (const c of clients.splice(0)) c.close();
	await app?.close();
	app = undefined;
	vi.restoreAllMocks();
	for (const d of dirs.splice(0)) await removeDir(d);
});

type Account = { twoFactor?: VaultTwoFactorMethod[]; newDevice?: boolean; captcha?: boolean; rateLimited?: boolean };

async function bwDirs(account: Account = {}) {
	const appDir = await tempDir("jeffi-login-bw-");
	const runtimeDir = await tempDir("jeffi-login-rt-");
	dirs.push(appDir, runtimeDir);
	writeFakeVault(appDir, { ...seedState(), loggedIn: false, email: EMAIL, codes: CODES, deviceOtp: DEVICE_OTP, ...account } as never);
	return { appDir, runtimeDir };
}

type Run = { argv: string[]; env: Record<string, string> };
const runs = (appDir: string): Run[] =>
	existsSync(join(appDir, "fake-bw-runs.jsonl"))
		? readFileSync(join(appDir, "fake-bw-runs.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as Run)
		: [];
type LoginRecord = { passwordFile?: string; fileMode?: string; dirMode?: string; fileExisted?: boolean; passwordMatches: boolean; method: string | null; prompts: string[]; codeMatches?: boolean };
const loginRecords = (appDir: string): LoginRecord[] =>
	existsSync(join(appDir, "fake-bw-logins.jsonl"))
		? readFileSync(join(appDir, "fake-bw-logins.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as LoginRecord)
		: [];

/** No secret in any bw process's argv or environment, and no password file left behind. */
function expectClean(appDir: string, runtimeDir: string, secrets: string[]) {
	for (const run of runs(appDir)) {
		for (const s of secrets) {
			expect(run.argv.join(" ")).not.toContain(s);
			expect(JSON.stringify(run.env)).not.toContain(s);
		}
	}
	expect(readdirSync(runtimeDir)).toEqual([]);
	for (const r of loginRecords(appDir)) if (r.passwordFile) expect(existsSync(r.passwordFile)).toBe(false);
}

function start(appDir: string, runtimeDir: string, method: VaultTwoFactorMethod, extra: { password?: string; email?: string; stepTimeoutMs?: number; totalTimeoutMs?: number } = {}) {
	return BwPasswordLogin.start({
		bwPath: FAKE_BW,
		env: bwEnvironment(process.env, appDir),
		email: extra.email ?? EMAIL,
		password: extra.password ?? MASTER,
		method,
		runtimeDir,
		...(extra.stepTimeoutMs === undefined ? {} : { stepTimeoutMs: extra.stepTimeoutMs }),
		...(extra.totalTimeoutMs === undefined ? {} : { totalTimeoutMs: extra.totalTimeoutMs }),
	}).then((r) => {
		logins.push(r.login);
		return r;
	});
}

describe("bw login with email + master password (bw-login.ts)", () => {
	it("no two-step: logged in at once; the password went through a 0600 file in a 0700 dir, deleted after", async () => {
		const { appDir, runtimeDir } = await bwDirs();
		const { step } = await start(appDir, runtimeDir, 0);
		expect(step).toEqual({ step: "done" });
		expect(readFakeVault(appDir)).toMatchObject({ loggedIn: true });
		const rec = loginRecords(appDir).at(-1);
		expect(rec).toMatchObject({ fileExisted: true, fileMode: "600", dirMode: "700", passwordMatches: true, method: "0" });
		expect(rec!.passwordFile!.startsWith(runtimeDir)).toBe(true);
		const login = runs(appDir).find((r) => r.argv.includes("login"))!;
		// Not --nointeraction (bw's prompts are answered on the pipe), never --code, never --passwordenv.
		expect(login.argv).toEqual(["login", EMAIL, "--passwordfile", rec!.passwordFile, "--method", "0"]);
		expectClean(appDir, runtimeDir, [MASTER]);
	});

	for (const method of [0, 1, 3] as const) {
		it(`two-step with method ${method}: bw waits at its code prompt; the code goes to stdin, never argv`, async () => {
			const { appDir, runtimeDir } = await bwDirs({ twoFactor: [0, 1, 3] });
			const { login, step } = await start(appDir, runtimeDir, method);
			expect(step).toEqual({ step: "code", kind: "two_factor" });
			// The password file is gone as soon as bw prompts, while bw still runs.
			expect(login.alive).toBe(true);
			expect(readdirSync(runtimeDir)).toEqual([]);
			if (method === 1) expect((readFakeVault(appDir) as unknown as { emailsSent: number }).emailsSent).toBe(1);
			expect(await login.answer(CODES[method])).toEqual({ step: "done" });
			expect(readFakeVault(appDir)).toMatchObject({ loggedIn: true, email: EMAIL });
			expect(loginRecords(appDir).at(-1)).toMatchObject({ prompts: ["Two-step login code:"], codeMatches: true, method: String(method) });
			expectClean(appDir, runtimeDir, [MASTER, CODES[method]]);
		});
	}

	it("a wrong two-step code ends this bw with the wrong-code message", async () => {
		const { appDir, runtimeDir } = await bwDirs({ twoFactor: [0] });
		const { login } = await start(appDir, runtimeDir, 0);
		await expect(login.answer(WRONG)).rejects.toThrow(LOGIN_ERRORS.wrongCode);
		expect(login.alive).toBe(false);
		expect(readFakeVault(appDir).loggedIn).toBe(false);
		expectClean(appDir, runtimeDir, [MASTER, WRONG]);
	});

	it("a method the account does not have, with several others: bw's method list is never answered, bw is killed", async () => {
		const { appDir, runtimeDir } = await bwDirs({ twoFactor: [0, 3] });
		await expect(start(appDir, runtimeDir, 1)).rejects.toThrow(LOGIN_ERRORS.method);
		expectClean(appDir, runtimeDir, [MASTER]);
	});

	it("new-device verification: the emailed OTP answers bw's prompt", async () => {
		const { appDir, runtimeDir } = await bwDirs({ newDevice: true });
		const { login, step } = await start(appDir, runtimeDir, 0);
		expect(step).toEqual({ step: "code", kind: "new_device" });
		expect(await login.answer(DEVICE_OTP)).toEqual({ step: "done" });
		expect(readFakeVault(appDir)).toMatchObject({ loggedIn: true, knownDevice: true });
		expectClean(appDir, runtimeDir, [MASTER, DEVICE_OTP]);
	});

	it("a wrong new-device OTP: wrong-code message", async () => {
		const { appDir, runtimeDir } = await bwDirs({ newDevice: true });
		const { login } = await start(appDir, runtimeDir, 0);
		await expect(login.answer(WRONG)).rejects.toThrow(LOGIN_ERRORS.wrongCode);
		expectClean(appDir, runtimeDir, [MASTER, WRONG]);
	});

	it("wrong password, captcha and rate limit: fixed messages, never bw's text", async () => {
		let { appDir, runtimeDir } = await bwDirs();
		const err = await start(appDir, runtimeDir, 0, { password: "not the password 1" }).catch((e: Error) => e);
		expect((err as Error).message).toBe(LOGIN_ERRORS.wrongPassword);
		expect((err as Error).message).not.toContain(EMAIL);
		expectClean(appDir, runtimeDir, ["not the password 1"]);
		({ appDir, runtimeDir } = await bwDirs({ captcha: true }));
		await expect(start(appDir, runtimeDir, 0)).rejects.toThrow(/captcha.*API key instead/);
		({ appDir, runtimeDir } = await bwDirs({ rateLimited: true }));
		await expect(start(appDir, runtimeDir, 0)).rejects.toThrow(LOGIN_ERRORS.rateLimited);
		expectClean(appDir, runtimeDir, [MASTER]);
	});

	it("never hangs: an unanswered prompt is killed at the overall timeout, the password file is gone", async () => {
		const { appDir, runtimeDir } = await bwDirs({ twoFactor: [0] });
		const { login } = await start(appDir, runtimeDir, 0, { totalTimeoutMs: 600 });
		await login.exited;
		expect(login.expired).toBe(true);
		await expect(login.answer(CODES[0])).rejects.toThrow(/no log in is waiting/);
		expectClean(appDir, runtimeDir, [MASTER]);
	});

	it("classifies network failures and unknown text without echoing them", () => {
		expect(classifyLoginError("FetchError: request to https://x failed, reason: getaddrinfo EAI_AGAIN", false)).toBe(LOGIN_ERRORS.network);
		expect(classifyLoginError("\u001b[91msomething odd hunter2\u001b[39m", false)).toBe(LOGIN_ERRORS.failed);
		expect(classifyLoginError("Two-step token is invalid. Try again.", true)).toBe(LOGIN_ERRORS.wrongCode);
	});

	it("checks codes per method", () => {
		expect(checkCode(" 123 456 ", "two_factor", 0)).toBe("123456");
		expect(checkCode(CODES[3], "two_factor", 3)).toBe(CODES[3]);
		expect(() => checkCode("123456", "two_factor", 3)).toThrow(/YubiKey/);
		// The names the audit line uses inside a sentence ("two-step: <name>"), one table with the UI's labels.
		expect(VAULT_TWO_FACTOR_METHODS.map((m) => [m.value, m.name, m.label])).toEqual([[0, "authenticator app", "Authenticator app"], [1, "email", "Email"], [3, "YubiKey OTP", "YubiKey OTP"]]);
		expect(() => checkCode("12; rm -rf /", "two_factor", 0)).toThrow(/does not look like/);
		expect(() => checkCode("", "new_device", 0)).toThrow(/enter the code/);
	});
});

// ------------------------------------------------------------------ through the daemon

async function daemon(account: Account) {
	const dataDir = await tempDir("jeffi-login-data-");
	const { appDir, runtimeDir } = await bwDirs(account);
	dirs.push(dataDir);
	const faux = fauxModels();
	faux.faux.setResponses([() => answer("ok")]);
	const config = testConfig(dataDir, []);
	const guard = createGuard({ auditDir: join(dataDir, "audit"), dataDir, policy: policyWithDefaultLabels(undefined), protectedPaths: secretPaths(config) });
	const logs: string[] = [];
	for (const m of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
	mkdirSync(runtimeDir, { recursive: true });
	app = await startApp({ config, guard, port: 0, bind: "127.0.0.1", modelSetup: faux.setup, webDist: join(dataDir, "no-web"), onReport: () => undefined, vault: { bwPath: FAKE_BW, appDataDir: appDir, runtimeDir } });
	const client = await TestClient.connect(app.url);
	clients.push(client);
	await client.next((f) => f.type === "hello");
	return { client, dataDir, appDir, runtimeDir, logs };
}

const settings = nextVaultView;
const vaultFrame = async (client: TestClient, p: (v: VaultStatus) => boolean) => (await client.next<Extract<ServerFrame, { type: "vault" }>>((x) => x.type === "vault" && p(x.vault), 15_000)).vault;

describe("Settings → Vault: email + master password through the daemon", () => {
	it("email login → two-step code (wrong, then right) → logged in → unlock → lock; secrets reach nothing", async () => {
		const { client, dataDir, appDir, runtimeDir, logs } = await daemon({ twoFactor: [0, 1, 3] });
		expect(await saveVault(client, { enabled: true })).toMatchObject({ ok: true });
		await settings(client, (v) => v.enabled && v.account.status === "unauthenticated");

		// Bad input never reaches bw.
		expect(await client.request({ type: "vault_login_password", email: "-o@x", password: MASTER, method: 0 })).toMatchObject({ ok: false, error: expect.stringMatching(/email address/) });
		expect(await client.request({ type: "vault_login_password", email: EMAIL, password: MASTER, method: 2 } as never)).toMatchObject({ ok: false, error: expect.stringMatching(/two-step method/) });
		expect(await client.request({ type: "vault_login_code", code: "123456" })).toMatchObject({ ok: false, error: expect.stringMatching(/no log in is waiting/) });

		// Email method: Bitwarden "sends" the code; the view shows the pending step.
		expect(await client.request({ type: "vault_login_password", email: EMAIL, password: MASTER, method: 1 })).toMatchObject({ ok: true, data: { step: "code", kind: "two_factor" } });
		expect(await settings(client, (v) => v.pendingLogin !== undefined)).toMatchObject({ pendingLogin: { kind: "two_factor", method: 1, email: EMAIL } });
		expect((readFakeVault(appDir) as unknown as { emailsSent: number }).emailsSent).toBe(1);
		// A malformed code keeps the log in waiting; a wrong one ends it with the wrong-code message.
		expect(await client.request({ type: "vault_login_code", code: "12" })).toMatchObject({ ok: false });
		expect(await client.request({ type: "vault_login_code", code: WRONG })).toMatchObject({ ok: false, error: LOGIN_ERRORS.wrongCode });
		const after = await settings(client, (v) => v.pendingLogin === undefined && v.lastError === LOGIN_ERRORS.wrongCode);
		expect(after.account.status).toBe("unauthenticated");

		// Again with the authenticator app.
		expect(await client.request({ type: "vault_login_password", email: EMAIL, password: MASTER, method: 0 })).toMatchObject({ ok: true, data: { step: "code" } });
		expect(await client.request({ type: "vault_login_code", code: CODES[0] })).toMatchObject({ ok: true, data: { step: "done" } });
		const loggedIn = await settings(client, (v) => v.account.status === "locked");
		expect(loggedIn.account.email).toBe(EMAIL);
		expect(loggedIn.pendingLogin).toBeUndefined();
		// Logging in does not unlock: the owner does that next.
		expect(app!.runtime.vaultRuntime.status().state).toBe("locked");

		expect(await client.request({ type: "vault_unlock", password: MASTER })).toMatchObject({ ok: true });
		await vaultFrame(client, (v) => v.state === "unlocked");
		expect(await client.request({ type: "vault_lock" })).toMatchObject({ ok: true });
		await vaultFrame(client, (v) => v.state === "locked");

		// Audit says how, never with what.
		const audit = allFilesText(join(dataDir, "audit"));
		expect(audit).toContain("logged the Bitwarden CLI in with email + master password (two-step: authenticator app)");

		expectClean(appDir, runtimeDir, [MASTER, CODES[0], CODES[1], WRONG]);
		const frames = client.frames.map((f) => JSON.stringify(f)).join("\n");
		for (const secret of [MASTER, CODES[0], WRONG, SESSION]) {
			expect(frames).not.toContain(secret);
			expect(logs.join("\n")).not.toContain(secret);
			expect(allFilesText(dataDir)).not.toContain(secret);
		}
	}, 60_000);

	it("new-device verification, cancel, captcha: clear messages; a pending log in can be cancelled", async () => {
		const { client, appDir, runtimeDir } = await daemon({ newDevice: true });
		expect(await client.request({ type: "vault_login_password", email: EMAIL, password: MASTER, method: 0 })).toMatchObject({ ok: true, data: { step: "code", kind: "new_device" } });
		expect(await client.request({ type: "vault_login_cancel" })).toMatchObject({ ok: true });
		await settings(client, (v) => v.pendingLogin === undefined);
		expect(await client.request({ type: "vault_login_password", email: EMAIL, password: MASTER, method: 0 })).toMatchObject({ ok: true, data: { step: "code", kind: "new_device" } });
		expect(await client.request({ type: "vault_login_code", code: DEVICE_OTP })).toMatchObject({ ok: true, data: { step: "done" } });
		await settings(client, (v) => v.account.status === "locked");
		expect(await client.request({ type: "vault_logout" })).toMatchObject({ ok: true });
		writeFakeVault(appDir, { ...readFakeVault(appDir), captcha: true } as never);
		expect(await client.request({ type: "vault_login_password", email: EMAIL, password: MASTER, method: 0 })).toMatchObject({ ok: false, error: LOGIN_ERRORS.captcha });
		expect(await client.request({ type: "vault_login_password", email: EMAIL, password: "wrong pw", method: 0 })).toMatchObject({ ok: false, error: LOGIN_ERRORS.captcha });
		writeFakeVault(appDir, { ...readFakeVault(appDir), captcha: false } as never);
		expect(await client.request({ type: "vault_login_password", email: EMAIL, password: "wrong pw", method: 0 })).toMatchObject({ ok: false, error: LOGIN_ERRORS.wrongPassword });
		expectClean(appDir, runtimeDir, [MASTER, DEVICE_OTP, "wrong pw"]);
	}, 60_000);
});
