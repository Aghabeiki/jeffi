/**
 * Settings → Vault: log bw in with email + master password (+ two-step code, + new-device code), like `bw login` typed
 * in a terminal, but driven by the server with no TTY. Never talks to anything but the bw binary it is given.
 *
 * Why this one bw command runs WITHOUT `--nointeraction` (every other bw call keeps it):
 *  - `--code <code>` would put the two-step code in argv (visible to every local user in /proc/<pid>/cmdline);
 *  - bw has no flag at all for the new-device verification code: with `--nointeraction` it can only answer
 *    "Code is required." (bw 2026.11.1, login.command.ts).
 * So bw runs with a piped stdin (never a TTY) and the server answers bw's OWN prompts on that pipe: "Two-step login code:"
 * and "New device verification required. Enter OTP sent to login email:". Any other prompt (email, master password,
 * method list, SSO, API key) is never expected and kills bw at once; so do a 90 s step timeout, a 5 min overall
 * timeout, cancel and the server closing. bw therefore never hangs waiting for input.
 *
 * The master password: `--passwordfile` on a 0600 file in a fresh 0700 directory inside the server's private runtime root
 * (`<runtime>/jeffi-<uid>`, tmpfs where available, read-forbidden to the agent's tools by the guard). It is deleted at
 * bw's first prompt (bw has read it by then) or when bw exits, whichever comes first, and again on every exit path.
 * Chosen over `--passwordenv` because an environment variable stays readable in /proc/<pid>/environ for the child's
 * whole life (minutes while it waits for a code) and is inherited by anything bw spawns. The server keeps no copy of the
 * password after writing the file (the buffer is zeroed); a retry after a wrong code means typing it again.
 *
 * Output: stdout is ignored (on success bw prints a session key there, which the server must not keep: the vault is
 * unlocked later through `bw serve` with the master password, as before). stderr is read only to recognise prompts and
 * classify errors into fixed messages; it echoes what is typed (the code), so it is never logged, stored or surfaced.
 */
import type { VaultTwoFactorMethod, VaultLoginStep } from "@jeffi/shared/protocol";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { VaultError, vaultRuntimeRoot } from "./bw.ts";

export interface BwPasswordLoginOptions {
	bwPath: string;
	/** Already filtered by `bwEnvironment` (BITWARDENCLI_APPDATA_DIR set). */
	env: Record<string, string>;
	email: string;
	password: string;
	method: VaultTwoFactorMethod;
	/** Parent of the password file's directory; default the server's private runtime root. */
	runtimeDir?: string;
	/** Longest wait for bw's next prompt or exit after start / after an answer. */
	stepTimeoutMs?: number;
	/** bw is killed after this long in total (the owner never typed the code). */
	totalTimeoutMs?: number;
}

/** Fixed messages; bw's own output is never shown (it can echo input). */
export const LOGIN_ERRORS = {
	wrongPassword: "Bitwarden did not accept the email or master password (check both, and the server)",
	wrongCode: "Bitwarden did not accept that code; log in again to get a new one",
	method: "that two-step method is not set up on this Bitwarden account; choose another one",
	rateLimited: "Bitwarden is rate-limiting log ins; wait a few minutes and try again",
	captcha: "Bitwarden asks for a captcha, which Jeffi cannot show: log in with the API key instead",
	network: "Jeffi could not reach the Bitwarden server (check the server choice and the network)",
	updateAccount: "Bitwarden wants this account updated in the web vault first (master password or encryption); do that, then log in again",
	unexpected: "bw asked for something Jeffi cannot answer here; log in with the API key instead",
	timeout: "Bitwarden did not answer in time; try again",
	expired: "the log in waited too long for the code and was cancelled; log in again",
	cancelled: "the log in was cancelled",
	failed: "bw could not log in",
} as const;

const PROMPTS: { re: RegExp; kind: "two_factor" | "new_device" | "method" | "unexpected" }[] = [
	{ re: /Two-step login code:/, kind: "two_factor" },
	{ re: /New device verification required/, kind: "new_device" },
	{ re: /Two-step login method:/, kind: "method" },
	{ re: /\? (Email address|Master password|client_id|client_secret|Org SSO identifier|SSO)\b/i, kind: "unexpected" },
];

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes from inquirer
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const MAX_ERR = 64 * 1024;

/** The fixed message for a failed bw login, from what bw printed (never returned itself). */
export function classifyLoginError(stderr: string, afterCode: boolean): string {
	const text = stderr.replace(ANSI, "");
	if (/captcha/i.test(text)) return LOGIN_ERRORS.captcha;
	if (/rate limit|too many requests|\b429\b/i.test(text)) return LOGIN_ERRORS.rateLimited;
	if (/Invalid master password|Username or password is incorrect|Email address is invalid/i.test(text)) return LOGIN_ERRORS.wrongPassword;
	if (/Legacy encryption|update your master password|does not meet one or more of your organization policies/i.test(text)) return LOGIN_ERRORS.updateAccount;
	if (/No provider selected|No providers available|Invalid two-step login method/i.test(text)) return LOGIN_ERRORS.method;
	if (afterCode) return LOGIN_ERRORS.wrongCode;
	if (/FetchError|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|getaddrinfo|fetch failed|certificate/i.test(text)) return LOGIN_ERRORS.network;
	if (/two-step|token is invalid|invalid.*(code|otp|token)/i.test(text)) return LOGIN_ERRORS.wrongCode;
	return LOGIN_ERRORS.failed;
}

/** One `bw login <email> --passwordfile <f> --method <n>` child, waiting at most for one prompt at a time. */
export class BwPasswordLogin {
	readonly method: VaultTwoFactorMethod;
	readonly #child: ChildProcess;
	readonly #dir: string;
	readonly #stepTimeoutMs: number;
	#stderr = "";
	/** Where in stderr the current step's output starts (prompt detection looks only there). */
	#mark = 0;
	/** Prompt kinds already answered: inquirer echoes the answer under the same prompt text. */
	readonly #seen = new Set<string>();
	#answered = false;
	#exitCode: number | null | undefined;
	#failure: string | undefined;
	#waiter: { resolve: (s: VaultLoginStep) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | undefined;
	readonly #total: NodeJS.Timeout;
	#kind: "two_factor" | "new_device" | undefined;
	#expired = false;
	#onExit!: () => void;
	#wiped: Promise<void> | undefined;
	/** Resolves when bw has exited (any reason). */
	readonly exited = new Promise<void>((resolve) => {
		this.#onExit = resolve;
	});

	/** `dir` holds the password file `file` (written by `start` before bw is spawned). */
	private constructor(options: BwPasswordLoginOptions, dir: string, file: string) {
		this.method = options.method;
		this.#stepTimeoutMs = options.stepTimeoutMs ?? 90_000;
		this.#dir = dir;
		// Not `--nointeraction` (see the file comment); the email is checked by the caller (contains @, no leading -).
		const args = ["login", options.email, "--passwordfile", file, "--method", String(options.method)];
		try {
			this.#child = spawn(options.bwPath, args, { env: options.env, stdio: ["pipe", "ignore", "pipe"] });
		} catch {
			void this.#wipe();
			throw new VaultError("bw_failed", LOGIN_ERRORS.failed);
		}
		this.#child.stdin?.on("error", () => undefined);
		this.#child.stderr?.on("data", (c: Buffer) => {
			if (this.#stderr.length < MAX_ERR) this.#stderr += c.toString("utf8");
			this.#check();
		});
		this.#child.once("error", (error: NodeJS.ErrnoException) => {
			this.#failure = error.code === "ENOENT" ? "the Bitwarden CLI (bw) is not installed where Jeffi runs" : LOGIN_ERRORS.failed;
			this.#exitCode = 127;
			this.#finish();
		});
		this.#child.once("close", (code) => {
			this.#exitCode ??= code;
			this.#finish();
		});
		this.#total = setTimeout(() => {
			this.#expired = true;
			this.cancel(LOGIN_ERRORS.expired);
		}, options.totalTimeoutMs ?? 5 * 60_000);
		this.#total.unref?.();
	}

	/** Start bw; resolves at its first prompt (`code`) or when it is done. Rejects with a fixed-message VaultError. */
	static async start(options: BwPasswordLoginOptions): Promise<{ login: BwPasswordLogin; step: VaultLoginStep }> {
		const dir = await mkdtemp(join(options.runtimeDir ?? (await vaultRuntimeRoot()), "jeffi-login-"));
		const file = join(dir, "password");
		const secret = Buffer.from(`${options.password}\n`, "utf8");
		try {
			await chmod(dir, 0o700);
			await writeFile(file, secret, { mode: 0o600, flag: "wx" });
		} catch (error) {
			await rm(dir, { recursive: true, force: true });
			throw error;
		} finally {
			secret.fill(0);
		}
		const login = new BwPasswordLogin(options, dir, file);
		const step = await login.#next();
		return { login, step };
	}

	/** The prompt bw is waiting at, if any. */
	get kind(): "two_factor" | "new_device" | undefined {
		return this.#exitCode === undefined ? this.#kind : undefined;
	}

	/** bw was stopped by the overall timeout. */
	get expired(): boolean {
		return this.#expired;
	}

	get alive(): boolean {
		return this.#exitCode === undefined;
	}

	/** Answer bw's current prompt; resolves with the next step. The code is written to bw's stdin only. */
	answer(code: string): Promise<VaultLoginStep> {
		if (!this.alive || this.#kind === undefined) return Promise.reject(new VaultError("bad_request", "no log in is waiting for a code"));
		this.#seen.add(this.#kind);
		this.#kind = undefined;
		this.#answered = true;
		this.#mark = this.#stderr.length;
		const next = this.#next();
		this.#child.stdin?.write(`${code}\n`);
		return next;
	}

	/** Kill bw (idempotent); a pending wait rejects with `reason`. */
	cancel(reason: string = LOGIN_ERRORS.cancelled): void {
		this.#failure ??= reason;
		if (this.alive) this.#child.kill("SIGKILL");
		void this.#wipe();
	}

	#next(): Promise<VaultLoginStep> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => this.cancel(LOGIN_ERRORS.timeout), this.#stepTimeoutMs);
			this.#waiter = { resolve, reject, timer };
			this.#check();
			if (!this.alive) this.#finish();
		});
	}

	#settle(result: { step: VaultLoginStep } | { error: string }): void {
		const w = this.#waiter;
		if (!w) return;
		this.#waiter = undefined;
		clearTimeout(w.timer);
		// A step or a failure is reported only once the password file is gone.
		void (this.#wiped ?? Promise.resolve()).then(() => {
			if ("step" in result) w.resolve(result.step);
			else w.reject(new VaultError("bw_failed", result.error));
		});
	}

	/** Look for a prompt in the output since the last answer. */
	#check(): void {
		if (!this.alive || this.#kind !== undefined) return;
		const text = this.#stderr.slice(this.#mark).replace(ANSI, "");
		for (const p of PROMPTS) {
			if (this.#seen.has(p.kind) || !p.re.test(text)) continue;
			// bw has read the password file before any prompt: delete it now.
			void this.#wipe();
			if (p.kind === "two_factor" || p.kind === "new_device") {
				this.#kind = p.kind;
				this.#settle({ step: { step: "code", kind: p.kind } });
			} else this.cancel(p.kind === "method" ? LOGIN_ERRORS.method : LOGIN_ERRORS.unexpected);
			return;
		}
	}

	#finish(): void {
		if (this.alive) return;
		clearTimeout(this.#total);
		// `exited` settles once the login directory is gone.
		void this.#wipe().then(() => this.#onExit());
		if (this.#exitCode === 0 && this.#failure === undefined) return this.#settle({ step: { step: "done" } });
		this.#settle({ error: this.#failure ?? classifyLoginError(this.#stderr.slice(this.#answered ? this.#mark : 0), this.#answered) });
	}

	/** Remove the login directory (the password file in it); idempotent, never rejects. */
	#wipe(): Promise<void> {
		this.#wiped ??= rm(this.#dir, { recursive: true, force: true }).catch(() => undefined);
		return this.#wiped;
	}
}
