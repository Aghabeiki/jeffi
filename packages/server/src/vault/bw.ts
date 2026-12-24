/**
 * One `bw serve` per unlocked lifetime, on a Unix socket in a fresh 0700 directory (the socket itself is chmod 0600).
 * The master password travels only in the body of one POST /unlock over that socket: never in argv or the environment.
 * A small Node watchdog parents `bw` and kills it when the server's end of its stdin pipe closes, so a crashed server never
 * leaves an unlocked vault behind. Error messages here are fixed strings: bw replies can echo request data.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type VaultErrorCode = "locked" | "not_logged_in" | "wrong_password" | "bw_failed" | "not_found" | "bad_request" | "not_installed";

/** Fixed texts for the owner (shown in the UI and to the model). */
export const NOT_LOGGED_IN = "Bitwarden is not logged in: log in to Bitwarden in Settings → Vault";
export const NOT_INSTALLED = "the Bitwarden CLI (bw) was not found where Jeffi runs (see Settings → Vault)";
export const NOT_SET_UP = "the vault is not set up — the owner can enable it in Settings → Vault";

export class VaultError extends Error {
	override name = "VaultError";
	readonly code: VaultErrorCode;
	constructor(code: VaultErrorCode, message: string) {
		super(message);
		this.code = code;
	}
}

/** The environment bw gets: nothing that could carry a session, a password, or loader injection (NODE_OPTIONS). */
export function bwEnvironment(source: NodeJS.ProcessEnv, appDataDir?: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "NODE_EXTRA_CA_CERTS"]) {
		const value = source[key];
		if (value !== undefined) env[key] = value;
	}
	if (appDataDir !== undefined) env.BITWARDENCLI_APPDATA_DIR = appDataDir;
	return env;
}

let runtimeRootChoice: string | undefined;

/** Where runtime sockets go. Chosen once (at boot, with the guard's protected paths) and kept: the same answer everywhere, no file access afterwards. */
export function runtimeRoot(): string {
	return (runtimeRootChoice ??= chooseRuntimeRoot());
}

function chooseRuntimeRoot(): string {
	const xdg = process.env.XDG_RUNTIME_DIR;
	if (xdg) {
		try {
			if (lstatSync(xdg).isDirectory()) return xdg;
		} catch {
			/* fall through */
		}
	}
	try {
		// Docker mounts /dev/shm noexec: the ssh and askpass wrappers made in the runtime directory could not run there.
		if (lstatSync("/dev/shm").isDirectory() && !mountedNoexec("/dev/shm")) return "/dev/shm";
	} catch {
		/* fall through */
	}
	return tmpdir();
}

/** Whether the mount holding `path` has `noexec` (Linux /proc/self/mountinfo; false when unknown). */
export function mountedNoexec(path: string, mountinfo?: string): boolean {
	let text = mountinfo;
	if (text === undefined) {
		try {
			text = readFileSync("/proc/self/mountinfo", "utf8");
		} catch {
			return false;
		}
	}
	let best = "";
	let noexec = false;
	for (const line of text.split("\n")) {
		const f = line.split(" ");
		const point = (f[4] ?? "").replace(/\\040/g, " ");
		if (point === "" || !(path === point || path.startsWith(point.endsWith("/") ? point : `${point}/`))) continue;
		if (point.length < best.length) continue;
		best = point;
		noexec = (f[5] ?? "").split(",").includes("noexec");
	}
	return noexec;
}

const privateRoots = new Map<string, Promise<string>>();

/**
 * the server's own private directory under the runtime root (`jeffi-<uid>`, mode 0700): every bw serve socket and
 * ssh-agent socket lives in a fresh directory inside it. One fixed parent lets the guard protect all of them as one
 * path. Refuses a directory someone else made (another owner, a symlink, group/other access). Checked once per root
 * (async; a failure is not remembered, so the next call looks again).
 */
export function vaultRuntimeRoot(root: string = runtimeRoot()): Promise<string> {
	let checked = privateRoots.get(root);
	if (checked === undefined) {
		checked = createPrivateRoot(root);
		privateRoots.set(root, checked);
		checked.catch(() => privateRoots.delete(root));
	}
	return checked;
}

async function createPrivateRoot(root: string): Promise<string> {
	const uid = typeof process.getuid === "function" ? process.getuid() : 0;
	const dir = join(root, `jeffi-${uid}`);
	try {
		await mkdir(dir, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new VaultError("bw_failed", `cannot create the private runtime directory ${dir}: ${(error as Error).message}`);
	}
	const stat = await lstat(dir);
	if (!stat.isDirectory() || stat.isSymbolicLink() || (typeof process.getuid === "function" && stat.uid !== uid) || (stat.mode & 0o077) !== 0) {
		throw new VaultError("bw_failed", `the private runtime directory ${dir} is not a 0700 directory owned by this user`);
	}
	return dir;
}

/** `bw --nointeraction status`: the login state without starting a server. */
export function bwStatus(bwPath: string, env: Record<string, string>, timeoutMs = 15_000): Promise<{ status: "unauthenticated" | "locked" | "unlocked" | "unknown" | "missing"; userEmail?: string; serverUrl?: string }> {
	return new Promise((resolve) => {
		let child: ChildProcess;
		try {
			child = spawn(bwPath, ["--nointeraction", "status"], { env, stdio: ["ignore", "pipe", "ignore"] });
		} catch {
			resolve({ status: "unknown" });
			return;
		}
		const chunks: Buffer[] = [];
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.stdout?.on("data", (c: Buffer) => chunks.push(c));
		child.once("error", (error: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			resolve({ status: error.code === "ENOENT" ? "missing" : "unknown" });
		});
		child.once("close", () => {
			clearTimeout(timer);
			try {
				const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
				const s = parsed?.status;
				resolve({
					status: s === "unauthenticated" || s === "locked" || s === "unlocked" ? s : "unknown",
					...(typeof parsed?.userEmail === "string" ? { userEmail: parsed.userEmail.slice(0, 320) } : {}),
					...(typeof parsed?.serverUrl === "string" ? { serverUrl: parsed.serverUrl.slice(0, 500) } : {}),
				});
			} catch {
				resolve({ status: "unknown" });
			}
		});
	});
}

// The watchdog: argv = [bw, ...args]. bw's stdio is ignored; stdin EOF (the server gone) or SIGTERM kills bw.
const WATCHDOG = `
const { spawn } = require("node:child_process");
const [bw, ...args] = process.argv.slice(1);
process.umask(0o077);
const child = spawn(bw, args, { stdio: ["ignore", "ignore", "pipe"] });
let err = "";
child.stderr.on("data", (c) => { if (err.length < 2000) err += c; });
const stop = () => { try { child.kill("SIGKILL"); } catch { /* the child has already exited */ } };
process.stdin.on("data", () => {});
process.stdin.on("end", stop);
process.stdin.on("error", stop);
process.on("SIGTERM", stop);
child.on("error", () => process.exit(127));
child.on("exit", (code) => { if (/not logged in/i.test(err)) process.exit(90); process.exit(code === null ? 1 : code); });
`;

type Reply = { status: number; body: unknown };

export interface BwServeOptions {
	bwPath: string;
	env: Record<string, string>;
	/** Where the private runtime directory is created; default $XDG_RUNTIME_DIR, /dev/shm or tmpdir. */
	runtimeDir?: string;
}

/** A running `bw serve`. `start()` resolves when the socket answers /status. */
export class BwServe {
	readonly dir: string;
	readonly socketPath: string;
	readonly #proc: ChildProcess;
	readonly exited: Promise<number>;
	#alive = true;
	#queue: Promise<unknown> = Promise.resolve();

	private constructor(options: BwServeOptions, dir: string) {
		this.dir = dir;
		this.socketPath = join(dir, "bw.sock");
		this.#proc = spawn(process.execPath, ["-e", WATCHDOG, options.bwPath, "--nointeraction", "serve", "--hostname", `unix://${this.socketPath}`], {
			env: options.env,
			stdio: ["pipe", "ignore", "ignore"],
		});
		this.#proc.stdin?.on("error", () => undefined);
		// `exited` settles after the private directory is gone.
		const gone = (code: number): void => {
			this.#alive = false;
			void rm(this.dir, { recursive: true, force: true }).catch(() => undefined).then(() => this.#resolveExit(code));
		};
		this.exited = new Promise<number>((resolve) => {
			this.#resolveExit = resolve;
			this.#proc.once("exit", (code) => gone(code ?? 1));
			this.#proc.once("error", () => gone(127));
		});
	}

	#resolveExit: (code: number) => void = () => undefined;

	get alive(): boolean {
		return this.#alive;
	}

	static async start(options: BwServeOptions, timeoutMs = 20_000): Promise<BwServe> {
		const dir = await mkdtemp(join(options.runtimeDir ?? (await vaultRuntimeRoot()), "jeffi-bw-"));
		await chmod(dir, 0o700);
		if (Buffer.byteLength(join(dir, "bw.sock")) >= 104) {
			await rm(dir, { recursive: true, force: true });
			throw new VaultError("bw_failed", "the bw socket path is too long");
		}
		const serve = new BwServe(options, dir);
		const deadline = Date.now() + timeoutMs;
		let exitCode: number | undefined;
		void serve.exited.then((code) => {
			exitCode = code;
		});
		while (Date.now() < deadline) {
			if (exitCode !== undefined) break;
			let isSocket = false;
			try {
				isSocket = (await lstat(serve.socketPath)).isSocket();
			} catch {
				/* not yet */
			}
			if (isSocket) {
				await chmod(serve.socketPath, 0o600);
				try {
					await serve.status();
					return serve;
				} catch {
					/* not answering yet */
				}
			}
			await new Promise((r) => setTimeout(r, 50));
		}
		await serve.kill();
		if (exitCode === 90) throw new VaultError("not_logged_in", NOT_LOGGED_IN);
		if (exitCode === 127) throw new VaultError("not_installed", NOT_INSTALLED);
		throw new VaultError("bw_failed", "bw serve did not open its private socket");
	}

	/** Raw request on the socket. Never rejects with response content. */
	rpc(path: string, method: string, input: unknown, timeoutMs: number): Promise<Reply> {
		if (!this.#alive) return Promise.reject(new VaultError("locked", "the vault is locked"));
		const body = input === undefined ? undefined : JSON.stringify(input);
		return new Promise<Reply>((resolve, reject) => {
			const req = request(
				{
					socketPath: this.socketPath,
					path,
					method,
					agent: false,
					headers: { Host: "localhost:8087", ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }) },
				},
				(res) => {
					const chunks: Buffer[] = [];
					let size = 0;
					res.on("data", (part: Buffer) => {
						size += part.length;
						if (size > 32 * 1024 * 1024) req.destroy();
						else chunks.push(part);
					});
					res.on("error", () => reject(new VaultError("bw_failed", "bw serve stopped answering")));
					res.on("end", () => {
						let parsed: unknown;
						try {
							parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
						} catch {
							parsed = undefined;
						}
						resolve({ status: res.statusCode ?? 0, body: parsed });
					});
				},
			);
			const timer = setTimeout(() => {
				req.destroy();
				reject(new VaultError("bw_failed", "bw serve did not answer in time"));
			}, timeoutMs);
			req.once("close", () => clearTimeout(timer));
			req.on("error", () => reject(new VaultError("bw_failed", "bw serve is unavailable")));
			req.end(body);
		});
	}

	/** One request at a time: bw serve is not built for concurrent mutations. */
	#serial<T>(work: () => Promise<T>): Promise<T> {
		const next = this.#queue.then(work);
		this.#queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/** `data` of a `{success: true, data}` reply; fixed-text errors otherwise. */
	async call<T = unknown>(path: string, method = "GET", body?: unknown, timeoutMs = 15_000): Promise<T> {
		return this.#serial(async () => {
			const reply = await this.rpc(path, method, body, timeoutMs);
			const parsed = reply.body as { success?: unknown; data?: T } | undefined;
			if (reply.status === 200 && parsed?.success === true) return parsed.data as T;
			if (reply.status === 404 || (reply.status === 400 && /^\/object\//.test(path) && method === "GET")) throw new VaultError("not_found", "not found in the vault");
			throw new VaultError("bw_failed", "Bitwarden rejected the vault operation");
		});
	}

	async status(): Promise<"locked" | "unlocked" | "unauthenticated"> {
		const reply = await this.rpc("/status", "GET", undefined, 5_000);
		const data = (reply.body as { success?: boolean; data?: { object?: string; template?: { status?: unknown } } } | undefined)?.data;
		const s = data?.template?.status;
		if (reply.status !== 200 || (s !== "locked" && s !== "unlocked" && s !== "unauthenticated")) throw new VaultError("bw_failed", "bw serve returned an invalid status");
		return s;
	}

	/** POST /unlock. The session string bw returns is dropped. */
	async unlock(password: string): Promise<void> {
		await this.#serial(async () => {
			const reply = await this.rpc("/unlock", "POST", { password }, 30_000);
			const parsed = reply.body as { success?: unknown } | undefined;
			if (reply.status === 200 && parsed?.success === true) return;
			throw new VaultError("wrong_password", "unlock failed: wrong master password?");
		});
	}

	async kill(): Promise<void> {
		if (this.#alive) {
			try {
				await this.rpc("/lock", "POST", undefined, 1_000);
			} catch {
				/* termination clears it anyway */
			}
			this.#proc.stdin?.end();
			this.#proc.kill("SIGTERM");
			const timer = setTimeout(() => this.#proc.kill("SIGKILL"), 2_000);
			await this.exited;
			clearTimeout(timer);
		}
		await rm(this.dir, { recursive: true, force: true });
	}
}
