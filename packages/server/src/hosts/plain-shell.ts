/**
 * The execution environment of a Linux host pi-env ships no helper for (a MIPS access point): each command runs with the
 * system `ssh`, the same arguments as every other connection, through the host's `/bin/sh`. Commands only; the file
 * tools are refused.
 *
 * The command line of `ssh`, here and on the host, is fixed. The script (`env`, `cwd`, the command) goes over stdin, so
 * a secret is never in `ps`. stdin then stays open as the command's lifeline: when it ends (timeout, abort, a lost
 * connection, Jeffi gone) the host kills the command's process group.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { err, ExecutionError, type ExecutionEnv, FileError, ok, type Result, type ShellExecOptions, type ShellExecResult } from "@earendil-works/pi-durable/env";
import { HostKeyChangedError, HostKeyUnknownError, sshArguments, type SshConnectOptions } from "@earendil-works/pi-env";
import { firstLine } from "../first-line.ts";
import { shRefusal } from "../guard/index.ts";

/** What the model is told about such a host. */
export const BASIC_SHELL_NOTE = "This machine has only a basic /bin/sh (no bash) and takes commands only: no read, write, edit or ls.";

const NO_FILES = "This machine only takes commands (basic /bin/sh): use `bash` with `cat`, `ls` and so on instead of the file tools.";

/** Why such a host does not run `command`, in words for the model; undefined when it does. */
export function basicShellRefusal(command: string): string | undefined {
	const refusal = shRefusal(command);
	return refusal === undefined ? undefined : `Not run: this machine has a basic /bin/sh, not bash, and it would read ${refusal} differently. Write the command in plain POSIX sh.`;
}

/**
 * Runs on the host. Line 1 of stdin: the script's bytes, the word that marks the runner's own lines, the seconds after
 * which the host kills the command by itself. The command gets a session of its own (`setsid`), so one kill reaches its
 * children. `<word> go` says the login is over and the command starts: what comes after it is the command's, never a
 * diagnostic of `ssh`. The watchdog is waited for once it is killed: bash would else report its death among that.
 */
const RUNNER = `IFS=' ' read -r n m t || exit 125
s=$(head -c "$n"; echo .)
s=\${s%.}
exec 3<&0
echo "$m go" >&2
setsid /bin/sh -c 'c=$(cat); exec </dev/null; eval "$c"' 3<&- <<J_END &
$s
J_END
p=$!
( read -t "$t" -r _ <&3; kill -9 -"$p" || kill -9 "$p" ) >/dev/null 2>&1 &
w=$!
wait "$p"
r=$?
{ kill -9 "$w"; wait "$w"; } 2>/dev/null
echo "$m $r" >&2`;

const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** Secrets arrive in variables; a `printf` that is a program would put them in its command line. */
const BUILTIN_PRINTF = `case $(type printf) in *builtin*) ;; *) echo 'Jeffi: not run: printf is not built into this shell, so a secret could show in the process list.' >&2; exit 126;; esac`;

/** How long output may trail the exit status, and how long a kill may take before `ssh` itself is killed. */
const QUIET_MS = 250;
const TRAILING_MS = 2000;
const STOP_MS = 3000;
/** Without a timeout the host still ends a command whose connection went silently dead, after a day. */
const MAX_SECONDS = 86_400;

/** An SSH server with few resources (dropbear) refuses logins beyond about five at once from one address. */
const MAX_LOGINS = 4;

/** The logins under way to one server, shared by its identities. */
class Logins {
	#free = MAX_LOGINS;
	readonly #waiting: Array<() => void> = [];

	/** Waits for a free place; the returned function gives it back (once). Undefined when `signal` fired first. */
	take(signal: AbortSignal): Promise<(() => void) | undefined> {
		return new Promise((resolve) => {
			const abort = () => {
				this.#waiting.splice(this.#waiting.indexOf(enter), 1);
				resolve(undefined);
			};
			const enter = () => {
				signal.removeEventListener("abort", abort);
				this.#free--;
				let held = true;
				resolve(() => {
					if (!held) return;
					held = false;
					this.#free++;
					this.#waiting.shift()?.();
				});
			};
			if (signal.aborted) return resolve(undefined);
			if (this.#free > 0) return enter();
			this.#waiting.push(enter);
			signal.addEventListener("abort", abort, { once: true });
		});
	}
}

const logins = new Map<string, Logins>();

function loginsOf(target: SshConnectOptions): Logins {
	const key = `${target.host}:${target.port ?? 22}`;
	let own = logins.get(key);
	if (own === undefined) logins.set(key, (own = new Logins()));
	return own;
}

export interface PlainShellOptions {
	target: SshConnectOptions;
	id: string;
	cwd: string;
	/** `ssh` itself failed: the host is gone, or its key is not the trusted one. */
	onLost: (error: Error) => void;
}

function scriptOf(command: string | readonly string[], cwd: string, env: Record<string, string>): string {
	const lines = Object.entries(env).map(([name, value]) => {
		if (!/^[A-Za-z_]\w*$/.test(name)) throw new ExecutionError("unknown", `"${name}" is not a usable environment variable name`);
		return `export ${name}=${quote(value)}`;
	});
	if (lines.length > 0) lines.unshift(BUILTIN_PRINTF);
	lines.push(`cd -- ${quote(cwd)} || exit 1`, typeof command === "string" ? command : command.map(quote).join(" "));
	return lines.join("\n");
}

function sshError(host: string, stderr: string): Error {
	if (/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(stderr)) return new HostKeyChangedError(`The host key of ${host} changed`);
	if (/Host key verification failed|No .* host key is known/.test(stderr)) return new HostKeyUnknownError(`The host key of ${host} is not trusted`);
	return new Error(`ssh ${host} failed: ${firstLine(stderr.trim()) || "the connection ended"}`);
}

export class PlainShellEnv implements ExecutionEnv {
	readonly id: string;
	cwd: string;
	readonly #options: PlainShellOptions;
	readonly #running = new Set<() => void>();
	/** Ends the calls still waiting for their login. */
	#closing = new AbortController();

	constructor(options: PlainShellOptions) {
		this.#options = options;
		this.id = options.id;
		this.cwd = options.cwd;
	}

	async exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
		const signal = context.abortSignal;
		if (signal?.aborted) return err(new ExecutionError("aborted", "aborted"));
		const refusal = typeof command === "string" ? basicShellRefusal(command) : undefined;
		if (refusal !== undefined) return err(new ExecutionError("unknown", refusal));
		let script: string;
		try {
			script = scriptOf(command, options?.cwd ? posix.resolve(this.cwd, options.cwd) : this.cwd, options?.env ?? {});
		} catch (error) {
			return err(error as ExecutionError);
		}
		const { target, onLost } = this.#options;
		const closing = this.#closing.signal;
		const timeout = options?.timeout;
		// One deadline for the whole call: the wait for a login place counts too.
		const deadline = timeout === undefined ? undefined : AbortSignal.timeout(Math.ceil(timeout * 1000));
		const loggedIn = await loginsOf(target).take(AbortSignal.any([closing, signal, deadline].filter((one) => one !== undefined)));
		if (loggedIn === undefined) {
			const late = deadline?.aborted && !signal?.aborted && !closing.aborted;
			return err(late ? new ExecutionError("timeout", `timeout:${timeout}`) : new ExecutionError("aborted", "aborted"));
		}
		const marker = `jeffi-exit-${randomBytes(12).toString("hex")}`;
		const seconds = timeout === undefined ? MAX_SECONDS : Math.min(MAX_SECONDS, Math.ceil(timeout) + 10);
		const child = spawn(target.ssh ?? "ssh", [...sshArguments(target), `exec /bin/sh -c ${quote(RUNNER)}`], { stdio: ["pipe", "pipe", "pipe"] });

		return new Promise((resolve) => {
			let stopped: ExecutionError | undefined;
			let exitCode: number | undefined;
			let diagnostics = "";
			let started = false;
			let held = "";
			const timers: NodeJS.Timeout[] = [];
			const later = (ms: number, run: () => void) => {
				const timer = setTimeout(run, ms);
				timers.push(timer);
				return timer;
			};
			// Ending stdin makes the host kill the command; ssh is killed only when the host does not answer.
			const stop = (why: ExecutionError) => {
				if (stopped !== undefined || exitCode !== undefined) return;
				stopped = why;
				child.stdin.end();
				later(STOP_MS, () => child.kill("SIGKILL"));
			};
			const abort = () => stop(new ExecutionError("aborted", "aborted"));
			const cleanup = () => abort();
			const expire = () => stop(new ExecutionError("timeout", `timeout:${timeout}`));
			const emit = (text: string, stream: "stdout" | "stderr") => {
				if (text === "" || stopped?.code === "callback_error") return;
				try {
					options?.onOutput?.(text, context, { stream });
				} catch (error) {
					stop(new ExecutionError("callback_error", (error as Error).message, error as Error));
				}
			};
			let quiet: NodeJS.Timeout | undefined;
			const trail = () => {
				if (exitCode === undefined) return;
				clearTimeout(quiet);
				quiet = later(QUIET_MS, () => child.kill("SIGKILL"));
			};
			const out = new TextDecoder();
			const errors = new TextDecoder();
			child.stdout.on("data", (bytes: Buffer) => {
				emit(out.decode(bytes, { stream: true }), "stdout");
				trail();
			});
			child.stderr.on("data", (bytes: Buffer) => {
				let text = held + errors.decode(bytes, { stream: true });
				held = "";
				const go = started ? -1 : text.indexOf(`${marker} go\n`);
				if (go !== -1) {
					started = true;
					loggedIn();
					diagnostics += text.slice(0, go);
					text = text.slice(0, go) + text.slice(go + marker.length + 4);
				}
				const status = exitCode === undefined ? new RegExp(`${marker} (\\d+)\n`).exec(text) : null;
				if (status !== null) {
					exitCode = Number(status[1]);
					text = text.slice(0, status.index) + text.slice(status.index + status[0].length);
					// A background process that kept the output open must not hold the call.
					later(TRAILING_MS, () => child.kill("SIGKILL"));
				} else if (exitCode === undefined) {
					// Hold back what could be the start of the status line.
					let at = text.indexOf("j", Math.max(0, text.length - marker.length - 5));
					while (at !== -1 && !`${marker} `.startsWith(text.slice(at, at + marker.length + 1))) at = text.indexOf("j", at + 1);
					if (at !== -1) {
						held = text.slice(at);
						text = text.slice(0, at);
					}
				}
				if (!started && diagnostics.length < 4000) diagnostics += text;
				emit(text, "stderr");
				trail();
			});
			child.stdin.on("error", () => undefined); // ssh ended before the script did (EPIPE): its exit says why.

			const finish = (result: Result<ShellExecResult, ExecutionError>) => {
				loggedIn();
				for (const timer of timers) clearTimeout(timer);
				signal?.removeEventListener("abort", abort);
				deadline?.removeEventListener("abort", expire);
				this.#running.delete(cleanup);
				resolve(result);
			};
			child.on("error", (error) => finish(err(new ExecutionError("spawn_error", error.message, error))));
			child.on("close", (code) => {
				emit(out.decode(), "stdout");
				emit(held + errors.decode(), "stderr");
				if (stopped !== undefined) return finish(err(stopped));
				if (exitCode !== undefined) return finish(ok({ exitCode }));
				const error = sshError(target.host, started ? diagnostics : diagnostics + held);
				if (code === 255) onLost(error);
				finish(err(new ExecutionError("unknown", code === 255 ? error.message : `The command's shell on ${target.host} ended without an exit status (${code ?? "killed"})`, error)));
			});

			signal?.addEventListener("abort", abort, { once: true });
			this.#running.add(cleanup);
			deadline?.addEventListener("abort", expire, { once: true });
			child.stdin.write(`${Buffer.byteLength(script)} ${marker} ${seconds}\n${script}`);
		});
	}

	/** Ends every command still running (the connection is dropped, or Jeffi shuts down). */
	async cleanup(): Promise<void> {
		this.#closing.abort();
		this.#closing = new AbortController();
		for (const stop of [...this.#running]) stop();
	}

	async absolutePath(path: string): Promise<Result<string, FileError>> {
		return ok(posix.resolve(this.cwd, path));
	}

	async joinPath(parts: string[]): Promise<Result<string, FileError>> {
		return ok(posix.join(...parts));
	}

	#noFiles<T>(path?: string): Promise<Result<T, FileError>> {
		return Promise.resolve(err(new FileError("not_supported", NO_FILES, path)));
	}

	readTextFile = (path: string) => this.#noFiles<string>(path);
	openTextLineReader = (path: string) => this.#noFiles<never>(path);
	readTextLines = (path: string) => this.#noFiles<string[]>(path);
	readBinaryFile = (path: string) => this.#noFiles<Uint8Array>(path);
	openBinaryReader = (path: string) => this.#noFiles<never>(path);
	writeFile = (path: string) => this.#noFiles<void>(path);
	appendFile = (path: string) => this.#noFiles<void>(path);
	truncateFile = (path: string) => this.#noFiles<void>(path);
	flushFile = (path: string) => this.#noFiles<void>(path);
	flushDir = (path: string) => this.#noFiles<void>(path);
	renameFile = (path: string) => this.#noFiles<void>(path);
	fileInfo = (path: string) => this.#noFiles<never>(path);
	listDir = (path: string) => this.#noFiles<never>(path);
	openDirReader = (path: string) => this.#noFiles<never>(path);
	watch = () => this.#noFiles<never>();
	canonicalPath = (path: string) => this.#noFiles<string>(path);
	exists = (path: string) => this.#noFiles<boolean>(path);
	createDir = (path: string) => this.#noFiles<void>(path);
	remove = (path: string) => this.#noFiles<void>(path);
	createTempDir = () => this.#noFiles<string>();
	createTempFile = () => this.#noFiles<string>();
}
