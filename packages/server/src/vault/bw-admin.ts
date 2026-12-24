/**
 * Account actions on the Bitwarden CLI for Settings → Vault: `bw --version`, `bw status`, `bw config server <url>`,
 * `bw login --apikey` and `bw logout`. Every call is a direct spawn (no shell), one at a time, with bw's environment
 * filtered by `bwEnvironment`.
 *
 * The personal API key (client_id + client_secret) goes ONLY into the environment of the one `bw login --apikey` child
 * (BW_CLIENTID / BW_CLIENTSECRET): never argv, never a file, never a log line. bw's output is read only by `status` and
 * `--version` (parsed, bounded); for the other commands it is discarded, since bw can echo its input. Errors are fixed
 * strings.
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { bwEnvironment, bwStatus, VaultError } from "./bw.ts";

export type BwAccountStatus = { status: "unauthenticated" | "locked" | "unlocked" | "unknown" | "missing"; userEmail?: string; serverUrl?: string };

const VERSION = /^\d+\.\d+\.\d+[\w.-]*$/;

export interface BwAdminOptions {
	bwPath: () => string;
	/** Where bw keeps its data (passed to bw as BITWARDENCLI_APPDATA_DIR); the server's default is <data>/bw. */
	appDataDir: () => string | undefined;
	env?: NodeJS.ProcessEnv;
}

export class BwAdmin {
	readonly #options: BwAdminOptions;
	readonly #env: NodeJS.ProcessEnv;
	#queue: Promise<unknown> = Promise.resolve();
	#closed = false;

	constructor(options: BwAdminOptions) {
		this.#options = options;
		this.#env = options.env ?? process.env;
	}

	/** bw's filtered environment (BITWARDENCLI_APPDATA_DIR created 0700), e.g. for the email + password log in. */
	environment(): Record<string, string> {
		return this.#environment();
	}

	#environment(extra: Record<string, string> = {}): Record<string, string> {
		const dir = this.#options.appDataDir();
		if (dir !== undefined) mkdirSync(dir, { recursive: true, mode: 0o700 });
		return { ...bwEnvironment(this.#env, dir), ...extra };
	}

	/** No new bw runs after this; resolves when the one running (if any) has exited. */
	close(): Promise<void> {
		this.#closed = true;
		return this.#queue.then(() => undefined);
	}

	#serial<T>(work: () => Promise<T>): Promise<T> {
		if (this.#closed) return Promise.reject(new VaultError("bw_failed", "the vault is shutting down"));
		const next = this.#queue.then(() => (this.#closed ? Promise.reject(new VaultError("bw_failed", "the vault is shutting down")) : work()));
		this.#queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/** Run bw; resolves with the exit code and (only when `capture`) up to 64 KB of stdout. Never rejects. */
	#run(args: string[], env: Record<string, string>, capture: boolean, timeoutMs = 60_000): Promise<{ code: number | "missing" | "error"; stdout: string }> {
		return new Promise((resolve) => {
			let child: ReturnType<typeof spawn>;
			try {
				child = spawn(this.#options.bwPath(), ["--nointeraction", ...args], { env, stdio: ["ignore", capture ? "pipe" : "ignore", "ignore"] });
			} catch {
				resolve({ code: "error", stdout: "" });
				return;
			}
			let out = "";
			const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
			child.stdout?.on("data", (c: Buffer) => {
				if (out.length < 64 * 1024) out += c.toString("utf8");
			});
			child.once("error", (error: NodeJS.ErrnoException) => {
				clearTimeout(timer);
				resolve({ code: error.code === "ENOENT" ? "missing" : "error", stdout: "" });
			});
			child.once("close", (code) => {
				clearTimeout(timer);
				resolve({ code: code ?? 1, stdout: out });
			});
		});
	}

	/** `bw --version`, or undefined when bw is not there. */
	version(): Promise<string | undefined> {
		return this.#serial(async () => {
			const r = await this.#run(["--version"], this.#environment(), true, 20_000);
			const v = r.stdout.trim().split("\n")[0]?.trim() ?? "";
			return r.code === 0 && VERSION.test(v) ? v : undefined;
		});
	}

	status(): Promise<BwAccountStatus> {
		return this.#serial(() => bwStatus(this.#options.bwPath(), this.#environment()));
	}

	/** `bw config server <url>`: only while logged out (bw refuses otherwise). */
	configServer(url: string): Promise<void> {
		return this.#serial(async () => {
			const status = await bwStatus(this.#options.bwPath(), this.#environment());
			if (status.status === "missing") throw notInstalled();
			if (status.status === "locked" || status.status === "unlocked") throw new VaultError("bad_request", "log out of Bitwarden before changing the server");
			const r = await this.#run(["config", "server", url], this.#environment(), false);
			if (r.code === "missing") throw notInstalled();
			if (r.code !== 0) throw new VaultError("bw_failed", "bw could not set the Bitwarden server");
		});
	}

	/** `bw login --apikey` with the key in that child's environment only. */
	loginApiKey(clientId: string, clientSecret: string): Promise<void> {
		return this.#serial(async () => {
			const status = await bwStatus(this.#options.bwPath(), this.#environment());
			if (status.status === "missing") throw notInstalled();
			if (status.status === "locked" || status.status === "unlocked") throw new VaultError("bad_request", "bw is already logged in; log out first");
			const r = await this.#run(["login", "--apikey"], this.#environment({ BW_CLIENTID: clientId, BW_CLIENTSECRET: clientSecret }), false, 90_000);
			if (r.code === "missing") throw notInstalled();
			if (r.code !== 0) throw new VaultError("bw_failed", "Bitwarden did not accept the API key (check client_id, client_secret and the server)");
		});
	}

	logout(): Promise<void> {
		return this.#serial(async () => {
			const status = await bwStatus(this.#options.bwPath(), this.#environment());
			if (status.status === "missing") throw notInstalled();
			if (status.status === "unauthenticated") return;
			const r = await this.#run(["logout"], this.#environment(), false);
			if (r.code !== 0) throw new VaultError("bw_failed", "bw could not log out");
		});
	}
}

function notInstalled(): VaultError {
	return new VaultError("not_installed", "the Bitwarden CLI (bw) is not installed where Jeffi runs");
}
