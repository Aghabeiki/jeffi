/**
 * The SSH connection and process pool of the host manager (src/hosts/manager.ts): the lazily opened observer connection
 * of a host slot, its second privileged (vault identity) connection, programs run over either, and closing them. The
 * manager owns the inventory, trust and status; the pool owns what is open.
 */
import { spawn } from "node:child_process";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
	type Connection,
	connectSsh,
	HostKeyChangedError,
	HostKeyUnknownError,
	openProcess,
	RemoteExecutionEnv,
	type SshConnectOptions,
} from "@earendil-works/pi-env";
import { type HostConfig, vaultCredential } from "../config/index.ts";
import type { EnvFactory, HostProcess, HostStatus, Identity, PrivilegedProvider } from "./manager.ts";
import { unsupportedPlatform } from "./platform.ts";
import { agentKeyReady } from "./store.ts";
import { firstLine } from "../first-line.ts";

/** A host the model cannot use right now; the message is written for the model. */
export class HostUnavailableError extends Error {
	override name = "HostUnavailableError";
}

export type Slot = {
	config: HostConfig;
	status: HostStatus;
	lastError?: string;
	platform?: string;
	env?: ExecutionEnv;
	connection?: Connection;
	connecting?: Promise<ExecutionEnv>;
	scanned?: { lines: string[]; fingerprints: string[] };
	/** The second connection, with the privileged vault identity (hosts with `identity: vault:<item>`, vault-password targets). */
	priv?: { env?: ExecutionEnv; connection?: Connection; expiresAt: number; connecting?: Promise<ExecutionEnv>; close?: () => void };
};

export interface HostPoolOptions {
	dataDir: string;
	envFactory: EnvFactory | undefined;
	privileged: PrivilegedProvider | undefined;
	/** The ssh options of a host config (known_hosts file, key alias, ssh program). */
	sshTarget: (config: HostConfig) => SshConnectOptions;
	/** Whether the manager is shutting down. */
	closed: () => boolean;
	/** Records a slot's status in the manager (and tells its listeners). */
	setStatus: (slot: Slot, status: HostStatus, lastError?: string, cause?: unknown) => void;
}

/** A vault-only host has no observer identity: every connection is the privileged one. */
const privilegedOnly = (config: HostConfig): boolean => vaultCredential(config) !== undefined && config.identityFile === undefined;

function untrustedMessage(slot: Slot): string {
	return `Host "${slot.config.name}" is untrusted: its SSH host key has not been accepted. Do not retry. Ask the owner to verify and accept the host key in the UI (Hosts → trust), then try again.`;
}

/**
 * One streaming decoder per pipe, so a character split across two chunks is decoded whole; `flush` (at the end of the
 * program) emits what a decoder still holds, the half of a character the pipe ended inside of.
 */
function streamedText(output: (text: string) => void): { stdout(bytes: Uint8Array): void; stderr(bytes: Uint8Array): void; flush(): void } {
	const out = new TextDecoder();
	const err = new TextDecoder();
	const emit = (text: string) => {
		if (text !== "") output(text);
	};
	return {
		stdout: (bytes) => emit(out.decode(bytes, { stream: true })),
		stderr: (bytes) => emit(err.decode(bytes, { stream: true })),
		flush: () => {
			emit(out.decode());
			emit(err.decode());
		},
	};
}

export class HostPool {
	readonly #options: HostPoolOptions;
	#privileged: PrivilegedProvider | undefined;

	constructor(options: HostPoolOptions) {
		this.#options = options;
		this.#privileged = options.privileged;
	}

	/** Set the vault identity loader (the vault is created after the host manager). */
	setPrivilegedProvider(provider: PrivilegedProvider | undefined): void {
		this.#privileged = provider;
	}

	/**
	 * The slot's execution environment, connecting on first use. Throws `HostUnavailableError` with a message for the
	 * model when the host is untrusted or unreachable.
	 */
	async env(slot: Slot, identity: Identity): Promise<ExecutionEnv> {
		if (identity === "privileged" || privilegedOnly(slot.config)) return this.privilegedEnv(slot);
		if (slot.env !== undefined) return slot.env;
		if (slot.status === "untrusted") throw new HostUnavailableError(untrustedMessage(slot));
		slot.connecting ??= this.connect(slot).finally(() => {
			slot.connecting = undefined;
		});
		return slot.connecting;
	}

	/** The slot's pi-env connection (observer identity unless the host is vault-only), once `env` connected it. */
	connection(slot: Slot): Connection | undefined {
		return privilegedOnly(slot.config) ? slot.priv?.connection : slot.connection;
	}

	/**
	 * Run a program (argv, no shell) on the host with plain pipes, over the connection of `identity` (opened by `env` before), so a caller can
	 * feed its stdin (vault_sudo's password). Hosts built by an `envFactory` (tests) run it as a local process.
	 */
	async process(slot: Slot, identity: Identity, argv: readonly string[], output: (text: string) => void): Promise<HostProcess> {
		const text = streamedText(output);
		if (this.#options.envFactory !== undefined) {
			const child = spawn(argv[0]!, argv.slice(1), { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] });
			child.stdout!.on("data", (chunk: Buffer) => text.stdout(chunk));
			child.stderr!.on("data", (chunk: Buffer) => text.stderr(chunk));
			child.stdin!.on("error", () => undefined); // The program ended before its input did (EPIPE): its exit says so.
			const exited = new Promise<number>((resolve, reject) => {
				child.on("error", reject);
				child.on("close", (code) => resolve(code ?? 1));
			}).finally(text.flush);
			return { write: (data) => void child.stdin!.write(data), closeStdin: () => void child.stdin!.end(), exited, close: () => void child.kill("SIGKILL") };
		}
		const privileged = identity === "privileged" || privilegedOnly(slot.config);
		const connection = privileged ? slot.priv?.connection : slot.connection;
		if (connection === undefined) throw new HostUnavailableError(`Host "${slot.config.name}" has no open connection for this call`);
		const remote = await openProcess(connection, { cwd: slot.config.cwd ?? "/", argv, onStdout: text.stdout, onStderr: text.stderr });
		return { write: (data) => remote.write(data), closeStdin: () => remote.closeStdin(), exited: remote.exited.finally(text.flush), close: () => remote.close() };
	}

	dropConnections(slot: Slot): void {
		slot.env = undefined;
		slot.connection?.close();
		slot.connection = undefined;
		this.closePrivileged(slot);
	}

	/** End the privileged session: its connection and whatever the vault loaded for it (key files, a password master). */
	closePrivileged(slot: Slot): void {
		slot.priv?.connection?.close();
		slot.priv?.close?.();
		slot.priv = undefined;
	}

	/** Shutdown: wait for connects under way, then close every observer connection (privileged ones are closed by the caller). */
	async closeSlots(slots: readonly Slot[]): Promise<void> {
		for (const slot of slots) {
			await slot.connecting?.catch(() => undefined);
			slot.connection?.close();
			slot.connection = undefined;
			slot.env = undefined;
		}
	}

	async privilegedEnv(slot: Slot): Promise<ExecutionEnv> {
		const config = slot.config;
		if (vaultCredential(config) === undefined) {
			throw new HostUnavailableError(`Host "${config.name}" has no privileged (vault) identity configured; the call cannot run with one.`);
		}
		if (slot.status === "untrusted") throw new HostUnavailableError(untrustedMessage(slot));
		const current = slot.priv;
		if (current?.env !== undefined && current.expiresAt > Date.now()) return current.env;
		if (current?.connecting !== undefined) return current.connecting;
		this.closePrivileged(slot);
		const priv: NonNullable<Slot["priv"]> = { expiresAt: 0 };
		slot.priv = priv;
		priv.connecting = (async () => {
			let connectTarget: SshConnectOptions | undefined;
			try {
				if (this.#options.envFactory !== undefined) {
					priv.env = await this.#options.envFactory(config, "privileged");
					priv.expiresAt = Number.POSITIVE_INFINITY;
					return priv.env;
				}
				const provider = this.#privileged;
				if (provider === undefined) throw new HostUnavailableError(`Host "${config.name}" needs the vault for its privileged identity, and the vault is not set up — the owner can enable it in Settings → Vault.`);
				const user = config.privilegedUser ?? config.user;
				const { identityFile: _observerKey, ...base } = this.#options.sshTarget(config);
				const loaded = await provider(config, { ...base, ...(user === undefined ? {} : { user }) });
				priv.close = loaded.close;
				const target: SshConnectOptions = { ...base, ...(loaded.identityFile === undefined ? {} : { identityFile: loaded.identityFile }), ssh: loaded.ssh, ...(user === undefined ? {} : { user }) };
				connectTarget = target;
				const { connection, remote } = await connectSsh(target);
				if (this.#options.closed() || slot.priv !== priv) {
					connection.close();
					loaded.close?.();
					throw new HostUnavailableError("the privileged connection was closed (vault locked or Jeffi shutting down)");
				}
				priv.connection = connection;
				priv.expiresAt = loaded.expiresAt;
				priv.env = new RemoteExecutionEnv({ connection, id: `pi-env:${config.name}:privileged`, cwd: config.cwd ?? remote.home });
				slot.platform ??= `${remote.platform}/${remote.arch}`;
				if (config.identityFile === undefined) this.#options.setStatus(slot, "connected");
				return priv.env;
			} catch (error) {
				if (slot.priv === priv) slot.priv = undefined;
				// The probe goes through the identity's ssh wrapper, which `close` deletes: probe first, then close.
				const known = error instanceof HostUnavailableError || error instanceof HostKeyUnknownError || error instanceof HostKeyChangedError;
				const unsupported = known || connectTarget === undefined ? undefined : await unsupportedPlatform(error, connectTarget);
				priv.close?.();
				if (error instanceof HostUnavailableError) throw error;
				if (error instanceof HostKeyUnknownError || error instanceof HostKeyChangedError) {
					this.#options.setStatus(slot, "untrusted", error instanceof HostKeyChangedError ? "HOST KEY CHANGED: refusing to connect" : "host key not accepted yet", error);
					throw new HostUnavailableError(untrustedMessage(slot));
				}
				if (unsupported !== undefined) {
					this.#options.setStatus(slot, "unreachable", unsupported, error);
					throw new HostUnavailableError(`Host "${config.name}": ${unsupported}. Jeffi's remote tools need a Linux, macOS, Windows or Android host on x86_64 or arm64; this host cannot be managed with them.`);
				}
				const message = (error as Error).message ?? String(error);
				throw new HostUnavailableError(`Host "${config.name}": the privileged (vault) connection failed: ${firstLine(message)}`);
			} finally {
				priv.connecting = undefined;
			}
		})();
		return priv.connecting;
	}

	async connect(slot: Slot): Promise<ExecutionEnv> {
		const { dataDir, envFactory, sshTarget, closed, setStatus } = this.#options;
		setStatus(slot, "connecting");
		try {
			await agentKeyReady(dataDir, slot.config.identityFile);
			if (envFactory !== undefined) {
				const env = await envFactory(slot.config);
				slot.env = env;
				setStatus(slot, "connected");
				return env;
			}
			const { connection, remote } = await connectSsh(sshTarget(slot.config));
			if (closed()) {
				connection.close();
				throw new HostUnavailableError("Jeffi is shutting down");
			}
			const env = new RemoteExecutionEnv({ connection, id: `pi-env:${slot.config.name}`, cwd: slot.config.cwd ?? remote.home });
			slot.connection = connection;
			slot.env = env;
			slot.platform = `${remote.platform}/${remote.arch}`;
			setStatus(slot, "connected");
			return env;
		} catch (error) {
			if (error instanceof HostUnavailableError) throw error;
			if (error instanceof HostKeyUnknownError) {
				setStatus(slot, "untrusted", "host key not accepted yet", error);
				throw new HostUnavailableError(untrustedMessage(slot));
			}
			if (error instanceof HostKeyChangedError) {
				setStatus(slot, "untrusted", "HOST KEY CHANGED: refusing to connect", error);
				throw new HostUnavailableError(
					`Host "${slot.config.name}" presented a different SSH host key than the one trusted. This can mean a reinstall or an attack. Do not retry; tell the owner, who must verify the machine and then ${slot.config.direct ? "forget the old key in Settings → Hosts → Trusted host keys" : "re-accept the key in Settings → Hosts"}.`,
				);
			}
			const unsupported = await unsupportedPlatform(error, sshTarget(slot.config));
			if (unsupported !== undefined) {
				setStatus(slot, "unreachable", unsupported, error);
				throw new HostUnavailableError(`Host "${slot.config.name}": ${unsupported}. Jeffi's remote tools need a Linux, macOS, Windows or Android host on x86_64 or arm64; this host cannot be managed with them.`);
			}
			const message = (error as Error).message ?? String(error);
			setStatus(slot, "unreachable", firstLine(message), error);
			throw new HostUnavailableError(`Host "${slot.config.name}" is unreachable: ${firstLine(message)}`);
		}
	}
}

/** The verified connection of a direct target, when the host that replaces it logs in the same way (no second handshake). */
export function takeTarget(targets: Map<string, Slot>, at: { user: string; address: string; port: number }, config: HostConfig): Slot | undefined {
	for (const [key, slot] of targets) {
		const c = slot.config;
		if (c.host !== at.address || (c.port ?? 22) !== at.port || c.user !== at.user) continue;
		if (c.vaultIdentity !== config.vaultIdentity || c.vaultPassword !== config.vaultPassword || (c.identityFile === undefined) !== (config.identityFile === undefined)) return undefined;
		targets.delete(key);
		slot.config = config;
		return slot;
	}
	return undefined;
}
