/**
 * The privileged (vault) connection lifecycle of a host manager, on a fake SSH layer: nothing is spawned.
 * A vault-only host has no observer identity, so everything it does runs on `slot.priv`.
 */
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connectSsh, RemoteError } from "@earendil-works/pi-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostConfig } from "../src/config/index.ts";
import { HostManager } from "../src/hosts/manager.ts";
import { HostUnavailableError } from "../src/hosts/pool.ts";
import { HostStore } from "../src/hosts/store.ts";
import { TrustStore } from "../src/hosts/trust.ts";
import { SettingsDb } from "../src/store/db.ts";
import { removeDir, tempDir } from "./helpers.ts";

const opened: { closed: number }[] = [];
vi.mock("@earendil-works/pi-env", async (importOriginal) => ({
	...(await importOriginal<typeof import("@earendil-works/pi-env")>()),
	scanHostKey: vi.fn(async () => Promise.reject(new Error("the real scanner ran"))),
	connectSsh: vi.fn(async () => {
		const connection = { closed: 0, close() { this.closed += 1; } };
		opened.push(connection);
		return { connection, remote: { home: "/home/ops", platform: "linux", arch: "x86_64" } };
	}),
}));

const dirs: string[] = [];
beforeEach(() => void (opened.length = 0));
afterEach(async () => {
	vi.useRealTimers();
	for (const d of dirs.splice(0)) await removeDir(d);
});

const lost = () => new RemoteError({ code: "unknown", message: "Connection closed", lost: true });

const KEY_LINE = "x ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEJhZGtleWJhZGtleWJhZGtleWJhZGtleWJhZGtleWJhZGs";

/** The trust store of a data dir with one trusted key: known_hosts is generated from it at boot. */
function trustedAt(dataDir: string, address: string): TrustStore {
	const trust = new TrustStore(dataDir);
	trust.putKey(address, 22, [KEY_LINE], []);
	return trust;
}

/** A manager with one vault-only host (no key of the server's own) whose vault loads keep count of the cleanups. */
async function rig(config: Partial<HostConfig> = {}) {
	const dataDir = await tempDir("jeffi-priv-");
	dirs.push(dataDir);
	mkdirSync(join(dataDir, "ssh"), { recursive: true });
	const trust = trustedAt(dataDir, "10.0.0.9");
	const cleanups = { n: 0 };
	let ttl = 60_000;
	const manager = new HostManager({
		hosts: [{ name: "vaulted", host: "10.0.0.9", user: "ops", tier: "lab", tags: [], vaultIdentity: "item-1", ...config }],
		dataDir,
		trust,
		privileged: async () => ({ ssh: "ssh", expiresAt: Date.now() + ttl, close: () => void (cleanups.n += 1) }),
	});
	return { manager, cleanups, setTtl: (ms: number) => void (ttl = ms) };
}

describe("a vault-only host's privileged session", () => {
	it("connection() is the privileged one (stdio MCP servers run over it)", async () => {
		const { manager } = await rig();
		const connection = await manager.connection("vaulted");
		expect(connection).toBe(opened[0]);
	});

	it("connection() resolves a user@address target like a call does", async () => {
		const { manager } = await rig();
		await manager.env("vaulted", "privileged");
		expect(await manager.connection("ops@10.0.0.9")).toBe(opened[0]);
	});

	it("a lost connection marks the host unreachable until its next call logs in again", async () => {
		const { manager } = await rig();
		await manager.env("vaulted");
		expect(manager.status("vaulted")).toBe("connected");
		manager.reportError("vaulted", lost());
		expect(manager.status("vaulted")).toBe("unreachable");
		await manager.env("vaulted");
		expect(manager.status("vaulted")).toBe("connected");
	});

	it("a lost connection closes the dead session, so the next call logs in again", async () => {
		const { manager, cleanups } = await rig();
		await manager.env("vaulted");
		manager.reportError("vaulted", lost());
		expect(opened[0]?.closed).toBe(1);
		expect(cleanups.n).toBe(1);
		await manager.env("vaulted");
		expect(opened).toHaveLength(2);
	});

	it("an expired session is closed completely (connection and the vault loader's files) before the next login", async () => {
		const { manager, cleanups, setTtl } = await rig();
		setTtl(-1);
		await manager.env("vaulted");
		setTtl(60_000);
		await manager.env("vaulted");
		expect(opened).toHaveLength(2);
		expect(opened[0]?.closed).toBe(1);
		expect(cleanups.n).toBe(1);
	});
});

describe("a vault host on an unsupported platform", () => {
	it("asks the host with the identity's ssh wrapper before the loader's cleanup deletes it", async () => {
		const dataDir = await tempDir("jeffi-priv-unsupported-");
		dirs.push(dataDir);
		mkdirSync(join(dataDir, "ssh"), { recursive: true });
		const trust = trustedAt(dataDir, "10.0.0.9");
		const wrapper = join(dataDir, "ssh-wrapper");
		writeFileSync(wrapper, "#!/bin/sh\necho 'Linux OpenWrt 5.15 mips GNU/Linux'\n");
		chmodSync(wrapper, 0o755);
		const manager = new HostManager({
			hosts: [{ name: "router", host: "10.0.0.9", user: "ops", tier: "lab", tags: [], vaultIdentity: "item-1" }],
			dataDir,
			trust,
			privileged: async () => ({ ssh: wrapper, expiresAt: Date.now() + 60_000, close: () => rmSync(wrapper, { force: true }) }),
		});
		vi.mocked(connectSsh).mockRejectedValueOnce(new Error("Unsupported remote architecture: mips"));
		const error = await manager.env("router").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(HostUnavailableError);
		expect((error as Error).message).toContain("unsupported platform: Linux OpenWrt 5.15 mips GNU/Linux");
		expect(existsSync(wrapper)).toBe(false); // and the cleanup still ran
	});
});

describe("adding and scanning a host", () => {
	const LINE = "x ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEJhZGtleWJhZGtleWJhZGtleWJhZGtleWJhZGtleWJhZGs";
	async function stored() {
		const dataDir = await tempDir("jeffi-priv-add-");
		dirs.push(dataDir);
		const db = SettingsDb.open(dataDir);
		const store = new HostStore(db.db);
		const scanner = vi.fn(async () => ({ lines: [LINE], fingerprints: ["SHA256:fake"] }));
		const manager = new HostManager({ hosts: [{ name: "web", host: "10.0.0.5", tier: "lab", tags: [] }], dataDir, store, scanner, trust: new TrustStore(db.db) });
		return { manager, store, scanner, close: () => db.close() };
	}

	it("scan and accept use the manager's scanner, like scanNew", async () => {
		const { manager, scanner, close } = await stored();
		expect(await manager.scan("web")).toEqual({ fingerprints: ["SHA256:fake"] });
		await manager.scanNew({ name: "db", host: "10.0.0.6", tier: "lab", tags: [] });
		expect(scanner).toHaveBeenCalledTimes(2);
		manager.close();
		close();
	});

	it("a host whose key cannot be trusted is not left in the database", async () => {
		const { manager, store, close } = await stored();
		// A directory where known_hosts goes: the generated file cannot be put in place.
		rmSync(manager.knownHostsFile, { force: true });
		mkdirSync(manager.knownHostsFile);
		await expect(manager.add({ name: "db", host: "10.0.0.6", tier: "lab", tags: [] }, [LINE])).rejects.toThrow();
		expect(store.get("db")).toBeUndefined();
		expect(manager.get("db")).toBeUndefined();
		manager.close();
		close();
	});
});

describe("host_vault_items", () => {
	it("shows a vault that cannot list as an error, not as an empty list", async () => {
		const { handleHostsFrame } = await import("../src/api/hosts-api.ts");
		const vault = (list: () => Promise<unknown[]>) => ({ vault: { service: { unlocked: true, list } } }) as never;
		await expect(handleHostsFrame(vault(async () => Promise.reject(new Error("bw: session expired"))), { type: "host_vault_items" } as never)).rejects.toThrow("session expired");
		await expect(handleHostsFrame(vault(async () => []), { type: "host_vault_items" } as never)).resolves.toEqual({ state: "unlocked", items: [] });
	});
});
