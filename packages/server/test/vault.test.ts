import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { generateSshKey, publicKeyFromPrivate } from "../src/vault/items.ts";
import { MASK, maskVaultArguments, SecretMask } from "../src/vault/mask.ts";
import { SshAgentPool } from "../src/vault/ssh-agent.ts";
import { VaultError, VaultService } from "../src/vault/service.ts";
import { removeDir, tempDir, waitFor } from "./helpers.ts";
import { API_TOKEN, DB_PASSWORD, fakeVaultConfig, MASTER, OUTSIDE_SECRET, seedState, writeFakeVault } from "./vault-helpers.ts";

const dirs: string[] = [];
const services: VaultService[] = [];
afterEach(async () => {
	for (const s of services.splice(0)) await s.close();
	for (const d of dirs.splice(0)) await removeDir(d);
});

async function service(state = seedState(), overrides: Parameters<typeof fakeVaultConfig>[1] = {}) {
	const appDir = await tempDir("jeffi-bw-");
	const runtimeDir = await tempDir("jeffi-rt-");
	dirs.push(appDir, runtimeDir);
	writeFakeVault(appDir, state);
	const vault = new VaultService({ config: fakeVaultConfig(appDir, overrides), runtimeDir });
	services.push(vault);
	return { vault, appDir, runtimeDir };
}

describe("vault items and mask", () => {
	it("generates OpenSSH ed25519 keys whose public half can be recovered", async () => {
		const key = await generateSshKey("t@test");
		expect(key.privateKey).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
		expect(key.publicKey.startsWith("ssh-ed25519 ")).toBe(true);
		expect(publicKeyFromPrivate(key.privateKey)).toBe(key.publicKey.split(" ").slice(0, 2).join(" "));
	});

	it("masks values longest first and leaves short ones", () => {
		const mask = new SecretMask();
		mask.add(["abc", "secret-value", "secret-value-long"]);
		expect(mask.apply("x secret-value-long y secret-value z abc")).toBe(`x ${MASK} y ${MASK} z abc`);
		expect(maskVaultArguments("vault_add", { name: "n", fields: { password: "p4ss-word" } })).toEqual({ name: "n", fields: { password: MASK } });
		expect(maskVaultArguments("bash", { command: "x" })).toEqual({ command: "x" });
	});
});

describe("vault service (fake bw serve)", () => {
	it("starts locked, refuses a wrong password, and never puts the password in argv or env", async () => {
		const { vault, appDir } = await service();
		expect(vault.state).toBe("locked");
		await expect(vault.list()).rejects.toMatchObject({ code: "locked" });
		const error = await vault.unlock("wrong-password-123").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(VaultError);
		expect((error as VaultError).code).toBe("wrong_password");
		expect((error as VaultError).message).not.toContain("wrong-password-123");
		expect(vault.state).toBe("locked");
		expect(vault.lastError).toMatch(/wrong master password/);
		await vault.unlock(MASTER);
		expect(vault.state).toBe("unlocked");
		const runs = readFileSync(join(appDir, "fake-bw-runs.jsonl"), "utf8");
		expect(runs).toContain('"serve"');
		expect(runs).not.toContain(MASTER);
		expect(runs).not.toContain("wrong-password-123");
		expect(runs).not.toContain("BW_SESSION");
	});

	it("serves on a private socket and locks by stopping bw serve", async () => {
		const { vault, runtimeDir } = await service();
		await vault.unlock(MASTER);
		const { readdirSync } = await import("node:fs");
		const [dir] = readdirSync(runtimeDir).filter((d) => d.startsWith("jeffi-bw-"));
		expect(statSync(join(runtimeDir, dir!)).mode & 0o777).toBe(0o700);
		expect(statSync(join(runtimeDir, dir!, "bw.sock")).mode & 0o777).toBe(0o600);
		await vault.lock();
		expect(vault.state).toBe("locked");
		expect(existsSync(join(runtimeDir, dir!))).toBe(false);
		await expect(vault.list()).rejects.toMatchObject({ code: "locked" });
	});

	it("auto-locks after the idle time", async () => {
		const { vault } = await service(seedState(), { idleMs: 400 });
		await vault.unlock(MASTER);
		expect(vault.lockAt).toBeGreaterThan(Date.now());
		await waitFor(() => vault.state === "locked", 5_000, "idle lock");
	});

	it("reports a bw that is not logged in", async () => {
		const { vault } = await service({ ...seedState(), loggedIn: false });
		await expect(vault.unlock(MASTER)).rejects.toMatchObject({ code: "not_logged_in" });
	});

	it("reports a missing bw binary", async () => {
		const { vault } = await service(seedState(), { bwPath: "/nonexistent/bw" });
		await expect(vault.unlock(MASTER)).rejects.toMatchObject({ code: "not_installed" });
	});

	it("lists only the configured folders, with names and field names but never values", async () => {
		const { vault } = await service();
		await vault.unlock(MASTER);
		const items = await vault.list();
		expect(items.map((i) => i.name).sort()).toEqual(["api-token", "db"]);
		const text = JSON.stringify(items);
		for (const secret of [API_TOKEN, DB_PASSWORD, OUTSIDE_SECRET]) expect(text).not.toContain(secret);
		expect(items.find((i) => i.name === "db")!.fields).toEqual(["password", "username"]);
		await expect(vault.readField("bank", "password")).rejects.toMatchObject({ code: "not_found" });
		await expect(vault.readField("item-bank", "password")).rejects.toMatchObject({ code: "not_found" });
		expect(await vault.readField("db", "password")).toBe(DB_PASSWORD);
		expect(vault.mask.apply(`pw=${DB_PASSWORD}`)).toBe(`pw=${MASK}`);
	});

	it("creates items in the first folder", async () => {
		const { vault } = await service();
		await vault.unlock(MASTER);
		const ref = await vault.create({ type: 2, name: "new-note", notes: "n", secureNote: { type: 0 } });
		expect(ref.name).toBe("new-note");
		expect((await vault.list()).find((i) => i.name === "new-note")?.folder).toBe("jeffi");
	});

	it("loads an SSH key item into its own ssh-agent with a lifetime", async () => {
		const key = await generateSshKey("admin@test");
		const { vault } = await service(seedState([{ id: "item-key", type: 5, name: "admin-key", folderId: "11111111-1111-4111-8111-111111111111", sshKey: { privateKey: key.privateKey, publicKey: key.publicKey } }]));
		await vault.unlock(MASTER);
		const loaded = await vault.sshIdentity("admin-key");
		expect(readFileSync(loaded.identityFile, "utf8").trim()).toBe(key.publicKey);
		expect(statSync(loaded.ssh).mode & 0o100).toBeTruthy();
		expect(loaded.expiresAt).toBeGreaterThan(Date.now() + 59 * 60_000);
		expect(vault.mask.apply(key.privateKey)).not.toContain("PRIVATE KEY-----\nb3Bl");
		await vault.lock();
		expect(existsSync(loaded.identityFile)).toBe(false);
	});

	it("keeps the public key files of `prod/web` and `prod:web` apart", async () => {
		const pool = new SshAgentPool();
		try {
			const a = await generateSshKey("a@test");
			const b = await generateSshKey("b@test");
			const first = await pool.load("prod/web", a.privateKey, a.publicKey, 60_000);
			const second = await pool.load("prod:web", b.privateKey, b.publicKey, 60_000);
			expect(first.identityFile).not.toBe(second.identityFile);
			expect(readFileSync(first.identityFile, "utf8").trim()).toBe(a.publicKey);
			expect(readFileSync(second.identityFile, "utf8").trim()).toBe(b.publicKey);
		} finally {
			await pool.close();
		}
	});

	it("an agent killed by a signal does not wedge the pool: close() returns and a new load works", async () => {
		const pool = new SshAgentPool();
		try {
			const key = await generateSshKey("d@test");
			const first = await pool.load("one", key.privateKey, key.publicKey, 60_000);
			const socket = join(dirname(first.identityFile), "agent.sock");
			const { stdout } = await promisify(execFile)("pgrep", ["-f", socket]);
			process.kill(Number(stdout.trim().split("\n")[0]), "SIGKILL");
			await waitFor(() => !pool.running);
			// The dead agent's identity is not served for the rest of its TTL.
			expect(pool.get("one")).toBeUndefined();
			// A new load starts a fresh agent instead of reusing the dead one's stale socket.
			const second = await pool.load("two", key.privateKey, key.publicKey, 60_000);
			expect(dirname(second.identityFile)).not.toBe(dirname(first.identityFile));
			expect(pool.get("two")).toEqual(second);
			expect(existsSync(dirname(first.identityFile))).toBe(false);
			process.kill(Number((await promisify(execFile)("pgrep", ["-f", join(dirname(second.identityFile), "agent.sock")])).stdout.trim().split("\n")[0]), "SIGKILL");
			await waitFor(() => !pool.running);
			await pool.close();
			expect(existsSync(dirname(second.identityFile))).toBe(false);
		} finally {
			await pool.close();
		}
	});

	it("a load that is overtaken by close() fails and records nothing", async () => {
		const pool = new SshAgentPool();
		const key = await generateSshKey("c@test");
		const loading = pool.load("late", key.privateKey, key.publicKey, 60_000);
		const outcome = loading.then(() => "loaded", (e: unknown) => e);
		await pool.close();
		expect(await outcome).toBeInstanceOf(VaultError);
		expect(pool.get("late")).toBeUndefined();
		await pool.close();
	});
});
