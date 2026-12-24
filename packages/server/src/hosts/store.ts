/**
 * The host inventory's one home: the `hosts` table of the server's settings database `<data>/jeffi.sqlite` (src/store/db.ts:
 * one file, versioned migrations, not pi-durable's agent.sqlite). The gate and the UI read it synchronously,
 * before the Harness opens.
 *
 * Who writes it: the owner, through Settings → Hosts (`owner-ui`), and the owner's yes on a first-contact card (`owner-chat`,
 * "approved in chat": src/hosts/adopt.ts). It is the owner's list (names, tiers, who logs in), not a copy of an
 * inventory: the agent reaches other machines by `user@address[:port]`, and a machine it was approved for joins the list.
 * Rows with source `mcp:...` came from an inventory server.
 * The agent's own tools cannot reach it: the guard read- and write-protects jeffi.sqlite (and the whole data dir is
 * write-protected).
 *
 * Identity: `none` logs in with the server's own SSH key (`<data>/ssh/id_ed25519`, created on first start, its public key
 * shown in Settings → Hosts), `vault:<item>` with that vault SSH-key item (every call privileged). A vault host may also
 * read with the server's own key (`agentKeyReads`, the two-tier split: reads as `user`, approved writes as `privilegedUser`).
 *
 * Host keys are not stored here: every trusted key (owner's hosts and direct targets alike) lives in the trust cache's
 * `trusted_keys` table, by address:port (src/hosts/trust.ts); `<data>/ssh/known_hosts` is generated from it (src/hosts/key-trust.ts).
 *
 * There is no hosts config file: the database below is the only home of the inventory.
 */
import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { canonicalAddress, type HostInfo, type HostTier, parseHostIdentity, type TargetTier } from "@jeffi/shared/protocol";
import type { HostConfig } from "../config/index.ts";
import { SettingsDb, transaction } from "../store/db.ts";
import { pathExists } from "../store/exists.ts";
import type { TrustStore } from "./trust.ts";
import { firstLine } from "../first-line.ts";

export const TIERS: readonly HostTier[] = ["prod", "staging", "lab"];
export const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
export const HOST_USER = /^[a-z_][a-z0-9_.-]{0,31}$/i;
/** `owner-ui` (Settings → Hosts); `owner-chat` (approved on a first-contact card); `code` (hosts built in code, tests); `mcp:<server>:<record id>` came from an inventory server. */
export const SOURCE = /^(owner-ui|owner-chat|code|mcp:[A-Za-z0-9_-]{1,64}:[^\s]{1,200})$/;

/** One stored host. */
export interface HostRecord {
	name: string;
	address: string;
	port: number;
	user?: string;
	/** `unclassified`: a machine approved in chat, judged as the strictest tier until the owner picks one. */
	tier: TargetTier;
	/** `none` (the server's own key), `vault:<SSH-key item>` or `vault-password:<login item>` (its password logs in). */
	identity: string;
	/** Remote user for the vault identity (default `user`). */
	privilegedUser?: string;
	/** A vault host whose reads use the server's own key (two-tier split). */
	agentKeyReads: boolean;
	cwd?: string;
	tags: string[];
	notes?: string;
	/** Provenance: see SOURCE. */
	source: string;
	createdAt: number;
	updatedAt: number;
}

type Row = {
	name: string;
	address: string;
	port: number;
	user: string | null;
	tier: string;
	identity: string;
	privileged_user: string | null;
	agent_key_reads: number;
	cwd: string | null;
	tags: string;
	notes: string | null;
	source: string;
	created_at: number;
	updated_at: number;
};

const jsonList = (text: string): string[] => {
	try {
		const value = JSON.parse(text) as unknown;
		return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
	} catch {
		return [];
	}
};

function fromRow(row: Row): HostRecord {
	return {
		name: row.name,
		address: row.address,
		port: row.port,
		tier: row.tier as TargetTier,
		identity: row.identity,
		agentKeyReads: row.agent_key_reads === 1,
		tags: jsonList(row.tags),
		source: row.source,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		...(row.user === null ? {} : { user: row.user }),
		...(row.privileged_user === null ? {} : { privilegedUser: row.privileged_user }),
		...(row.cwd === null ? {} : { cwd: row.cwd }),
		...(row.notes === null ? {} : { notes: row.notes }),
	};
}

/** Problems with a record (written for the owner / the model); empty when it can be stored. */
export function validateRecord(r: Pick<HostRecord, "name" | "address" | "port" | "tier" | "identity" | "source"> & { user?: string; privilegedUser?: string }): string[] {
	const problems: string[] = [];
	if (!HOST_NAME.test(r.name)) problems.push("name: letters, digits, '.', '_' or '-' (at most 63)");
	const address = canonicalAddress(r.address ?? "");
	if (!address.ok) problems.push(`address: ${address.problem}`);
	if (!Number.isInteger(r.port) || r.port < 1 || r.port > 65535) problems.push("port: 1-65535");
	if (r.user !== undefined && !HOST_USER.test(r.user)) problems.push("user: the remote login name");
	if (r.privilegedUser !== undefined && !HOST_USER.test(r.privilegedUser)) problems.push("privileged user: a remote login name");
	if (r.tier !== "unclassified" && !TIERS.includes(r.tier)) problems.push("tier: prod, staging or lab");
	const identity = parseHostIdentity(r.identity);
	if (r.identity !== "none" && (identity.kind === "none" || !/^\S.{0,199}$/.test(identity.item))) problems.push("identity: none, vault:<item> or vault-password:<item>");
	if (!SOURCE.test(r.source)) problems.push('source: "owner-ui", "owner-chat", "code" or "mcp:<server>:<id>"');
	return problems;
}

export class HostStoreError extends Error {
	override name = "HostStoreError";
}

/** The canonical form of a stored address (validateRecord already proved it is one). */
function canonical(address: string): string {
	const a = canonicalAddress(address);
	if (!a.ok) throw new HostStoreError(`address: ${a.problem}`);
	return a.address;
}

export class HostStore {
	readonly #handle: SettingsDb | undefined;
	readonly #db: DatabaseSync;

	/** A data dir (opens the shared `<data>/jeffi.sqlite`) or an already open connection (shared with the settings store). */
	constructor(source: string | DatabaseSync) {
		const attached = SettingsDb.attach(source);
		this.#handle = attached.handle;
		this.#db = attached.db;
	}

	list(): HostRecord[] {
		return (this.#db.prepare("SELECT * FROM hosts ORDER BY created_at, name").all() as unknown as Row[]).map(fromRow);
	}

	/** The hosts stored at a canonical address:port, read from the database. */
	at(address: string, port: number): HostRecord[] {
		return (this.#db.prepare("SELECT * FROM hosts WHERE address = ? AND port = ? ORDER BY created_at, name").all(address, port) as unknown as Row[]).map(fromRow);
	}

	/** Run `fn` in one write transaction on the database this store reads (joins an open one). */
	transaction<T>(fn: () => T): T {
		return transaction(this.#db, fn);
	}

	get(name: string): HostRecord | undefined {
		const row = this.#db.prepare("SELECT * FROM hosts WHERE name = ?").get(name) as unknown as Row | undefined;
		return row === undefined ? undefined : fromRow(row);
	}

	insert(record: HostRecord): void {
		const problems = validateRecord(record);
		if (problems.length > 0) throw new HostStoreError(problems.join("; "));
		if (this.get(record.name) !== undefined) throw new HostStoreError(`a host named "${record.name}" is already in the inventory`);
		const address = canonical(record.address);
		this.#db
			.prepare(
				"INSERT INTO hosts (name, address, port, user, tier, identity, privileged_user, agent_key_reads, cwd, tags, notes, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				record.name,
				address,
				record.port,
				record.user ?? null,
				record.tier,
				record.identity,
				record.privilegedUser ?? null,
				record.agentKeyReads ? 1 : 0,
				record.cwd ?? null,
				JSON.stringify(record.tags),
				record.notes ?? null,
				record.source,
				record.createdAt,
				record.updatedAt,
			);
	}

	/** Replace a stored host (same name); `updatedAt` is set here. */
	update(record: HostRecord, now: number = Date.now()): HostRecord {
		const problems = validateRecord(record);
		if (problems.length > 0) throw new HostStoreError(problems.join("; "));
		const next = { ...record, address: canonical(record.address), updatedAt: now };
		const changed = this.#db
			.prepare(
				"UPDATE hosts SET address = ?, port = ?, user = ?, tier = ?, identity = ?, privileged_user = ?, agent_key_reads = ?, cwd = ?, tags = ?, notes = ?, source = ?, updated_at = ? WHERE name = ?",
			)
			.run(
				next.address,
				next.port,
				next.user ?? null,
				next.tier,
				next.identity,
				next.privilegedUser ?? null,
				next.agentKeyReads ? 1 : 0,
				next.cwd ?? null,
				JSON.stringify(next.tags),
				next.notes ?? null,
				next.source,
				next.updatedAt,
				next.name,
			);
		if (Number(changed.changes) === 0) throw new HostStoreError(`there is no host "${record.name}"`);
		return next;
	}

	delete(name: string): boolean {
		return Number(this.#db.prepare("DELETE FROM hosts WHERE name = ?").run(name).changes) > 0;
	}

	/** Closes the connection this store opened itself; an injected connection is closed by its owner. */
	close(): void {
		this.#handle?.close();
	}
}

// ---------------------------------------------------------------- the server's own SSH key

export function agentKeyPath(dataDir: string): string {
	return join(dataDir, "ssh", "id_ed25519");
}

const KEYGEN_TIMEOUT_MS = 20_000;
const execFileAsync = promisify(execFile);
const keyJobs = new Map<string, Promise<{ path: string; publicKey?: string; error?: string }>>();

/**
 * Create the server's own SSH key on first use (asynchronously: `ssh-keygen` is bounded by a timeout and never blocks the daemon);
 * its public key line, or why there is none. Every user of the key awaits this before it runs `ssh`: callers share one
 * promise per key, and a made key stays cached (a failure is dropped so the next call tries again).
 */
export function ensureAgentKey(dataDir: string): Promise<{ path: string; publicKey?: string; error?: string }> {
	const path = agentKeyPath(dataDir);
	let job = keyJobs.get(path);
	if (job === undefined) {
		job = makeAgentKey(dataDir, path).then((key) => {
			if (key.error !== undefined) keyJobs.delete(path);
			return key;
		});
		keyJobs.set(path, job);
	}
	return job;
}

/**
 * A host that logs in with the server's own key waits for it to exist before `ssh` runs (first boot: `ssh-keygen` may still be
 * running); any other identity file is not ours to make. Throws why when the key cannot exist.
 */
export async function agentKeyReady(dataDir: string, identityFile: string | undefined): Promise<void> {
	if (identityFile !== agentKeyPath(dataDir)) return;
	const { error } = await ensureAgentKey(dataDir);
	if (error !== undefined) throw new Error(error);
}

async function makeAgentKey(dataDir: string, path: string): Promise<{ path: string; publicKey?: string; error?: string }> {
	try {
		await mkdir(join(dataDir, "ssh"), { recursive: true, mode: 0o700 });
		if (!(await pathExists(path))) {
			try {
				await execFileAsync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "jeffi", "-f", path], { timeout: KEYGEN_TIMEOUT_MS });
			} catch (error) {
				return { path, error: `cannot create Jeffi's SSH key (${firstLine((error as Error).message)})` };
			}
		}
		try {
			return { path, publicKey: (await readFile(`${path}.pub`, "utf8")).trim() };
		} catch {
			return { path, error: `Jeffi's SSH key ${path} has no .pub file next to it` };
		}
	} catch (error) {
		return { path, error: `cannot create Jeffi's SSH key (${firstLine((error as Error).message)})` };
	}
}

// ---------------------------------------------------------------- record <-> HostConfig

/** The runtime view of a stored host (what the tools and the gate read). */
export function toHostConfig(record: HostRecord, dataDir: string): HostConfig {
	const { kind, item } = parseHostIdentity(record.identity);
	const vault = kind === "vault" ? item : undefined;
	const password = kind === "password" ? item : undefined;
	const agentKey = password === undefined && (vault === undefined || record.agentKeyReads);
	return {
		name: record.name,
		host: record.address,
		tier: record.tier,
		tags: [...record.tags],
		provenance: record.source,
		...(record.port === 22 ? {} : { port: record.port }),
		...(record.user === undefined ? {} : { user: record.user }),
		...(record.cwd === undefined ? {} : { cwd: record.cwd }),
		...(agentKey ? { identityFile: agentKeyPath(dataDir) } : {}),
		...(vault === undefined ? {} : { vaultIdentity: vault }),
		...(password === undefined ? {} : { vaultPassword: password }),
		...(vault !== undefined && record.privilegedUser !== undefined ? { privilegedUser: record.privilegedUser } : {}),
		...(record.notes === undefined ? {} : { description: record.notes }),
	};
}

/** The `identity` column for a config: the server's own key, a vault SSH-key item, or a vault login's password. */
export function configIdentity(config: Pick<HostConfig, "vaultIdentity" | "vaultPassword">): string {
	if (config.vaultIdentity !== undefined) return `vault:${config.vaultIdentity}`;
	return config.vaultPassword === undefined ? "none" : `vault-password:${config.vaultPassword}`;
}

/** A record for a HostConfig built in code (tests); the accepted keys live in the trust cache, not here. */
export function recordFromConfig(config: HostConfig, source: string, now: number = Date.now()): HostRecord {
	return {
		name: config.name,
		address: config.host,
		port: config.port ?? 22,
		tier: config.tier,
		identity: configIdentity(config),
		agentKeyReads: config.vaultIdentity !== undefined && config.identityFile !== undefined,
		tags: [...config.tags],
		source,
		createdAt: now,
		updatedAt: now,
		...(config.user === undefined ? {} : { user: config.user }),
		...(config.vaultIdentity !== undefined && config.privilegedUser !== undefined ? { privilegedUser: config.privilegedUser } : {}),
		...(config.cwd === undefined ? {} : { cwd: config.cwd }),
		...(config.description === undefined ? {} : { notes: config.description }),
	};
}

/** What the owner may change on a stored host (Settings → Hosts). The name is fixed. */
export interface HostEdit {
	address?: string;
	port?: number;
	user?: string | null;
	tier?: TargetTier;
	identity?: string;
	privilegedUser?: string | null;
	agentKeyReads?: boolean;
	notes?: string | null;
	cwd?: string | null;
}

/** The record with the owner's change applied (blank text clears an optional field; a non-vault identity has no privileged user). */
export function applyHostEdit(record: HostRecord, change: HostEdit): HostRecord {
	const next: HostRecord = { ...record };
	if (change.address !== undefined) next.address = change.address.trim();
	if (change.port !== undefined) next.port = change.port;
	if (change.user !== undefined) {
		if (change.user === null || change.user.trim() === "") delete next.user;
		else next.user = change.user.trim();
	}
	if (change.tier !== undefined) next.tier = change.tier;
	if (change.identity !== undefined) next.identity = change.identity.trim();
	if (change.privilegedUser !== undefined) {
		if (change.privilegedUser === null || change.privilegedUser.trim() === "") delete next.privilegedUser;
		else next.privilegedUser = change.privilegedUser.trim();
	}
	if (change.agentKeyReads !== undefined) next.agentKeyReads = change.agentKeyReads;
	if (change.notes !== undefined) {
		if (change.notes === null || change.notes.trim() === "") delete next.notes;
		else next.notes = change.notes.trim();
	}
	if (change.cwd !== undefined) {
		if (change.cwd === null || change.cwd.trim() === "") delete next.cwd;
		else next.cwd = change.cwd.trim();
	}
	if (parseHostIdentity(next.identity).kind !== "vault") {
		delete next.privilegedUser;
		next.agentKeyReads = false;
	}
	return next;
}

/** The inventory fields of a host in the UI list (src/api/hosts-api.ts), from its config, stored record and trusted key. */
export function hostDetails(config: HostConfig, record: HostRecord | undefined, trust: TrustStore | undefined): Partial<HostInfo> {
	// The trusted key is in the trust cache (by address:port); a stored host always shows its fingerprints (empty until accepted).
	const fingerprints = trust?.key(config.host, config.port ?? 22)?.fingerprints ?? (record === undefined ? undefined : []);
	return {
		address: config.host,
		port: config.port ?? 22,
		...(config.user === undefined ? {} : { user: config.user }),
		identity: configIdentity(config),
		...(config.privilegedUser === undefined ? {} : { privilegedUser: config.privilegedUser }),
		...(config.vaultIdentity !== undefined && config.identityFile !== undefined ? { agentKeyReads: true } : {}),
		...(config.description === undefined ? {} : { notes: config.description }),
		...(config.cwd === undefined ? {} : { cwd: config.cwd }),
		...(fingerprints === undefined ? {} : { fingerprints }),
		...(record === undefined ? {} : { createdAt: record.createdAt, updatedAt: record.updatedAt }),
	};
}
