/** VaultService.login / loginCandidates against the fake bw serve (spawns a process: integration project). Both look in the WHOLE vault. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VaultService } from "../src/vault/service.ts";
import { removeDir, tempDir } from "./helpers.ts";
import { FOLDER_ID, fakeVaultConfig, MASTER, OTHER_FOLDER_ID, seedState, writeFakeVault } from "./vault-helpers.ts";

const login = (id: string, name: string, folderId: string | null, uri: string, extra: Record<string, unknown> = {}) => ({ id, type: 1, name, folderId, login: { username: `${name}-user`, password: `${name}-pw-pw-pw`, uris: [{ uri }], ...extra } });

const services: VaultService[] = [];
const dirs: string[] = [];
afterEach(async () => {
	for (const s of services.splice(0)) await s.close();
	for (const d of dirs.splice(0)) await removeDir(d);
});

async function unlocked(items: Record<string, unknown>[]) {
	const appDir = await tempDir("jeffi-bw-");
	const runtimeDir = await tempDir("jeffi-rt-");
	dirs.push(appDir, runtimeDir);
	writeFakeVault(appDir, seedState(items));
	const vault = new VaultService({ config: fakeVaultConfig(appDir), runtimeDir });
	services.push(vault);
	await vault.unlock(MASTER);
	return vault;
}

describe("logins of the whole vault", () => {
	it("candidates come from any folder (or none), by the page's origin, names and ids only", async () => {
		const vault = await unlocked([
			login("a", "Shared", FOLDER_ID, "https://app.example.com"),
			login("b", "Private", OTHER_FOLDER_ID, "https://app.example.com/login", { totp: "JBSWY3DPEHPK3PXP" }),
			login("c", "Unfiled", null, "https://example.com"),
			login("d", "Elsewhere", OTHER_FOLDER_ID, "https://other.test"),
		]);
		const found = await vault.loginCandidates("https://app.example.com");
		expect(found.map((c) => c.id).sort()).toEqual(["a", "b", "c"]);
		expect(found.find((c) => c.id === "b")).toEqual({ id: "b", itemName: "Private", label: "Private-user", username: "Private-user", hasTotp: true });
		expect(JSON.stringify(found)).not.toContain("-pw-pw-pw");
	});

	it("login() reads one by id or exact name from any folder, masks its secrets, and refuses an ambiguous name", async () => {
		const vault = await unlocked([login("a", "Private", OTHER_FOLDER_ID, "https://x.test", { totp: "JBSWY3DPEHPK3PXP" }), login("b", "Twin", FOLDER_ID, "https://x.test"), login("c", "Twin", OTHER_FOLDER_ID, "https://y.test")]);
		const byId = await vault.login("a");
		expect(byId).toMatchObject({ name: "Private", username: "Private-user", password: "Private-pw-pw-pw", totp: "JBSWY3DPEHPK3PXP" });
		expect((await vault.login("Private")).password).toBe("Private-pw-pw-pw");
		expect(vault.mask.apply("x Private-pw-pw-pw JBSWY3DPEHPK3PXP")).toBe("x *** ***");
		await expect(vault.login("Twin")).rejects.toThrow(/more than one/);
		await expect(vault.login("missing")).rejects.toThrow(/no login/);
	});

	it("loginCandidates forces one more sync when nothing fits and the last sync is older than 5 s", async () => {
		let now = 1_000_000;
		const appDir = await tempDir("jeffi-bw-");
		const runtimeDir = await tempDir("jeffi-rt-");
		dirs.push(appDir, runtimeDir);
		writeFakeVault(appDir, seedState([]));
		const vault = new VaultService({ config: fakeVaultConfig(appDir), runtimeDir, now: () => now });
		services.push(vault);
		await vault.unlock(MASTER);
		const syncs = () => readFileSync(join(appDir, "fake-bw-requests.jsonl"), "utf8").trim().split("\n").filter((l) => (JSON.parse(l) as { url: string }).url === "/sync").length;
		await vault.loginCandidates("https://gitlab.com");
		const base = syncs();
		now += 6_000;
		expect(await vault.loginCandidates("https://gitlab.com")).toEqual([]);
		expect(syncs()).toBe(base + 1);
		expect(await vault.loginCandidates("https://gitlab.com")).toEqual([]); // that sync is fresh now
		expect(syncs()).toBe(base + 1);
	});
});
