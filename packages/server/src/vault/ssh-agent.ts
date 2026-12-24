/**
 * the server's own ssh-agent for privileged vault identities: one per process, in a private 0700 runtime directory. A key
 * reaches it only through `ssh-add -t <ttl> -` on stdin (never a file). Next to the socket: the PUBLIC key file per
 * item (so `IdentityFile=<pub>` + `IdentitiesOnly=yes` pins a connection to that one key) and an `ssh` wrapper that
 * adds `-o IdentityAgent=<socket>` — pi-env's ssh target has no agent option, and options given first win.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { VaultError, vaultRuntimeRoot } from "./bw.ts";
import { shellQuote } from "../hosts/password.ts";
import { pathExists } from "../store/exists.ts";

export interface LoadedIdentity {
	/** The `ssh` program to give pi-env. */
	ssh: string;
	/** The public key file to give pi-env as `identityFile`. */
	identityFile: string;
	expiresAt: number;
}

/** How long close() waits for a killed agent to be reaped before it gives up and removes the directory anyway. */
const KILL_WAIT_MS = 2000;

/** A child that died by signal has `exitCode === null` but `signalCode` set: both must be looked at. */
function hasExited(child: ChildProcess): boolean {
	return child.exitCode !== null || child.signalCode !== null;
}

export class SshAgentPool {
	#dir: string | undefined;
	#socket: string | undefined;
	#agent: ChildProcess | undefined;
	#starting: Promise<void> | undefined;
	readonly #loaded = new Map<string, LoadedIdentity>();
	/** Bumped by close(): a load that started before it must not record a key into the next agent's pool. */
	#generation = 0;
	readonly #sshProgram: string;
	readonly #now: () => number;

	constructor(options: { ssh?: string; now?: () => number } = {}) {
		this.#sshProgram = options.ssh ?? "ssh";
		this.#now = options.now ?? Date.now;
	}

	/** The identity for `name`, when loaded and not expired. */
	get(name: string): LoadedIdentity | undefined {
		if (!this.running) return undefined;
		const loaded = this.#loaded.get(name);
		if (loaded === undefined || loaded.expiresAt <= this.#now()) return undefined;
		return loaded;
	}

	async load(name: string, privateKey: string, publicKey: string, ttlMs: number): Promise<LoadedIdentity> {
		const generation = this.#generation;
		await this.#ensure();
		if (generation !== this.#generation || this.#socket === undefined || this.#dir === undefined) throw new VaultError("locked", "the vault was locked while the key was loading");
		const socket = this.#socket;
		const dir = this.#dir;
		const ttlS = Math.max(1, Math.round(ttlMs / 1000));
		const code = await new Promise<number>((resolve) => {
			let child: ChildProcess;
			try {
				child = spawn("ssh-add", ["-q", "-t", String(ttlS), "-"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", SSH_AUTH_SOCK: socket }, stdio: ["pipe", "ignore", "ignore"] });
			} catch {
				resolve(1);
				return;
			}
			const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
			child.once("error", () => {
				clearTimeout(timer);
				resolve(1);
			});
			child.once("close", (c) => {
				clearTimeout(timer);
				resolve(c ?? 1);
			});
			child.stdin?.on("error", () => undefined);
			child.stdin?.end(privateKey);
		});
		if (code !== 0) throw new VaultError("bw_failed", "ssh-add could not load the vault key (is it an unencrypted OpenSSH or PEM private key?)");
		// The agent went with a close() meanwhile: its directory and the key in it are gone.
		if (generation !== this.#generation || !this.running || this.#dir !== dir) throw new VaultError("locked", "the vault was locked while the key was loading");
		// The hash keeps `prod/web` and `prod:web` (both `prod_web`) apart.
		const file = join(dir, `${safe(name)}-${createHash("sha256").update(name).digest("hex").slice(0, 10)}.pub`);
		await writeFile(file, `${publicKey.trim()}\n`, { mode: 0o600 });
		const loaded: LoadedIdentity = { ssh: join(dir, "ssh"), identityFile: file, expiresAt: this.#now() + ttlS * 1000 };
		// Recorded only if the agent and directory it was loaded into are still the current ones.
		if (generation !== this.#generation || !this.running || this.#dir !== dir) throw new VaultError("locked", "the vault was locked while the key was loading");
		this.#loaded.set(name, loaded);
		return loaded;
	}

	/** Drop every key and stop the agent (vault lock, shutdown). */
	async close(): Promise<void> {
		this.#generation++;
		this.#loaded.clear();
		await this.#starting?.catch(() => undefined);
		this.#starting = undefined;
		const agent = this.#agent;
		this.#agent = undefined;
		if (agent !== undefined && !hasExited(agent)) await killAndReap(agent);
		if (this.#dir !== undefined) await rm(this.#dir, { recursive: true, force: true });
		this.#dir = undefined;
		this.#socket = undefined;
	}

	get running(): boolean {
		return this.#agent !== undefined && !hasExited(this.#agent);
	}

	async #ensure(): Promise<void> {
		if (this.#starting === undefined && this.running && this.#socket !== undefined && (await pathExists(this.#socket))) return;
		this.#starting ??= this.#start().finally(() => {
			this.#starting = undefined;
		});
		await this.#starting;
	}

	async #start(): Promise<void> {
		// Whatever was loaded went with the old agent (and its directory).
		this.#loaded.clear();
		const stale = this.#agent;
		this.#agent = undefined;
		if (stale !== undefined && !hasExited(stale)) await killAndReap(stale);
		if (this.#dir !== undefined) await rm(this.#dir, { recursive: true, force: true });
		this.#dir = undefined;
		this.#socket = undefined;
		const dir = await mkdtemp(join(await vaultRuntimeRoot(), "jeffi-ssh-"));
		try {
			await this.#launch(dir);
		} catch (error) {
			// A failed start leaves no directory (it holds the ssh wrapper) and no half-registered agent behind.
			const agent = this.#agent;
			this.#agent = undefined;
			this.#dir = undefined;
			this.#socket = undefined;
			if (agent !== undefined && !hasExited(agent)) await killAndReap(agent);
			await rm(dir, { recursive: true, force: true });
			throw error;
		}
	}

	async #launch(dir: string): Promise<void> {
		await chmod(dir, 0o700);
		const socket = join(dir, "agent.sock");
		if (/["\\\s$`]/.test(socket)) throw new VaultError("bw_failed", "the ssh-agent socket path has unusual characters");
		await writeFile(join(dir, "ssh"), `#!/bin/sh\nexec ${shellQuote(this.#sshProgram)} -o IdentityAgent="${socket}" "$@"\n`, { mode: 0o700 });
		// The agent sees only PATH: nothing from the server's own environment (SSH_AUTH_SOCK of the owner) leaks in.
		const agent = spawn("ssh-agent", ["-D", "-a", socket], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, stdio: "ignore" });
		agent.on("error", () => undefined);
		this.#dir = dir;
		this.#socket = socket;
		this.#agent = agent;
		for (let i = 0; i < 100; i++) {
			if (await pathExists(socket)) return;
			if (hasExited(agent)) break;
			await new Promise((r) => setTimeout(r, 30));
		}
		throw new VaultError("bw_failed", "ssh-agent did not start");
	}
}

/** SIGKILL the agent and wait for it to be reaped; the wait is bounded so a close() can never hang. */
async function killAndReap(agent: ChildProcess): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const exited = new Promise<void>((resolve) => {
		agent.once("exit", () => resolve());
		agent.once("error", () => resolve());
	});
	agent.kill("SIGKILL");
	const gaveUp = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, KILL_WAIT_MS);
	});
	await Promise.race([exited, gaveUp]);
	clearTimeout(timer);
}

function safe(name: string): string {
	return name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "key";
}

