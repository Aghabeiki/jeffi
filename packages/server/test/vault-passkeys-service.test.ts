/** VaultService.passkey against the fake bw serve (spawns a process: integration project, not the unit one). */
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { VaultService } from "../src/vault/service.ts";
import { removeDir, tempDir } from "./helpers.ts";
import { FOLDER_ID, fakeVaultConfig, MASTER, OTHER_FOLDER_ID, readFakeVault, seedState, writeFakeVault } from "./vault-helpers.ts";

const KEY = Buffer.from([0xfb, 0xff, 0xfe, 0xfa, 0xbf, 0x3e, 0x3f, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]).toString("base64url");
const fido = (over: Record<string, unknown> = {}) => ({
	credentialId: `b64.${Buffer.from("cred-1").toString("base64url")}`,
	keyType: "public-key",
	keyAlgorithm: "ECDSA",
	keyCurve: "P-256",
	keyValue: KEY,
	rpId: "example.com",
	counter: "0",
	discoverable: "true",
	...over,
});
const CRED1 = `b64.${Buffer.from("cred-1").toString("base64url")}`;
const CRED2 = `b64.${Buffer.from("cred-2").toString("base64url")}`;
const CRED3 = `b64.${Buffer.from("cred-3").toString("base64url")}`;
const CRED4 = `b64.${Buffer.from("cred-4").toString("base64url")}`;
const CRED5 = `b64.${Buffer.from("cred-5").toString("base64url")}`;
const login = (id: string, name: string, folderId: string, creds: unknown[]) => ({ id, type: 1, name, folderId, login: { username: "u", password: "pw-pw-pw-pw", uris: [], fido2Credentials: creds } });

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
	return { vault, appDir };
}

const requestsOf = (appDir: string): { method: string; url: string }[] =>
	readFileSync(join(appDir, "fake-bw-requests.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("VaultService.passkeyCandidates", () => {
	it("searches the WHOLE vault (any folder, none, none configured), one candidate per credential, names and ids only", async () => {
		const { vault } = await unlocked([
			login("p1", "Work", FOLDER_ID, [fido({ rpId: "app.example.com" })]),
			login("p2", "Outside", OTHER_FOLDER_ID, [fido({ rpId: "app.example.com", credentialId: CRED2, userName: "second" })]),
			{ ...login("p3", "No folder", "", [fido({ rpId: "app.example.com", credentialId: CRED3 }), fido({ rpId: "app.example.com", credentialId: CRED4 })]), folderId: null },
			login("p4", "Parent domain", FOLDER_ID, [fido({ rpId: "example.com" })]),
			login("p5", "Trashed", FOLDER_ID, [fido({ rpId: "app.example.com", credentialId: CRED5 })]),
			login("p6", "No passkey", FOLDER_ID, []),
		].map((i) => (i.id === "p5" ? { ...i, deletedDate: "2026-01-01" } : i)));
		const found = await vault.passkeyCandidates("app.example.com");
		expect(found.map((c) => [c.itemId, c.label])).toEqual([["p1", "Work"], ["p2", "second"], ["p3", "No folder (1)"], ["p3", "No folder (2)"]]);
		expect(new Set(found.map((c) => c.id)).size).toBe(4);
		expect(JSON.stringify(found)).not.toContain(KEY);
		expect((await vault.passkeyCandidates("example.com")).map((c) => c.itemId)).toEqual(["p4"]);
		expect(await vault.passkeyCandidates("10.0.0.5")).toEqual([]);
	});

	it("works with no shared folders configured", async () => {
		const appDir = await tempDir("jeffi-bw-");
		const runtimeDir = await tempDir("jeffi-rt-");
		dirs.push(appDir, runtimeDir);
		writeFakeVault(appDir, seedState([login("p1", "GitLab", OTHER_FOLDER_ID, [fido({ rpId: "gitlab.com" })])]));
		const vault = new VaultService({ config: { ...fakeVaultConfig(appDir), folders: [] }, runtimeDir });
		services.push(vault);
		await vault.unlock(MASTER);
		expect((await vault.passkeyCandidates("gitlab.com")).map((c) => c.itemName)).toEqual(["GitLab"]);
	});

	it("narrows to the credential ids the page allowed", async () => {
		const { vault } = await unlocked([login("p1", "Work", FOLDER_ID, [fido(), fido({ credentialId: CRED2 })])]);
		const found = await vault.passkeyCandidates("example.com", [Buffer.from("cred-2")]);
		expect(found.map((c) => c.credentialId)).toEqual([CRED2]);
	});

	it("syncs when stale and, finding nothing while the last sync is old, syncs once more and looks again", async () => {
		const { vault, appDir } = await unlocked([login("p1", "Work", FOLDER_ID, [fido()])]);
		const syncs = () => requestsOf(appDir).filter((r) => r.url === "/sync").length;
		await vault.passkeyCandidates("example.com");
		const before = syncs();
		await vault.passkeyCandidates("example.com");
		expect(syncs()).toBe(before); // found: no extra sync
		await vault.passkeyCandidates("nothing.test");
		expect(syncs()).toBe(before); // the last sync is under 5 s old: no retry
	});

	it("forces one more sync when nothing fits and the last sync is older than 5 s", async () => {
		let now = 1_000_000;
		const appDir = await tempDir("jeffi-bw-");
		const runtimeDir = await tempDir("jeffi-rt-");
		dirs.push(appDir, runtimeDir);
		writeFakeVault(appDir, seedState([]));
		const vault = new VaultService({ config: fakeVaultConfig(appDir), runtimeDir, now: () => now });
		services.push(vault);
		await vault.unlock(MASTER);
		const syncs = () => requestsOf(appDir).filter((r) => r.url === "/sync").length;
		await vault.passkeyCandidates("gitlab.com");
		const base = syncs();
		now += 6_000;
		expect(await vault.passkeyCandidates("gitlab.com")).toEqual([]);
		expect(syncs()).toBe(base + 1);
		expect(await vault.passkeyCandidates("gitlab.com")).toEqual([]); // that sync is fresh now
		expect(syncs()).toBe(base + 1);
	});
});

describe("VaultService.passkey", () => {
	it("loads the exact credential for the rpId and masks the key in both forms until finish", async () => {
		const { vault } = await unlocked([login("p1", "Example", FOLDER_ID, [fido({ rpId: "app.example.com" }), fido({ rpId: "app.example.com", credentialId: CRED2, userName: "second" })])]);
		const grant = await vault.passkey("app.example.com", "p1", CRED2);
		expect(grant.itemName).toBe("Example");
		expect(grant.credential).toMatchObject({ rpId: "app.example.com", signCount: -1, userName: "second", credentialId: Buffer.from("cred-2").toString("base64") });
		expect(grant.credential.privateKey).toMatch(/[+/]/);
		expect(KEY).toMatch(/[-_]/);
		expect(vault.mask.apply(`a ${KEY} b ${grant.credential.privateKey}`)).toBe("a *** b ***");
		const key = grant.credential.privateKey;
		await grant.finish();
		expect(grant.credential.privateKey).toBe("");
		expect(vault.mask.apply(`a ${KEY} b ${key}`)).toBe(`a ${KEY} b ${key}`);
	});

	it("drops a key still masked when the vault locks", async () => {
		const { vault } = await unlocked([login("p1", "Example", FOLDER_ID, [fido()])]);
		const grant = await vault.passkey("example.com", "p1", CRED1);
		expect(vault.mask.apply(KEY)).toBe("***");
		await vault.lock();
		expect(vault.mask.apply(KEY)).toBe(KEY);
		await grant.finish();
	});

	it("reaches items in any folder, but only a credential for exactly the rpId, never a trashed or missing one", async () => {
		const { vault } = await unlocked([
			login("p1", "Outside", OTHER_FOLDER_ID, [fido()]),
			login("p2", "Lookalike", FOLDER_ID, [fido({ rpId: "evil-example.com" })]),
			login("p3", "Parent", FOLDER_ID, [fido({ rpId: "example.com" })]),
			{ ...login("p4", "Trashed", FOLDER_ID, [fido()]), deletedDate: "2026-01-01" },
		]);
		await expect(vault.passkey("example.com", "p1", CRED1)).resolves.toMatchObject({ itemName: "Outside" });
		await expect(vault.passkey("example.com", "p2", CRED1)).rejects.toThrow(/no longer in the vault/);
		await expect(vault.passkey("sandbox.example.com", "p3", CRED1)).rejects.toThrow(/no longer in the vault/);
		await expect(vault.passkey("example.com", "p3", CRED2)).rejects.toThrow(/no longer in the vault/);
		await expect(vault.passkey("example.com", "p4", CRED1)).rejects.toThrow(/no longer in the vault/);
		await expect(vault.passkey("example.com", "nope", CRED1)).rejects.toThrow(/no longer in the vault/);
	});

	it("lists a passkey item with the `passkey` field name", async () => {
		const { vault } = await unlocked([login("p1", "Example", FOLDER_ID, [fido()])]);
		expect((await vault.list()).find((i) => i.name === "Example")?.fields).toContain("passkey");
	});

	it("raises a stored counter after a use (and only then), so the next load is not a repeat", async () => {
		const { vault, appDir } = await unlocked([login("p1", "Example", FOLDER_ID, [fido({ counter: "5" })]), login("p2", "Fresh", FOLDER_ID, [fido({ rpId: "fresh.test" })])]);
		const counterOf = (id: string) => (JSON.parse(readFileSync(join(appDir, "fake-bw.json"), "utf8")).items as { id: string; login: { fido2Credentials: { counter: string }[] } }[]).find((i) => i.id === id)!.login.fido2Credentials[0]!.counter;
		const used = await vault.passkey("example.com", "p1", CRED1);
		expect(used.credential.signCount).toBe(5);
		await used.finish(undefined);
		expect(counterOf("p1")).toBe("5");
		await used.finish(6);
		expect(counterOf("p1")).toBe("6");
		await used.finish(4);
		expect(counterOf("p1")).toBe("6");
		const fresh = await vault.passkey("fresh.test", "p2", CRED1);
		await fresh.finish(1);
		expect(counterOf("p2")).toBe("0");
	});

	it("syncs before the write-back, retries a refused write once, and keeps every other field of the item", async () => {
		const full = { ...login("p1", "Example", FOLDER_ID, [fido({ counter: "5" }), fido({ rpId: "other.test", credentialId: `b64.${Buffer.from("cred-9").toString("base64url")}` })]), notes: "keep me", fields: [{ name: "pin", value: "1234", type: 1 }], revisionDate: "2026-01-01", login: { username: "u", password: "pw-pw-pw-pw", uris: [{ uri: "https://example.com", match: 1 }], passwordRevisionDate: "2026-02-02", autofillOnPageLoad: true, fido2Credentials: [fido({ counter: "5" }), fido({ rpId: "other.test", counter: "9", credentialId: `b64.${Buffer.from("cred-9").toString("base64url")}` })] } };
		const { vault, appDir } = await unlocked([full]);
		writeFakeVault(appDir, { ...readFakeVault(appDir), failPuts: 1 });
		const grant = await vault.passkey("example.com", "p1", CRED1);
		await grant.finish(7);
		const stored = readFakeVault(appDir).items.find((i) => i.id === "p1") as typeof full;
		expect(stored.login.fido2Credentials.map((c) => c.counter)).toEqual(["7", "9"]);
		expect(stored).toMatchObject({ notes: "keep me", fields: [{ name: "pin", value: "1234", type: 1 }], revisionDate: "2026-01-01", login: { passwordRevisionDate: "2026-02-02", autofillOnPageLoad: true, uris: [{ uri: "https://example.com", match: 1 }] } });
		const calls = requestsOf(appDir).map((r) => `${r.method} ${r.url}`);
		const writes = calls.filter((c) => c.startsWith("PUT"));
		expect(writes).toHaveLength(2);
		expect(calls.slice(calls.indexOf("PUT /object/item/p1") - 2, calls.indexOf("PUT /object/item/p1"))).toEqual(["POST /sync", "GET /object/item/p1"]);
	});

	it("is refused while the vault is locked", async () => {
		const { vault } = await unlocked([]);
		await vault.lock();
		await expect(vault.passkey("example.com", "p1", CRED1)).rejects.toThrow(/locked/);
	});

	it("says so when the counter cannot be saved or Bitwarden cannot be synced, and clears it when it works again", async () => {
		const logs: string[] = [];
		const appDir = await tempDir("jeffi-bw-");
		const runtimeDir = await tempDir("jeffi-rt-");
		dirs.push(appDir, runtimeDir);
		writeFakeVault(appDir, { ...seedState([login("p1", "Example", FOLDER_ID, [fido({ counter: "5" })])]), failPuts: 5 });
		const vault = new VaultService({ config: fakeVaultConfig(appDir), runtimeDir, log: (line) => logs.push(line) });
		services.push(vault);
		await vault.unlock(MASTER);
		const grant = await vault.passkey("example.com", "p1", CRED1);
		await grant.finish(7);
		expect(vault.lastError).toMatch(/passkey's sign counter failed/);
		expect(logs).toHaveLength(1);
		writeFakeVault(appDir, { ...readFakeVault(appDir), failPuts: 0, failSync: true });
		await vault.reconfigure(vault.config); // the next read syncs again
		await vault.passkeyCandidates("example.com");
		expect(vault.lastError).toMatch(/failed/);
		expect(logs.some((l) => /sync with Bitwarden failed/.test(l))).toBe(true);
		writeFakeVault(appDir, { ...readFakeVault(appDir), failSync: false });
		await vault.reconfigure(vault.config);
		await vault.list();
		expect(vault.lastError).not.toMatch(/sync with Bitwarden/);
	});
});
