import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HostKeyChangedError } from "@earendil-works/pi-env";
import { afterEach, describe, expect, it } from "vitest";
import { KeyTrust } from "../src/hosts/key-trust.ts";
import { fingerprintOf } from "../src/hosts/fingerprints.ts";
import { targetKeyAlias } from "../src/hosts/target.ts";
import { TrustStore } from "../src/hosts/trust.ts";
import { removeDir, tempDir } from "./helpers.ts";

const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEJhZGtleWJhZGtleWJhZGtleWJhZGtleWJhZGtleWJhZGs";
const KEY_B = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGNoYW5nZWRjaGFuZ2VkY2hhbmdlZGNoYW5nZWRjaGFuZ2Vk";
const KEY_RSA = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDsb21lcnNha2V5Ym9keXNvbWVyc2FrZXlib2R5";
const alias = (address: string, port = 22) => targetKeyAlias(address, port);

const dirs: string[] = [];
afterEach(async () => {
	for (const d of dirs.splice(0)) await removeDir(d);
});

async function rig() {
	const dir = await tempDir("jeffi-keytrust-");
	dirs.push(dir);
	mkdirSync(join(dir, "ssh"), { recursive: true });
	const trust = new TrustStore(dir);
	const file = join(dir, "ssh", "known_hosts");
	const keys = new KeyTrust(file, trust);
	const text = () => readFileSync(file, "utf8");
	return { dir, trust, keys, file, text, close: () => trust.close() };
}

describe("known_hosts is generated from the trust store", () => {
	it("boot writes the whole file from the store: a hand-added line and an alias by host name are dropped", async () => {
		const { trust, keys, file, text, close } = await rig();
		trust.putKey("10.0.0.1", 22, [`whatever ${KEY_A}`], []);
		writeFileSync(file, `jeffi-old ${KEY_A}\nhand-added ${KEY_B}\n`);
		keys.regenerateNow();
		expect(text()).toBe(`${alias("10.0.0.1")} ${KEY_A}\n`);
		close();
	});

	it("trusting a first-contact target regenerates the file, and a different key for the same endpoint is refused", async () => {
		const { keys, text, close } = await rig();
		const target = { user: "ops", address: "10.0.0.2", port: 22, canonical: "ops@10.0.0.2:22" };
		await keys.trustTarget(target, [`x ${KEY_A}`]);
		expect(text()).toBe(`${alias("10.0.0.2")} ${KEY_A}\n`);
		await expect(keys.trustTarget(target, [`x ${KEY_B}`])).rejects.toThrow(/different host key is already trusted/);
		expect(text()).toBe(`${alias("10.0.0.2")} ${KEY_A}\n`);
		close();
	});

	it("a changed key is refused without confirmation; confirmed, it replaces the old one; another key type is added", async () => {
		const { keys, trust, text, close } = await rig();
		await keys.acceptScanned("10.0.0.3", 22, [`x ${KEY_A}`], false);
		await expect(keys.acceptScanned("10.0.0.3", 22, [`x ${KEY_B}`], false)).rejects.toBeInstanceOf(HostKeyChangedError);
		expect(text()).toBe(`${alias("10.0.0.3")} ${KEY_A}\n`);
		await keys.acceptScanned("10.0.0.3", 22, [`x ${KEY_RSA}`], false);
		expect(text()).toBe(`${alias("10.0.0.3")} ${KEY_A}\n${alias("10.0.0.3")} ${KEY_RSA}\n`);
		await keys.acceptScanned("10.0.0.3", 22, [`x ${KEY_B}`], true);
		expect(text()).toBe(`${alias("10.0.0.3")} ${KEY_B}\n`);
		expect(trust.key("10.0.0.3", 22)?.fingerprints).toEqual([fingerprintOf(`x ${KEY_B}`)]);
		close();
	});

	it("an owner's host keys replace the old ones, and forgetting an endpoint (or only its key) removes its lines", async () => {
		const { keys, trust, text, close } = await rig();
		await keys.record("10.0.0.4", 22, [`x ${KEY_A}`]);
		await keys.record("10.0.0.5", 2222, [`x ${KEY_A}`]);
		await keys.record("10.0.0.4", 22, [`x ${KEY_B}`]);
		expect(text().split("\n").sort()).toEqual(["", `${alias("10.0.0.4")} ${KEY_B}`, `${alias("10.0.0.5", 2222)} ${KEY_A}`].sort());
		trust.putLogin({ user: "ops", address: "10.0.0.5", port: 2222, credential: "agent-key", label: "agent key" });
		await keys.forgetKey("10.0.0.4", 22);
		expect(text()).toBe(`${alias("10.0.0.5", 2222)} ${KEY_A}\n`);
		expect(await keys.forget("10.0.0.5", 2222)).toBe(true);
		expect(text()).toBe("");
		expect(trust.logins()).toEqual([]);
		close();
	});

	it("overlapping changes leave the latest state, never a partial file or a stray temp file", async () => {
		const { keys, dir, file, text, close } = await rig();
		await Promise.all([keys.record("10.0.0.6", 22, [`x ${KEY_A}`]), keys.record("10.0.0.7", 22, [`x ${KEY_B}`]), keys.forgetKey("10.0.0.6", 22)]);
		expect(text()).toBe(`${alias("10.0.0.7")} ${KEY_B}\n`);
		expect(readdirSync(join(dir, "ssh")).sort()).toEqual(["known_hosts"]);
		expect(existsSync(file)).toBe(true);
		close();
	});

	it("never takes a line that is not a host key into the store or the file", async () => {
		const { keys, trust, text, close } = await rig();
		await expect(keys.record("10.0.0.8", 22, ["justoneword"])).rejects.toThrow(/Not a host key line/);
		await expect(keys.record("10.0.0.8", 22, ["x ssh-ed25519 not*base64"])).rejects.toThrow(/Not a host key line/);
		expect(trust.keys()).toEqual([]);
		// Only the first three words of a line are kept, so a second line smuggled behind a newline never reaches the file.
		await keys.record("10.0.0.8", 22, [`x ${KEY_A}\n@revoked evil ${KEY_B}`]);
		expect(text()).toBe(`${alias("10.0.0.8")} ${KEY_A}\n`);
		close();
	});
});

/** A directory at the known_hosts path: the temp file writes, the rename onto it fails. */
function breakFile(file: string): void {
	mkdirSync(file);
}

describe("a key change is one transaction with the file write: store and file never disagree", () => {
	const stray = (dir: string) => readdirSync(join(dir, "ssh")).filter((n) => n.endsWith(".tmp"));

	it("trustTarget: a failed write leaves nothing trusted and no temp file", async () => {
		const { keys, trust, dir, file, close } = await rig();
		breakFile(file);
		const target = { user: "ops", address: "10.1.0.1", port: 22, canonical: "ops@10.1.0.1:22" };
		await expect(keys.trustTarget(target, [`x ${KEY_A}`])).rejects.toThrow();
		expect(trust.keys()).toEqual([]);
		expect(stray(dir)).toEqual([]);
		close();
	});

	it("record: a failed write over an existing key keeps the old key", async () => {
		const { keys, trust, dir, file, close } = await rig();
		await keys.record("10.1.0.2", 22, [`x ${KEY_A}`]);
		rmSync(file);
		breakFile(file);
		await expect(keys.record("10.1.0.2", 22, [`x ${KEY_B}`])).rejects.toThrow();
		expect(trust.key("10.1.0.2", 22)?.fingerprints).toEqual([fingerprintOf(`x ${KEY_A}`)]);
		expect(stray(dir)).toEqual([]);
		close();
	});

	it("acceptScanned: a failed confirmed change keeps the old key", async () => {
		const { keys, trust, dir, file, close } = await rig();
		await keys.acceptScanned("10.1.0.3", 22, [`x ${KEY_A}`], false);
		rmSync(file);
		breakFile(file);
		await expect(keys.acceptScanned("10.1.0.3", 22, [`x ${KEY_B}`], true)).rejects.toThrow();
		expect(trust.key("10.1.0.3", 22)?.fingerprints).toEqual([fingerprintOf(`x ${KEY_A}`)]);
		expect(stray(dir)).toEqual([]);
		close();
	});

	it("forget and forgetKey: a failed write keeps the key and the logins", async () => {
		const { keys, trust, dir, file, close } = await rig();
		await keys.record("10.1.0.4", 22, [`x ${KEY_A}`]);
		trust.putLogin({ user: "ops", address: "10.1.0.4", port: 22, credential: "agent-key", label: "agent key" });
		rmSync(file);
		breakFile(file);
		await expect(keys.forget("10.1.0.4", 22)).rejects.toThrow();
		await expect(keys.forgetKey("10.1.0.4", 22)).rejects.toThrow();
		expect(trust.key("10.1.0.4", 22)).toBeDefined();
		expect(trust.logins()).toHaveLength(1);
		expect(stray(dir)).toEqual([]);
		close();
	});

	it.skipIf(process.getuid?.() === 0)("two changes started together: B's write fails, A is in store and file, B in neither", async () => {
		const { keys, trust, dir, text, close } = await rig();
		const a = keys.record("10.1.0.5", 22, [`x ${KEY_A}`]);
		// A has run to its end (synchronously). Make the directory unwritable before B starts.
		chmodSync(join(dir, "ssh"), 0o500);
		const b = keys.record("10.1.0.6", 22, [`x ${KEY_B}`]);
		const results = await Promise.allSettled([a, b]);
		chmodSync(join(dir, "ssh"), 0o700);
		expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
		expect(trust.keys().map((k) => k.address)).toEqual(["10.1.0.5"]);
		expect(text()).toBe(`${alias("10.1.0.5")} ${KEY_A}\n`);
		expect(stray(dir)).toEqual([]);
		close();
	});

	it("acceptScanned with no key lines is refused and creates no row", async () => {
		const { keys, trust, close } = await rig();
		await expect(keys.acceptScanned("10.1.0.7", 22, [], false)).rejects.toThrow(/no host key/);
		expect(trust.keys()).toEqual([]);
		close();
	});
});
