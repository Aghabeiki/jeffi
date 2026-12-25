/**
 * The owner's hosts (Settings → Hosts) and direct targets (`user@address[:port]`), each with one lazily created pi-env
 * connection. Host keys are checked strictly against the server's own known_hosts file under the data dir. An owner's host
 * whose key is not accepted is `untrusted` until the owner accepts it in the UI. A direct target is usable only once its
 * address:port has a key the owner confirmed on a first-contact card and a credential that worked is remembered (the trust
 * cache, src/hosts/trust.ts); the approval gate runs that first contact (`firstLogin`).
 */
import type { ConnectionChange } from "../diagnostics/events.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
	type Connection,
	isConnectionLost,
	scanHostKey,
	type SshConnectOptions,
	type SshTarget,
} from "@earendil-works/pi-env";
import { type CredentialChoice, type HostInfo, canonicalAddress } from "@jeffi/shared/protocol";
import { type HostConfig, vaultCredential } from "../config/index.ts";
import { adoptLogin, redactedReason } from "./adopt.ts";
import { KeyTrust } from "./key-trust.ts";
import { firstLine } from "../first-line.ts";
import { HostPool, HostUnavailableError, type Slot, takeTarget } from "./pool.ts";
import { resolveArg, unknownHostMessage } from "./resolve.ts";
import { agentKeyPath, applyHostEdit, type HostEdit, hostDetails, type HostRecord, type HostStore, HostStoreError, recordFromConfig, toHostConfig } from "./store.ts";
import { addressKey, type Target, targetKeyAlias } from "./target.ts";
import { normalizeLines, type TargetLogin, type TrustStore } from "./trust.ts";

export type HostStatus = HostInfo["status"];

/** Which SSH identity a connection uses: the server's own key (observer), or the privileged vault key (src/vault). */
export type Identity = "observer" | "privileged";

/** Builds the environment for a host instead of SSH; for tests and local stand-ins. */
export type EnvFactory = (host: HostConfig, identity?: Identity) => ExecutionEnv | Promise<ExecutionEnv>;

/**
 * Logs a host in with its vault credential: a vault SSH key loaded into the server's ssh-agent (an `ssh` wrapper and the public
 * key file), or a vault password (an `ssh` wrapper riding on a password-authenticated master, src/hosts/password.ts;
 * `close` ends it). `target` is the connection the credential is for.
 */
export type PrivilegedProvider = (host: HostConfig, target: SshConnectOptions) => Promise<{ ssh: string; identityFile?: string; expiresAt: number; close?: () => void }>;

/** What a `host` argument names: a host on the owner's list, a direct target, or nothing usable (message for the model). */
export type Resolved =
	| { kind: "host"; config: HostConfig }
	| { kind: "target"; target: Target; config: HostConfig; keyTrusted: boolean; login?: TargetLogin }
	| { kind: "invalid"; message: string };

/** Tests without SSH: whether `credential` would log in to `target` (default: every credential does). */
export type LoginCheck = (target: Target, credential: string) => boolean | Promise<boolean>;

/** A program started by `HostManager.process`. */
export interface HostProcess {
	write(data: string): void;
	closeStdin(): void;
	exited: Promise<number>;
	close(): void;
}


/** Captures the host key a target presents (pi-env `scanHostKey`; tests inject a fake). */
export type HostKeyScanner = (target: SshTarget) => Promise<{ lines: string[]; fingerprints: string[] }>;

export interface HostManagerOptions {
	/** Hosts built in code (tests): seeded into the store when there is one, never mutated. The live list is `configs()`. */
	hosts: HostConfig[];
	dataDir: string;
	envFactory?: EnvFactory;
	/** ssh program; default `ssh`. */
	ssh?: string;
	/** Loads vault identities; without it, privileged connections are refused. */
	privileged?: PrivilegedProvider;
	/** Host-key scanner (default pi-env `scanHostKey`). */
	scanner?: HostKeyScanner;
	/** The hosts database (src/hosts/store.ts); without it (unit tests) changes are not persisted. */
	store?: HostStore;
	/** Boot notes (a host approved in chat earlier that is now on the owner's list). */
	log?: (line: string) => void;
	/** The trust store (src/hosts/trust.ts): the only truth of host keys; `<data>/ssh/known_hosts` is generated from it. */
	trust: TrustStore;
	/** With an envFactory (tests): which credentials log in. */
	loginCheck?: LoginCheck;
	/** Status changes (the diagnostic logs). */
	report?: ((change: ConnectionChange) => void) | undefined;
}

export class HostManager {
	readonly knownHostsFile: string;
	readonly #slots = new Map<string, Slot>();
	readonly #listeners = new Set<() => void>();
	readonly #envFactory: EnvFactory | undefined;
	readonly #ssh: string | undefined;
	readonly #dataDir: string;
	readonly #scanner: HostKeyScanner;
	readonly #store: HostStore | undefined;
	readonly #trust: TrustStore;
	readonly #keys: KeyTrust;
	readonly #loginCheck: LoginCheck | undefined;
	/** Direct targets in use, by canonical user@address:port (never in the inventory array). */
	readonly #targets = new Map<string, Slot>();
	readonly #pool: HostPool;
	#closed = false;
	readonly #report: HostManagerOptions["report"];

	constructor(options: HostManagerOptions) {
		this.#report = options.report;
		const sshDir = join(options.dataDir, "ssh");
		mkdirSync(sshDir, { recursive: true, mode: 0o700 });
		this.knownHostsFile = join(sshDir, "known_hosts");
		this.#envFactory = options.envFactory;
		this.#ssh = options.ssh;
		this.#pool = new HostPool({
			dataDir: options.dataDir,
			envFactory: options.envFactory,
			privileged: options.privileged,
			sshTarget: (config) => this.#target(config),
			closed: () => this.#closed,
			setStatus: (slot, status, lastError, cause) => this.#set(slot, status, lastError, cause),
		});
		this.#dataDir = options.dataDir;
		this.#scanner = options.scanner ?? scanHostKey;
		this.#store = options.store;
		this.#trust = options.trust;
		this.#keys = new KeyTrust(this.knownHostsFile, options.trust);
		this.#loginCheck = options.loginCheck;
		const log = options.log ?? ((line: string) => console.log(`[jeffi] ${line}`));
		// The hosts database is the live inventory: seed the code-built hosts into it, then read the list back from it.
		let initial: HostConfig[];
		if (options.store !== undefined) {
			for (const seed of options.hosts) {
				if (options.store.get(seed.name) !== undefined) continue;
				options.store.insert(recordFromConfig(seed, seed.provenance ?? "code"));
			}
			initial = options.store.list().map((r) => toHostConfig(r, options.dataDir));
		} else {
			initial = options.hosts.map((h) => ({ ...h, tags: [...h.tags] }));
		}
		// known_hosts is derived: generated whole from the trust store, so a line added by hand is dropped here.
		this.#keys.regenerateNow();
		for (const config of initial) {
			const slot: Slot = { config, status: "unknown" };
			if (options.envFactory === undefined && !this.#hasKey(config)) slot.status = "untrusted";
			this.#slots.set(config.name, slot);
		}
		// Machines approved on first-contact cards before they became hosts (src/hosts/adopt.ts): once, idempotent.
		// One bad row never stops the start: it is logged (the problem's field only, never a value) and stays in Trusted host keys.
		for (const login of this.#trust.logins()) {
			try {
				const adopted = this.adoptTarget(login);
				if (adopted !== undefined) log(`hosts: ${adopted.name} (${target(adopted)}), approved in chat earlier, is now on the owner's list`);
			} catch (error) {
				log(`hosts: ${addressKey(login.address, login.port)}, approved in chat earlier, could not be added to the owner's list (${redactedReason(error)}); it stays under Trusted host keys`);
			}
		}
	}

	/** Called on every status change; returns an unsubscribe function. */
	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	names(): string[] {
		return [...this.#slots.keys()];
	}

	/** The live inventory (the owner's hosts, in list order): what tools and the prompt read. */
	configs(): HostConfig[] {
		return [...this.#slots.values()].map((slot) => slot.config);
	}

	/** The server's own SSH key (identity `none`; src/hosts/store.ts). */
	get agentKeyFile(): string {
		return agentKeyPath(this.#dataDir);
	}

	get(name: string): HostConfig | undefined {
		return this.#slots.get(name)?.config;
	}

	status(name: string): HostStatus | undefined {
		return this.#slots.get(name)?.status;
	}

	list(): HostInfo[] {
		return [...this.#slots.values()].map((slot) => ({
			name: slot.config.name,
			target: target(slot.config),
			tier: slot.config.tier,
			tags: [...slot.config.tags],
			status: slot.status,
			...(slot.config.provenance === undefined ? {} : { provenance: slot.config.provenance }),
			...hostDetails(slot.config, this.#store?.get(slot.config.name), this.#trust),
			...(slot.platform === undefined ? {} : { platform: slot.platform }),
			...(slot.lastError === undefined ? {} : { lastError: slot.lastError }),
		}));
	}

	/**
	 * The host's execution environment, connecting on first use. Throws `HostUnavailableError` with a message for the
	 * model when the host is unknown, untrusted, or unreachable.
	 */
	async env(name: string, identity: Identity = "observer"): Promise<ExecutionEnv> {
		if (this.#closed) throw new HostUnavailableError("Jeffi is shutting down");
		return this.#pool.env(this.#slot(name), identity);
	}

	/**
	 * The host's pi-env connection (observer identity), connecting on first use, for programs that run on the host with
	 * plain pipes (a stdio MCP server, see src/mcp). Undefined for hosts built by an `envFactory` (tests).
	 */
	async connection(name: string): Promise<Connection | undefined> {
		await this.env(name);
		return this.#pool.connection(this.#slot(name));
	}

	/** Run a program (argv, no shell) on the host with plain pipes, over the connection of `identity` (see `HostPool.process`). */
	async process(name: string, identity: Identity, argv: readonly string[], output: (text: string) => void): Promise<HostProcess> {
		await this.env(name, identity);
		return this.#pool.process(this.#slot(name), identity, argv, output);
	}

	/** Why a call cannot run on a host already contacted, so that no card is shown for it (src/approvals/prepare-call.ts). */
	refusal(name: string, tool: string, command: string): string | undefined {
		const slot = this.#slots.get(name) ?? this.#targets.get(name);
		return slot === undefined ? undefined : this.#pool.refusal(slot, tool, command);
	}

	/** The host's configured working directory, if any. */
	cwd(name: string): string | undefined {
		return this.#slots.get(name)?.config.cwd;
	}

	/** The slot of an owner's host or a usable direct target; throws HostUnavailableError otherwise. */
	#slot(name: string): Slot {
		const own = this.#slots.get(name);
		if (own !== undefined) return own;
		const resolved = this.resolve(name);
		if (resolved.kind === "invalid") throw new HostUnavailableError(resolved.message);
		if (resolved.kind === "host") return this.#slots.get(resolved.config.name)!;
		if (!resolved.keyTrusted || resolved.login === undefined) {
			throw new HostUnavailableError(`${resolved.target.canonical} is not known yet: the first call to it needs the owner's approval in a chat. Do not retry from here.`);
		}
		let slot = this.#targets.get(resolved.target.canonical);
		if (slot === undefined || slot.config.vaultIdentity !== resolved.config.vaultIdentity || slot.config.vaultPassword !== resolved.config.vaultPassword || slot.config.identityFile !== resolved.config.identityFile) {
			if (slot !== undefined) this.#pool.dropConnections(slot);
			slot = { config: resolved.config, status: "unknown" };
			this.#targets.set(resolved.target.canonical, slot);
		}
		return slot;
	}

	/** What a tool's `host` argument names: a host of the list or a direct target (see `resolveArg`). */
	resolve(arg: string): Resolved {
		return resolveArg(arg, [...this.#slots.values()].map((slot) => slot.config), this.#trust, (target, credential) => this.targetConfig(target, credential));
	}

	/** The in-memory config of a direct target logging in with `credential` (default: the server's own key). */
	targetConfig(target: Target, credential: string = "agent-key"): HostConfig {
		const base: HostConfig = { name: target.canonical, host: target.address, port: target.port, user: target.user, tier: "unclassified", tags: [], direct: true, keyAlias: targetKeyAlias(target.address, target.port) };
		if (credential.startsWith("vault-key:")) return { ...base, vaultIdentity: credential.slice(10) };
		if (credential.startsWith("vault-password:")) return { ...base, vaultPassword: credential.slice(15) };
		return { ...base, identityFile: this.agentKeyFile };
	}

	/** Fingerprints already trusted, with where (a first-contact card says "same server key as ..."). */
	trustedKeys(): { label: string; fingerprints: string[] }[] {
		return this.#keys.trustedKeys((address, port) => this.ownerHostAt(address, port));
	}

	/** The host on the owner's list at this address:port (canonical address), if any. */
	ownerHostAt(address: string, port: number): HostConfig | undefined {
		for (const slot of this.#slots.values()) {
			const own = canonicalAddress(slot.config.host);
			if (own.ok && own.address === address && (slot.config.port ?? 22) === port) return slot.config;
		}
		return undefined;
	}

	/** The trust cache for Settings → Hosts: the endpoints no owner's host owns (a named host is not listed twice). */
	trustCache(): { keys: ReturnType<TrustStore["keys"]>; logins: TargetLogin[] } {
		return this.#keys.cache((address, port) => this.ownerHostAt(address, port));
	}

	/** Capture the key a direct target's address:port presents (not trusted yet). */
	async scanTarget(target: Target): Promise<{ lines: string[]; fingerprints: string[] }> {
		return this.#scanner(this.#target(this.targetConfig(target)));
	}

	/** Trust exactly `lines` for the target's address:port: the keys the owner saw on its first-contact card. */
	async trustTarget(target: Target, lines: readonly string[]): Promise<void> {
		await this.#keys.trustTarget(target, lines);
	}

	/**
	 * Log in to a direct target with the first credential of `chain` that works (its key must be trusted already), and
	 * remember it. `vault-*` credentials need the unlocked vault: `needVault` when the chain reaches one while it is locked.
	 * A refused login moves on to the next credential; anything else (unreachable, a changed key) stops.
	 */
	async firstLogin(target: Target, chain: readonly CredentialChoice[], vaultReady: () => boolean): Promise<{ ok: CredentialChoice } | { needVault: true } | { error: string }> {
		const refused: string[] = [];
		for (const credential of chain) {
			if (credential.id !== "agent-key" && !vaultReady()) return { needVault: true };
			const config = this.targetConfig(target, credential.id);
			const slot: Slot = { config, status: "unknown" };
			try {
				if (this.#envFactory !== undefined) {
					if (!(await (this.#loginCheck ?? (() => true))(target, credential.id))) throw new HostUnavailableError("Permission denied (test)");
				}
				if (vaultCredential(config) !== undefined) await this.#pool.privilegedEnv(slot);
				else await this.#pool.connect(slot);
			} catch (error) {
				this.#pool.dropConnections(slot);
				const message = (error as Error).message ?? String(error);
				if (/Permission denied|password was refused|holds no SSH private key|not a login with a password|has no field "password"/i.test(message)) {
					refused.push(credential.label);
					continue;
				}
				return { error: firstLine(message) };
			}
			this.#trust.putLogin({ user: target.user, address: target.address, port: target.port, credential: credential.id, label: credential.label });
			const old = this.#targets.get(target.canonical);
			if (old !== undefined) this.#pool.dropConnections(old);
			this.#targets.set(target.canonical, slot);
			this.#changed();
			return { ok: credential };
		}
		return { error: refused.length === 0 ? "no credential to try" : `every credential was refused (${refused.join("; ")})` };
	}

	/**
	 * The owner approved this machine on a first-contact card (or a stored login remembers it): make it a host of the
	 * owner's list, source `owner-chat`, with the login that worked, and drop the login row the host record replaces.
	 * One transaction reads SQLite (not memory) and writes the host row and the login removal together, so a crash or a
	 * second daemon on the data dir leaves either both or neither, and repeating it is harmless. A login row that a host of
	 * the list already covers (another card approved first) is only cleaned up. Nothing is adopted (undefined) without a
	 * hosts database or a trusted key, or while an owner's host at the address:port logs in as another user.
	 * The tier is the card's, `unclassified` included (the strictest cell until the owner picks one).
	 */
	adoptTarget(at: { user: string; address: string; port: number }, tier: string = "unclassified"): HostConfig | undefined {
		const store = this.#store;
		if (store === undefined) return undefined;
		const result = adoptLogin(store, this.#trust, at, tier);
		if (result === undefined) return undefined;
		const config = toHostConfig(result.record, this.#dataDir);
		if (!this.#slots.has(config.name)) this.#slots.set(config.name, takeTarget(this.#targets, at, config) ?? { config, status: "unknown" });
		this.#dropTargetsAt(at.address, at.port);
		this.#changed();
		return result.fresh ? config : undefined;
	}

	#dropTargetsAt(address: string, port: number): void {
		for (const [key, slot] of this.#targets) {
			if (slot.config.host === address && (slot.config.port ?? 22) === port) {
				this.#pool.dropConnections(slot);
				this.#targets.delete(key);
			}
		}
	}

	/** Forget an address:port of the trust cache: its keys, its logins, its open connections. */
	async forgetTarget(address: string, port: number): Promise<boolean> {
		const canonical = canonicalAddress(address);
		if (!canonical.ok) throw new Error(canonical.problem);
		this.#dropTargetsAt(canonical.address, port);
		const gone = await this.#keys.forget(canonical.address, port);
		// An owner's host at the endpoint loses its trust too: its key is gone from the trust store and known_hosts.
		if (this.#envFactory === undefined) {
			for (const slot of this.#slots.values()) {
				const own = canonicalAddress(slot.config.host);
				if (own.ok && own.address === canonical.address && (slot.config.port ?? 22) === port) {
					this.#pool.dropConnections(slot);
					this.#set(slot, "untrusted");
				}
			}
		}
		this.#changed();
		return gone;
	}

	/** A tool saw an error from the host's connection; a lost connection marks the host unreachable until it answers again. */
	reportError(name: string, error: unknown): void {
		const slot = this.#reportedSlot(name);
		if (slot === undefined || this.#envFactory !== undefined || !isConnectionLost(error)) return;
		// The observer connection starts again by itself; a privileged session (a vault password's master, a key in the agent) does not.
		this.#pool.closePrivileged(slot);
		this.#set(slot, "unreachable", (error as Error).message, error);
	}

	/** A tool call on the host succeeded. */
	reportOk(name: string): void {
		const slot = this.#reportedSlot(name);
		if (slot !== undefined && slot.status !== "connected" && slot.env !== undefined) this.#set(slot, "connected");
	}

	/** The slot a tool's host argument names, resolved like a call would: an owner's or adopted host, or a direct target. */
	#reportedSlot(arg: string): Slot | undefined {
		const resolved = this.resolve(arg);
		if (resolved.kind === "host") return this.#slots.get(resolved.config.name);
		return resolved.kind === "target" ? this.#targets.get(resolved.target.canonical) : undefined;
	}

	/** Fingerprint lines of the last scan, until accepted. */
	scannedFingerprints(name: string): string[] | undefined {
		return this.#slots.get(name)?.scanned?.fingerprints;
	}

	/** Capture the host key the host presents (not trusted yet). */
	async scan(name: string): Promise<{ fingerprints: string[] }> {
		const slot = this.#require(name);
		if (this.#envFactory !== undefined) return { fingerprints: [] };
		const scanned = await this.#scanner(this.#target(slot.config));
		slot.scanned = scanned;
		return { fingerprints: scanned.fingerprints };
	}

	/**
	 * Trust the key `scan` captured. With `fingerprint`, it must be one of the scanned fingerprints; a key that replaces a
	 * different trusted key is accepted only with an explicit fingerprint (the owner confirmed the change).
	 */
	async accept(name: string, fingerprint?: string): Promise<{ fingerprints: string[] }> {
		const slot = this.#require(name);
		if (this.#envFactory !== undefined) return { fingerprints: [] };
		const scanned = slot.scanned ?? (await this.#scanner(this.#target(slot.config)));
		if (fingerprint !== undefined && !scanned.fingerprints.includes(fingerprint)) {
			throw new Error(`fingerprint ${fingerprint} is not what ${name} presents (${scanned.fingerprints.join(", ")}); scan again`);
		}
		const own = canonicalAddress(slot.config.host);
		if (!own.ok) throw new Error(`${name}: ${own.problem}`);
		await this.#keys.acceptScanned(own.address, slot.config.port ?? 22, normalizeLines(own.address, slot.config.port ?? 22, scanned.lines), fingerprint !== undefined);
		slot.scanned = undefined;
		this.#pool.dropConnections(slot);
		this.#set(slot, "unknown");
		return { fingerprints: scanned.fingerprints };
	}

	/** Capture the host key a new (not yet listed) host presents, under the alias it will be trusted with. */
	async scanNew(config: HostConfig): Promise<{ lines: string[]; fingerprints: string[] }> {
		return this.#scanner(this.#target(config));
	}

	/**
	 * Add a host the owner made in Settings → Hosts after confirming the fingerprint: trust exactly `lines` (the key lines the
	 * owner saw the fingerprints of; never re-scanned here) for its address:port, store it in the hosts database, and make it live.
	 */
	async add(config: HostConfig, lines: readonly string[], source: string = config.provenance ?? "owner-ui", extra: Partial<Pick<HostRecord, "notes">> = {}): Promise<HostConfig> {
		if (this.#closed) throw new Error("Jeffi is shutting down");
		if (this.#slots.has(config.name) || this.configs().some((h) => h.name === config.name)) throw new Error(`a host named "${config.name}" is already in the inventory`);
		const own = canonicalAddress(config.host);
		if (!own.ok) throw new HostStoreError(`address: ${own.problem}`);
		const port = config.port ?? 22;
		const normalized = normalizeLines(own.address, port, lines);
		let host: HostConfig = { ...config, host: own.address, port, tags: [...config.tags], provenance: source };
		if (this.#store !== undefined) {
			const record: HostRecord = { ...recordFromConfig(host, source), ...extra };
			if (this.#store.get(record.name) !== undefined) throw new HostStoreError(`a host named "${record.name}" is already in the inventory`);
			// The database row first: when the key cannot be trusted the row goes again, so the inventory never lacks a host the trust store knows by name.
			this.#store.insert(record);
			await this.#keys.record(own.address, port, normalized).catch((error: unknown) => {
				this.#store?.delete(record.name);
				throw error;
			});
			host = toHostConfig(record, this.#dataDir);
		} else await this.#keys.record(own.address, port, normalized);
		this.#slots.set(host.name, { config: host, status: normalized.length > 0 || this.#envFactory !== undefined ? "unknown" : "untrusted" });
		this.#changed();
		return host;
	}

	/** Remove a host: close its connections, forget its host key when nothing else uses the endpoint, delete it from the hosts database. */
	async remove(name: string): Promise<HostConfig> {
		const slot = this.#require(name);
		const own = canonicalAddress(slot.config.host);
		const port = slot.config.port ?? 22;
		this.#slots.delete(name);
		this.#pool.dropConnections(slot);
		this.#store?.delete(name);
		if (own.ok) {
			// Remove leaves no trace of the machine: with no other host at the address:port, its key and every login remembered
			// for it go too (a stale row would be adopted again at the next start).
			if (this.ownerHostAt(own.address, port) === undefined) {
				await this.#keys.forget(own.address, port);
			}
		}
		this.#dropTargetsAt(own.ok ? own.address : slot.config.host, port);
		this.#changed();
		return slot.config;
	}

	/** The stored record of a host (undefined without a store). */
	record(name: string): HostRecord | undefined {
		return this.#store?.get(name);
	}

	/**
	 * The owner edits a stored host (Settings → Hosts). A new address or port is a new machine as far as SSH is concerned:
	 * `lines` (the keys the owner confirmed for it) are then required and replace the old trusted keys.
	 */
	async edit(name: string, change: HostEdit, lines?: readonly string[]): Promise<HostConfig> {
		const slot = this.#require(name);
		const store = this.#store;
		const record = store?.get(name);
		if (store === undefined || record === undefined) throw new Error(`"${name}" is not in the hosts database`);
		const next = applyHostEdit(record, change);
		const moved = next.address !== record.address || next.port !== record.port;
		if (moved && (lines === undefined || lines.length === 0)) throw new Error(`${name}: a new address or port needs its host key scanned and confirmed first`);
		const saved = store.update(next);
		if (moved || (lines !== undefined && lines.length > 0)) {
			const normalized = normalizeLines(saved.address, saved.port, lines!);
			await this.#keys.record(saved.address, saved.port, normalized).catch((error: unknown) => {
				store.update(record);
				throw error;
			});
		}
		replaceConfig(slot.config, toHostConfig(saved, this.#dataDir));
		if (moved) {
			// The old endpoint is forgotten when nothing else uses it (another host there, or a remembered login).
			const logins = this.#trust.logins(record.address, record.port).length;
			if (this.ownerHostAt(record.address, record.port) === undefined && logins === 0) await this.#keys.forgetKey(record.address, record.port);
		}
		this.#pool.dropConnections(slot);
		slot.platform = undefined;
		this.#set(slot, this.#envFactory === undefined && !this.#hasKey(slot.config) ? "untrusted" : "unknown");
		this.#changed();
		return slot.config;
	}

	#changed(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				console.error("hosts listener failed:", error);
			}
		}
	}

	/** Set the vault identity loader (the vault is created after the host manager). */
	setPrivilegedProvider(provider: PrivilegedProvider | undefined): void {
		this.#pool.setPrivilegedProvider(provider);
	}

	/** Close every privileged connection (vault locked, key lifetime over). */
	closePrivileged(): void {
		for (const slot of [...this.#slots.values(), ...this.#targets.values()]) this.#pool.closePrivileged(slot);
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.closePrivileged();
		await this.#pool.closeSlots([...this.#slots.values(), ...this.#targets.values()]);
		this.#listeners.clear();
		this.#trust.close();
	}

	#require(name: string): Slot {
		const slot = this.#slots.get(name);
		if (slot === undefined) throw new Error(unknownHostMessage(name, this.names()));
		return slot;
	}

	#set(slot: Slot, status: HostStatus, lastError?: string, cause?: unknown): void {
		// Only a listed host is named: a direct target's address is what the model asked for.
		if (slot.status !== status) this.#report?.({ kind: "ssh_host", name: this.#slots.get(slot.config.name) === slot ? slot.config.name : undefined, from: slot.status, to: status, error: cause });
		const changed = slot.status !== status || slot.lastError !== lastError;
		slot.status = status;
		if (lastError === undefined) delete slot.lastError;
		else slot.lastError = lastError;
		if (changed) this.#changed();
	}

	#target(config: HostConfig): SshConnectOptions {
		return {
			host: config.host,
			knownHostsFile: this.knownHostsFile,
			hostKeyAlias: this.#alias(config),
			...(config.user === undefined ? {} : { user: config.user }),
			...(config.port === undefined ? {} : { port: config.port }),
			...(config.identityFile === undefined ? {} : { identityFile: config.identityFile }),
			...(this.#ssh === undefined ? {} : { ssh: this.#ssh }),
		};
	}

	/** The known_hosts alias of a host config: its own when set (direct targets), else the canonical address:port one. */
	#alias(config: HostConfig): string {
		const own = canonicalAddress(config.host);
		return config.keyAlias ?? targetKeyAlias(own.ok ? own.address : config.host.trim().toLowerCase(), config.port ?? 22);
	}

	#hasKey(config: HostConfig): boolean {
		const own = canonicalAddress(config.host);
		return own.ok && this.#keys.has(own.address, config.port ?? 22);
	}
}

/** Change a HostConfig in place (every reader holds the same object). */
function replaceConfig(target: HostConfig, next: HostConfig): void {
	for (const key of Object.keys(target)) delete (target as unknown as Record<string, unknown>)[key];
	Object.assign(target, next);
}


export function target(config: HostConfig): string {
	return `${config.user === undefined ? "" : `${config.user}@`}${config.host}:${config.port ?? 22}`;
}


