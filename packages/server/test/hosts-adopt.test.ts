/**
 * A machine approved on a first-contact card becomes a stored host (source `owner-chat`, "approved in chat"): hosts/adopt.ts
 * decides the record, the host manager writes it. Covers the record (name, tier, identity), adoption at approval and at boot
 * (idempotent), editing and removing like any host, and the "Trusted host keys" list not repeating the machine.
 */
import { RemoteError } from "@earendil-works/pi-env";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGuard } from "../src/guard/index.ts";
import { defaultPolicyDoc } from "../src/guard/policy.ts";
import { validatePolicy } from "../src/guard/policy-doc.ts";
import { policyAction } from "../src/guard/match.ts";
import { hostVaultItems } from "../src/api/hosts-api.ts";
import { adoptedName, adoptionRecord, identityOf } from "../src/hosts/adopt.ts";
import { HostManager } from "../src/hosts/manager.ts";
import { HostStore } from "../src/hosts/store.ts";
import { TrustStore, type TargetLogin } from "../src/hosts/trust.ts";
import { SettingsDb } from "../src/store/db.ts";
import { policyWithDefaultLabels } from "./policy-labels-fixture.ts";
import { removeDir, tempDir } from "./helpers.ts";

const KEY_LINE = "x ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEJhZGtleWJhZGtleWJhZGtleWJhZGtleWJhZGtleWJhZGs";
const dirs: string[] = [];
const dbs: SettingsDb[] = [];
afterEach(async () => {
	for (const db of dbs.splice(0)) db.close();
	for (const d of dirs.splice(0)) await removeDir(d);
});

const login = (extra: Partial<TargetLogin> = {}): TargetLogin => ({ user: "ops", address: "10.0.0.7", port: 2222, credential: "agent-key", label: "Jeffi's own SSH key", updatedAt: 1, ...extra });

/** A manager over a data dir (the agent key files exist, so nothing spawns ssh-keygen) with the trust cache and hosts store of one database. */
async function rig(dir?: string) {
	const dataDir = dir ?? (await tempDir("jeffi-adopt-"));
	if (dir === undefined) dirs.push(dataDir);
	mkdirSync(join(dataDir, "ssh"), { recursive: true });
	writeFileSync(join(dataDir, "ssh", "id_ed25519"), "k");
	writeFileSync(join(dataDir, "ssh", "id_ed25519.pub"), "ssh-ed25519 AAAA jeffi");
	const db = SettingsDb.open(dataDir);
	dbs.push(db);
	const trust = new TrustStore(db.db);
	const store = new HostStore(db.db);
	const logs: string[] = [];
	const manager = () => new HostManager({ hosts: [], dataDir, store, trust, log: (l) => logs.push(l), envFactory: () => Promise.reject(new Error("offline")) });
	return { dataDir, trust, store, logs, manager };
}

const remember = (trust: TrustStore, l: TargetLogin) => {
	trust.putKey(l.address, l.port, [KEY_LINE], ["SHA256:x"]);
	trust.putLogin(l);
};

describe("the stored record", () => {
	it("names the machine by its address, and by port when it is not 22; IPv6 loses its colons; a taken name is numbered", () => {
		const none = () => false;
		expect(adoptedName("10.0.0.7", 22, none)).toBe("10.0.0.7");
		expect(adoptedName("web-1.example.com", 2222, none)).toBe("web-1.example.com-2222");
		expect(adoptedName("2001:db8::5", 22, none)).toBe("2001-db8-5");
		const taken = new Set(["10.0.0.7", "10.0.0.7-2"]);
		expect(adoptedName("10.0.0.7", 22, (n) => taken.has(n))).toBe("10.0.0.7-3");
		expect(adoptedName("a".repeat(100), 22, none)).toHaveLength(56);
	});

	it("the identity is the vault item's id (stable), whatever its name is; the name is only for display", () => {
		expect(identityOf({ credential: "agent-key" })).toBe("none");
		expect(identityOf({ credential: "vault-key:6f1c2a" })).toBe("vault:6f1c2a");
		expect(identityOf({ credential: "vault-password:p1" })).toBe("vault-password:p1");
	});

	it("the tier is the card's, and an unclassified target stays unclassified", () => {
		expect(adoptionRecord(login(), "unclassified", "n").tier).toBe("unclassified");
		expect(adoptionRecord(login(), "lab", "n")).toMatchObject({ tier: "lab", source: "owner-chat", user: "ops", port: 2222 });
	});

	it("is refused by the database with a tier it does not know", async () => {
		const dir = await tempDir("jeffi-adopt-tier-");
		dirs.push(dir);
		const db = SettingsDb.open(dir);
		dbs.push(db);
		expect(() => db.db.prepare("INSERT INTO hosts (name, address, tier, identity, source, created_at, updated_at) VALUES ('y', '10.0.0.3', 'bogus', 'none', 'owner-ui', 1, 1)").run()).toThrow(/CHECK/);
	});
});

describe("adoption", () => {
	it("an approved target is a stored host with the confirmed key's login; the login row and the trusted-keys line go away", async () => {
		const { trust, store, manager } = await rig();
		const l = login({ credential: "vault-key:k1", label: 'vault SSH key "home key"' });
		remember(trust, l);
		const hosts = manager();
		// The constructor adopted it already (an earlier install); a fresh approval goes through the same method.
		expect(hosts.list()).toEqual([expect.objectContaining({ name: "10.0.0.7-2222", provenance: "owner-chat", tier: "unclassified", user: "ops", identity: "vault:k1" })]);
		expect(store.get("10.0.0.7-2222")).toMatchObject({ source: "owner-chat", identity: "vault:k1" });
		expect(trust.logins()).toEqual([]);
		expect(hosts.trustCache().keys).toEqual([]);
		expect(hosts.adoptTarget(l)).toBeUndefined();
	});

	it("a login approved while running is adopted with the card's tier", async () => {
		const { trust, manager } = await rig();
		const hosts = manager();
		expect(hosts.list()).toEqual([]);
		remember(trust, login());
		expect(hosts.adoptTarget(login(), "staging")).toMatchObject({ name: "10.0.0.7-2222", tier: "staging", provenance: "owner-chat" });
		expect(hosts.resolve("ops@10.0.0.7:2222")).toMatchObject({ kind: "host" });
	});

	it("needs a trusted key, and does nothing twice", async () => {
		const { trust, manager } = await rig();
		const hosts = manager();
		expect(hosts.adoptTarget(login())).toBeUndefined();
		remember(trust, login());
		expect(hosts.adoptTarget(login())).toBeDefined();
		expect(hosts.adoptTarget(login())).toBeUndefined();
		expect(hosts.list()).toHaveLength(1);
	});

	it("at boot: every remembered login without a host is adopted once, and logged; a second boot changes nothing", async () => {
		const { dataDir, trust, store, logs, manager } = await rig();
		remember(trust, login());
		remember(trust, login({ user: "deploy" }));
		remember(trust, login({ address: "10.0.0.8", port: 22, credential: "vault-password:p1", label: 'vault password "box"' }));
		manager();
		expect(store.list().map((h) => [h.name, h.user, h.identity, h.source]).sort()).toEqual([
			["10.0.0.7-2222", "deploy", "none", "owner-chat"],
			["10.0.0.7-2222-2", "ops", "none", "owner-chat"],
			["10.0.0.8", "ops", "vault-password:p1", "owner-chat"],
		]);
		expect(logs.filter((l) => /approved in chat earlier/.test(l))).toHaveLength(3);
		expect(trust.logins()).toEqual([]);
		logs.length = 0;
		manager();
		expect(store.list()).toHaveLength(3);
		expect(logs).toEqual([]);
		void dataDir;
	});

	it("an owner's own host at the address keeps its say over other users; a machine approved in chat may be approved for another user", async () => {
		const { trust, manager } = await rig();
		remember(trust, login());
		const hosts = manager();
		expect(hosts.resolve("deploy@10.0.0.7:2222")).toMatchObject({ kind: "target", keyTrusted: true });
		remember(trust, login({ user: "deploy" }));
		expect(hosts.adoptTarget(login({ user: "deploy" }))).toMatchObject({ user: "deploy" });
		expect(hosts.list().map((h) => h.user).sort()).toEqual(["deploy", "ops"]);
		await hosts.edit("10.0.0.7-2222", { notes: "owner's now" });
		await hosts.edit("10.0.0.7-2222", { tier: "lab" });
		expect(hosts.resolve("deploy@10.0.0.7:2222")).toMatchObject({ kind: "host", config: { user: "deploy" } });
	});
});

describe("editing and removing an approved host", () => {
	it("is edited, re-tiered and removed like any host, and nothing of it is left under the trusted keys", async () => {
		const { trust, store, manager } = await rig();
		remember(trust, login());
		const hosts = manager();
		const name = "10.0.0.7-2222";
		expect(hosts.record(name)).toBeDefined();
		await hosts.edit(name, { tier: "lab", notes: "build box", identity: "vault:key one", user: "root" });
		expect(store.get(name)).toMatchObject({ tier: "lab", notes: "build box", identity: "vault:key one", user: "root", source: "owner-chat" });
		await hosts.edit(name, { tier: "staging" });
		expect(hosts.list()[0]).toMatchObject({ tier: "staging", provenance: "owner-chat" });
		await hosts.remove(name);
		expect(store.list()).toEqual([]);
		expect(trust.keys()).toEqual([]);
		expect(trust.logins()).toEqual([]);
		expect(hosts.trustCache()).toEqual({ keys: [], logins: [] });
		expect(hosts.resolve("ops@10.0.0.7:2222")).toMatchObject({ kind: "target", keyTrusted: false });
	});

	it("a password login keeps its identity through an edit that does not touch it", async () => {
		const { trust, store, manager } = await rig();
		remember(trust, login({ credential: "vault-password:p1", label: 'vault password "box"' }));
		const hosts = manager();
		await hosts.edit("10.0.0.7-2222", { tier: "lab" });
		expect(store.get("10.0.0.7-2222")).toMatchObject({ identity: "vault-password:p1", tier: "lab" });
		expect(hosts.get("10.0.0.7-2222")).toMatchObject({ vaultPassword: "p1" });
		expect(hosts.get("10.0.0.7-2222")?.identityFile).toBeUndefined();
	});
});

describe("fix round: an unclassified machine stays unclassified", () => {
	it("is stored and listed as unclassified; a policy that loosens prod or allows tiers:[prod] does not apply to it", async () => {
		const { trust, store, manager } = await rig();
		remember(trust, login());
		const hosts = manager();
		expect(store.list()[0]).toMatchObject({ tier: "unclassified", source: "owner-chat" });
		const config = hosts.get("10.0.0.7-2222")!;
		expect(config.tier).toBe("unclassified");
		expect(hosts.list()[0]!.tier).toBe("unclassified");
		const ref = { name: config.name, tier: config.tier, tags: config.tags, address: config.host };
		// prod loosened below staging and lab: the strictest cell still decides.
		const loose = validatePolicy({ ...defaultPolicyDoc(), interactive: { ...defaultPolicyDoc().interactive, write: { prod: "allow", staging: "ask", lab: "ask" } } });
		expect(policyAction(loose, "write", "interactive", { name: "p", tier: "prod", tags: [] })).toBe("allow");
		expect(policyAction(loose, "write", "interactive", ref)).toBe("ask");
		// a tier-scoped allow rule for prod does not reach it; a tier-scoped deny rule does.
		const dir = await tempDir("jeffi-adopt-guard-");
		dirs.push(dir);
		const guard = createGuard({
			auditDir: join(dir, "audit"),
			dataDir: dir,
			policy: policyWithDefaultLabels({ ...defaultPolicyDoc(), commands: { allow: [{ argv: ["systemctl", "restart", "*"], tiers: ["prod"] }], deny: [{ argv: ["reboot"], tiers: ["staging"] }] } }),
		});
		const call = (command: string) => guard.evaluate({ tool: "bash", arguments: { command }, host: ref, origin: "interactive", conversationId: "c", callId: "k" }).action;
		expect(call("systemctl restart nginx")).toBe("ask");
		expect(call("reboot")).toBe("deny");
	});

	it("survives a restart and a save that does not touch the tier; the owner's pick replaces it", async () => {
		const { trust, store, manager } = await rig();
		remember(trust, login());
		const hosts = manager();
		await hosts.edit("10.0.0.7-2222", { notes: "build box" });
		expect(store.get("10.0.0.7-2222")?.tier).toBe("unclassified");
		expect(manager().get("10.0.0.7-2222")?.tier).toBe("unclassified");
		await hosts.edit("10.0.0.7-2222", { tier: "prod" });
		expect(manager().get("10.0.0.7-2222")?.tier).toBe("prod");
	});
});

describe("fix round: the vault item's id is the identity, and a bad row never stops the start", () => {
	it("two items with the same name, a name with a newline or leading space: each machine keeps its own item's id", async () => {
		const { trust, store, manager } = await rig();
		remember(trust, login({ credential: "vault-key:id-one", label: 'vault SSH key "same name"' }));
		remember(trust, login({ user: "deploy", credential: "vault-key:id-two", label: 'vault SSH key "same name"' }));
		remember(trust, login({ user: "root", credential: "vault-password:id-three", label: 'vault password "\\n  odd"' }));
		manager();
		expect(store.list().map((h) => [h.user, h.identity]).sort()).toEqual([
			["deploy", "vault:id-two"],
			["ops", "vault:id-one"],
			["root", "vault-password:id-three"],
		]);
	});

	it("a login that cannot become a host is logged without its values; the others are adopted and the boot goes on", async () => {
		const { trust, store, logs, manager } = await rig();
		remember(trust, login({ user: "bad user!" }));
		remember(trust, login({ user: "deploy" }));
		expect(() => manager()).not.toThrow();
		expect(store.list().map((h) => h.user)).toEqual(["deploy"]);
		const notice = logs.find((l) => /could not be added/.test(l))!;
		expect(notice).toContain("10.0.0.7:2222");
		expect(notice).toContain("user");
		expect(notice).not.toContain("bad user!");
		expect(trust.logins().map((l) => l.user)).toEqual(["bad user!"]);
	});
});

describe("fix round: adoption is atomic and idempotent", () => {
	it("a failure after the host row was written leaves neither the row nor a missing login", async () => {
		const { trust, store, manager } = await rig();
		const hosts = manager();
		remember(trust, login());
		const forget = vi.spyOn(trust, "forgetLogin").mockImplementation(() => {
			throw new Error("disk full");
		});
		expect(() => hosts.adoptTarget(login())).toThrow("disk full");
		forget.mockRestore();
		expect(store.list()).toEqual([]);
		expect(trust.logins()).toHaveLength(1);
		expect(hosts.adoptTarget(login())).toMatchObject({ name: "10.0.0.7-2222" });
		expect(trust.logins()).toEqual([]);
	});

	it("two daemons on one data dir: the second adopts nothing new, sees the host, and leaves one row", async () => {
		const { trust, store, manager } = await rig();
		const first = manager();
		const second = manager();
		remember(trust, login());
		expect(first.adoptTarget(login())).toBeDefined();
		remember(trust, login());
		expect(second.adoptTarget(login())).toBeUndefined();
		expect(store.list()).toHaveLength(1);
		expect(trust.logins()).toEqual([]);
		expect(second.get("10.0.0.7-2222")).toBeDefined();
	});

	it("a second card for a target approved meanwhile cleans its login row and adds no second host", async () => {
		const { trust, store, manager } = await rig();
		const hosts = manager();
		remember(trust, login());
		hosts.adoptTarget(login());
		trust.putLogin(login({ credential: "vault-key:k9", label: "later card" }));
		expect(hosts.adoptTarget(login())).toBeUndefined();
		expect(trust.logins()).toEqual([]);
		expect(store.list()).toHaveLength(1);
		expect(store.list()[0]!.identity).toBe("none");
	});

	it("removing the host forgets every key and login row of its address:port, so nothing comes back at the next start", async () => {
		const { trust, store, manager } = await rig();
		store.insert({ ...adoptionRecord(login(), "prod", "box"), name: "box", source: "owner-ui" });
		trust.putKey("10.0.0.7", 2222, [KEY_LINE], ["SHA256:x"]);
		trust.putLogin(login({ user: "deploy" }));
		trust.putLogin(login({ user: "root" }));
		const hosts = manager();
		expect(hosts.list().map((h) => h.name)).toEqual(["box"]);
		await hosts.remove("box");
		expect(trust.logins()).toEqual([]);
		expect(trust.keys()).toEqual([]);
		expect(manager().list()).toEqual([]);
		expect(store.list()).toEqual([]);
	});

	it("keeps the verified connection: the first command after approval opens no second one", async () => {
		const dataDir = await tempDir("jeffi-adopt-conn-");
		dirs.push(dataDir);
		mkdirSync(join(dataDir, "ssh"), { recursive: true });
		writeFileSync(join(dataDir, "ssh", "id_ed25519"), "k");
		writeFileSync(join(dataDir, "ssh", "id_ed25519.pub"), "ssh-ed25519 AAAA jeffi");
		const db = SettingsDb.open(dataDir);
		dbs.push(db);
		const trust = new TrustStore(db.db);
		let opened = 0;
		const hosts = new HostManager({ hosts: [], dataDir, store: new HostStore(db.db), trust, log: () => undefined, envFactory: () => (opened++, Promise.resolve({} as never)) });
		const target = { user: "ops", address: "10.0.0.7", port: 2222, canonical: "ops@10.0.0.7:2222" };
		trust.putKey("10.0.0.7", 2222, [KEY_LINE], ["SHA256:x"]);
		expect(await hosts.firstLogin(target, [{ id: "agent-key", label: "Jeffi's own SSH key" }], () => false)).toMatchObject({ ok: { id: "agent-key" } });
		expect(opened).toBe(1);
		hosts.adoptTarget(target);
		await hosts.env("10.0.0.7-2222");
		expect(opened).toBe(1);
		expect(hosts.status("10.0.0.7-2222")).toBe("connected");
	});
});

describe("the host editor's vault pickers", () => {
	it("lists SSH keys and only the logins that have a password", () => {
		const item = (id: string, kind: string, fields: string[]) => ({ id, name: id, folder: "jeffi", kind, fields });
		expect(hostVaultItems([item("k", "ssh-key", []), item("pw", "login", ["username", "password"]), item("passkey", "login", ["username"]), item("note", "note", [])]).map((i) => [i.id, i.kind])).toEqual([
			["k", "key"],
			["pw", "password"],
		]);
	});
});

describe("status reports", () => {
	it("a tool addressing an adopted host as user@address:port updates that host's badge", async () => {
		const { dataDir, store, trust } = await rig();
		// Without an envFactory, like the daemon: status reports are live.
		const hosts = new HostManager({ hosts: [], dataDir, store, trust, log: () => undefined });
		remember(trust, login());
		hosts.adoptTarget(login());
		hosts.reportError("ops@10.0.0.7:2222", new RemoteError({ code: "unknown", message: "connection lost", lost: true }));
		expect(hosts.list()[0]?.status).toBe("unreachable");
	});
});
