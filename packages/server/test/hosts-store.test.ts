/**
 * The hosts database (src/hosts/store.ts in <data>/jeffi.sqlite, src/store/db.ts): CRUD, hosts.yaml ignored, Settings → Hosts
 * frames (scan → confirm fingerprint → save, edit, remove) live without a restart, known_hosts kept in step, and
 * hosts added and removed live.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostAgentKeyAckData, HostInfo, HostScanAckData, ServerFrame } from "@jeffi/shared/protocol";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { fingerprintOf } from "../src/hosts/fingerprints.ts";
import { HostStore, type HostRecord } from "../src/hosts/store.ts";
import { targetKeyAlias } from "../src/hosts/target.ts";
import { TrustStore } from "../src/hosts/trust.ts";
import { SETTINGS_DB_FILE, SettingsDb } from "../src/store/db.ts";
import { MIGRATIONS } from "../src/store/migrations.ts";
import { realGuard } from "./brain-helpers.ts";
import { fauxModels, localHosts, removeDir, TestClient, tempDir, testConfig } from "./helpers.ts";

const dirs: string[] = [];
let app: App | undefined;
let client: TestClient | undefined;
afterEach(async () => {
	client?.close();
	client = undefined;
	await app?.close();
	app = undefined;
	for (const d of dirs.splice(0)) await removeDir(d);
});

async function dir(): Promise<string> {
	const d = await tempDir("jeffi-hstore-");
	dirs.push(d);
	return d;
}

/** A real ed25519 key standing in for a host key; the scanner presents it under the requested alias. */
function fakeScanner(root: string, label = "hostkey") {
	const file = join(root, label);
	execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "fake-host", "-f", file]);
	const [type, key] = readFileSync(`${file}.pub`, "utf8").trim().split(/\s+/);
	const line = execFileSync("ssh-keygen", ["-lf", `${file}.pub`], { encoding: "utf8" }).trim();
	return {
		type: type!,
		key: key!,
		fingerprint: line.split(/\s+/)[1]!,
		scanner: async (target: { hostKeyAlias: string }) => ({ lines: [`${target.hostKeyAlias} ${type} ${key}`], fingerprints: [line] }),
	};
}

const record = (name: string, extra: Partial<HostRecord> = {}): HostRecord => ({
	name,
	address: "10.0.0.1",
	port: 22,
	user: "ops",
	tier: "prod",
	identity: "none",
	agentKeyReads: false,
	tags: [],
	source: "owner-ui",
	createdAt: 1,
	updatedAt: 1,
	...extra,
});

const knownHosts = (d: string) => (existsSync(join(d, "ssh", "known_hosts")) ? readFileSync(join(d, "ssh", "known_hosts"), "utf8") : "");
const stored = (d: string) => {
	const store = new HostStore(d);
	try {
		return store.list();
	} finally {
		store.close();
	}
};

describe("hosts store", () => {
	it("creates, reads, updates and deletes hosts in <data>/jeffi.sqlite (0600), with versioned migrations", async () => {
		const d = await dir();
		const store = new HostStore(d);
		store.insert(record("web-1", { notes: "front" }));
		expect(store.get("web-1")).toMatchObject({ address: "10.0.0.1", port: 22, user: "ops", tier: "prod", identity: "none", notes: "front", source: "owner-ui" });
		expect(() => store.insert(record("web-1"))).toThrow(/already in the inventory/);
		expect(() => store.insert(record("bad name"))).toThrow(/name:/);
		expect(() => store.insert(record("x", { identity: "/home/me/.ssh/id_rsa" }))).toThrow(/identity: none, vault:<item> or vault-password:<item>/);
		expect(() => store.insert(record("y", { source: "agent" }))).toThrow(/source:/);
		const updated = store.update({ ...store.get("web-1")!, tier: "lab", identity: "vault:web-admin", privilegedUser: "root" }, 5);
		expect(updated.updatedAt).toBe(5);
		expect(store.get("web-1")).toMatchObject({ tier: "lab", identity: "vault:web-admin", privilegedUser: "root" });
		expect(() => store.update(record("nope"))).toThrow(/there is no host "nope"/);
		expect(store.delete("web-1")).toBe(true);
		expect(store.delete("web-1")).toBe(false);
		expect(store.list()).toEqual([]);
		store.close();
		expect(statSync(join(d, SETTINGS_DB_FILE)).mode & 0o777).toBe(0o600);
		const raw = new DatabaseSync(join(d, SETTINGS_DB_FILE));
		expect((raw.prepare("SELECT id FROM schema_migrations ORDER BY id").all() as { id: string }[]).map((r) => r.id)).toEqual(MIGRATIONS.map((m) => m.id));
		raw.close();
		// Reopening applies nothing twice; one shared connection per file.
		const a = SettingsDb.open(d);
		const b = SettingsDb.open(d);
		expect(a.db).toBe(b.db);
		a.close();
		b.close();
	});

	it("regenerates known_hosts whole from the trust store at boot: a hand-added line and an alias by host name are dropped", async () => {
		const d = await dir();
		const scan = fakeScanner(d);
		const store = new HostStore(d);
		store.insert(record("kept"));
		store.close();
		const trust = new TrustStore(d);
		trust.putKey("10.0.0.1", 22, [`x ${scan.type} ${scan.key}`], [scan.fingerprint]);
		trust.close();
		mkdirSync(join(d, "ssh"), { recursive: true });
		writeFileSync(join(d, "ssh", "known_hosts"), `jeffi-kept ${scan.type} ${scan.key}\nhand-added ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEJhZGtleWJhZGtleWJhZGtleWJhZGtleWJhZGtleWJhZGs\n`, { mode: 0o600 });
		app = await startApp({ config: testConfig(d, []), guard: realGuard(d), port: 0, bind: "127.0.0.1", modelSetup: fauxModels().setup, webDist: join(d, "no-web"), onReport: () => undefined });
		expect(knownHosts(d)).toBe(`${targetKeyAlias("10.0.0.1", 22)} ${scan.type} ${scan.key}\n`);
	});
});

describe("Settings → Hosts frames", () => {
	async function boot(d: string, scanner: ReturnType<typeof fakeScanner>["scanner"]) {
		app = await startApp({
			config: testConfig(d, []),
			guard: realGuard(d),

			port: 0,
			bind: "127.0.0.1",
			modelSetup: fauxModels().setup,
			envFactory: localHosts(d),
			hostScanner: scanner,
			webDist: join(d, "no-web"),
			onReport: () => undefined,
		});
		client = await TestClient.connect(app.url);
		await client.next((f) => f.type === "hello");
		return client;
	}
	const hostsFrame = (c: TestClient, predicate: (hosts: HostInfo[]) => boolean) =>
		c.next<Extract<ServerFrame, { type: "hosts" }>>((f) => f.type === "hosts" && predicate(f.hosts));

	it("scan → confirm fingerprint → save adds a host live; edit tier; a new address needs a new confirmed scan; remove forgets the key", async () => {
		const d = await dir();
		const scan = fakeScanner(d);
		const c = await boot(d, scan.scanner);
		const fields = { address: "10.0.0.7", port: 2222, user: "ubuntu", tier: "lab" as const, identity: "none", notes: "build box" };

		// Saving without a scan, or with a fingerprint the scan did not show, stores nothing.
		expect(await c.request({ type: "host_save", name: "web-1", create: true, fields })).toMatchObject({ ok: false, error: expect.stringMatching(/scan the host key first/) });
		const scanned = await c.request({ type: "host_scan", address: "10.0.0.7", port: 2222, user: "ubuntu", name: "web-1" });
		expect(scanned.ok).toBe(true);
		const data = (scanned.ok ? scanned.data : undefined) as unknown as HostScanAckData;
		expect(data).toMatchObject({ target: "ubuntu@10.0.0.7:2222", keys: [expect.objectContaining({ fingerprint: scan.fingerprint, keyType: "ED25519" })] });
		expect(fingerprintOf(`x ${scan.type} ${scan.key}`)).toBe(scan.fingerprint);
		expect(await c.request({ type: "host_save", name: "web-1", create: true, fields, scanId: data.scanId, fingerprint: "SHA256:not-it" })).toMatchObject({ ok: false, error: expect.stringMatching(/confirm the host key fingerprint/) });
		expect(await c.request({ type: "host_save", name: "web-1", create: true, fields: { ...fields, port: 22 }, scanId: data.scanId, fingerprint: scan.fingerprint })).toMatchObject({ ok: false, error: expect.stringMatching(/the scan was of 10.0.0.7:2222/) });
		expect(stored(d)).toEqual([]);
		expect(knownHosts(d)).not.toContain(targetKeyAlias("10.0.0.7", 2222));

		const live = hostsFrame(c, (hosts) => hosts.some((h) => h.name === "web-1"));
		expect(await c.request({ type: "host_save", name: "web-1", create: true, fields, scanId: data.scanId, fingerprint: scan.fingerprint })).toMatchObject({ ok: true });
		const listed = (await live).hosts.find((h) => h.name === "web-1")!;
		expect(listed).toMatchObject({ address: "10.0.0.7", port: 2222, user: "ubuntu", tier: "lab", identity: "none", provenance: "owner-ui", notes: "build box", fingerprints: [scan.fingerprint] });
		expect(knownHosts(d)).toContain(`${targetKeyAlias("10.0.0.7", 2222)} ${scan.type} ${scan.key}`);
		expect(stored(d)[0]).toMatchObject({ name: "web-1", source: "owner-ui" });
		// The scan is used up; the host works at once (no restart).
		expect(await c.request({ type: "host_save", name: "web-2", create: true, fields, scanId: data.scanId, fingerprint: scan.fingerprint })).toMatchObject({ ok: false });
		expect(app!.runtime.hosts.configs().map((h) => h.name)).toEqual(["web-1"]);
		await expect(app!.runtime.hosts.env("web-1")).resolves.toBeDefined();

		// Edit the tier (no scan needed).
		expect(await c.request({ type: "host_save", name: "web-1", fields: { ...fields, tier: "prod" } })).toMatchObject({ ok: true });
		expect(app!.runtime.hosts.get("web-1")?.tier).toBe("prod");
		expect(stored(d)[0]!.tier).toBe("prod");

		// A new address: refused without a confirmed scan of it; with one, the old key is replaced.
		expect(await c.request({ type: "host_save", name: "web-1", fields: { ...fields, tier: "prod", address: "10.0.0.8" } })).toMatchObject({ ok: false, error: expect.stringMatching(/scan the host key first/) });
		expect(app!.runtime.hosts.get("web-1")?.host).toBe("10.0.0.7");
		const scan2 = fakeScanner(d, "hostkey2");
		(app!.runtime.hosts as unknown as { scanNew: unknown }).scanNew = (config: { name: string }) => scan2.scanner({ hostKeyAlias: targetKeyAlias("10.0.0.8", 2222) });
		const second = (await c.request({ type: "host_scan", address: "10.0.0.8", port: 2222, name: "web-1" })) as { ok: true; data: unknown };
		const id2 = (second.data as HostScanAckData).scanId;
		expect(await c.request({ type: "host_save", name: "web-1", fields: { ...fields, tier: "prod", address: "10.0.0.8" }, scanId: id2, fingerprint: scan2.fingerprint })).toMatchObject({ ok: true });
		expect(app!.runtime.hosts.get("web-1")?.host).toBe("10.0.0.8");
		expect(knownHosts(d)).toContain(scan2.key);
		expect(knownHosts(d)).not.toContain(scan.key);
		expect(stored(d)[0]).toMatchObject({ address: "10.0.0.8" });
		{
			const trust = new TrustStore(d);
			expect(trust.key("10.0.0.8", 2222)?.fingerprints).toEqual([scan2.fingerprint]);
			expect(trust.key("10.0.0.7", 2222)).toBeUndefined();
			trust.close();
		}

		// Remove: gone live, key forgotten, row deleted.
		const gone = hostsFrame(c, (hosts) => !hosts.some((h) => h.name === "web-1"));
		expect(await c.request({ type: "host_update", host: "web-1", remove: true })).toMatchObject({ ok: true });
		await gone;
		expect(knownHosts(d)).not.toContain(targetKeyAlias("10.0.0.7", 2222));
		expect(knownHosts(d)).not.toContain(targetKeyAlias("10.0.0.8", 2222));
		expect(stored(d)).toEqual([]);
		expect(app!.runtime.hosts.configs()).toEqual([]);

		// The server's own key (identity none) is shown to the owner; never the private half.
		const key = (await c.request({ type: "host_agent_key" })) as { ok: true; data: unknown };
		expect((key.data as HostAgentKeyAckData).publicKey).toMatch(/^ssh-ed25519 \S+ jeffi$/);
		expect(JSON.stringify(c.frames)).not.toContain("PRIVATE KEY");
	});

	it("a vault identity needs the vault; bad fields are refused", async () => {
		const d = await dir();
		const scan = fakeScanner(d);
		const c = await boot(d, scan.scanner);
		const s = (await c.request({ type: "host_scan", address: "10.0.0.7" })) as { ok: true; data: unknown };
		const scanId = (s.data as HostScanAckData).scanId;
		expect(await c.request({ type: "host_save", name: "v", create: true, fields: { address: "10.0.0.7", port: 22, tier: "prod", identity: "vault:ssh-x" }, scanId, fingerprint: scan.fingerprint })).toMatchObject({ ok: false, error: expect.stringMatching(/needs the vault/) });
		expect(await c.request({ type: "host_save", name: "v", create: true, fields: { address: "ops@10.0.0.7", port: 22, tier: "prod", identity: "none" }, scanId, fingerprint: scan.fingerprint })).toMatchObject({ ok: false, error: expect.stringMatching(/address:/) });
		expect(await c.request({ type: "host_scan", address: "-oProxyCommand=x" })).toMatchObject({ ok: false, error: expect.stringMatching(/address:/) });
		expect(stored(d)).toEqual([]);
	});
});
