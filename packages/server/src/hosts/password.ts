/**
 * SSH password login without the password ever being in argv, an environment variable, a log or a file.
 *
 * pi-env runs the system `ssh` with `BatchMode=yes` (no prompts) and opens several ssh processes per connection (detect
 * the platform, check/deploy its daemon, start it). So the server logs in ONCE with a connection master it starts itself, and
 * pi-env's ssh processes only ride on it:
 *
 *  1. A fresh 0700 directory under the server's private runtime dir (`jeffi-<uid>`, 0700, owner-checked) holds a 0600 unix
 *     socket, a one-time askpass helper (0700) and the master's control socket.
 *  2. The master: `ssh -o ControlMaster=yes -o ControlPath=<dir>/c -N` with password / keyboard-interactive only, one prompt,
 *     strict host-key checking against the server's known_hosts (same arguments as every other connection), and an
 *     environment of only PATH, HOME, `SSH_ASKPASS=<helper>` and `SSH_ASKPASS_REQUIRE=force`.
 *  3. ssh runs the helper for the password prompt. The helper connects to the socket and sends a random nonce (written
 *     into the helper file, 0700 in a 0700 dir) and the prompt; the server answers ONE request whose nonce matches and whose
 *     prompt asks for a password (never a host-key question, a passphrase or a one-time code), then closes and removes the
 *     socket. A second request, a wrong nonce or another prompt closes it too, unanswered. The password travels only over
 *     that socket and the helper's stdout pipe into ssh.
 *  4. pi-env gets an `ssh` wrapper that puts `-o ControlMaster=no -o ControlPath=<dir>/c` (and no auth methods at all) in
 *     front of its own options (ssh takes the first value of an option), so every one of its ssh processes is a client of
 *     the master and none can prompt or try another login.
 *  5. `close()` stops the master and removes the directory (vault locked, key lifetime over, host forgotten, shutdown).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { sshArguments, type SshTarget } from "@earendil-works/pi-env";
import { pathExists } from "../store/exists.ts";

export interface PasswordSession {
	/** The `ssh` program to give pi-env (rides on the master). */
	ssh: string;
	/** How many times the askpass helper was answered (1 after a login; tests check it). */
	readonly answered: number;
	/** Stops the master and removes the directory; resolves once it is gone. */
	close(): Promise<void>;
}

/** A prompt the helper may answer: ssh's password prompt, or a keyboard-interactive "Password:" question. */
const PASSWORD_PROMPT = /password[^\n]{0,40}:\s*$/i;
const NOT_A_PASSWORD = /passphrase|yes\/no|fingerprint|verification|one-time|otp|token|code/i;

/** `s` as one single-quoted POSIX shell word. */
export function shellQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Log in to `target` with `password` once; resolves when the master is up, rejects with ssh's (password-free) error. */
export async function startPasswordSession(
	target: Omit<SshTarget, "identityFile">,
	password: string,
	options: { runtimeDir: string; ssh?: string; timeoutMs?: number; node?: string },
): Promise<PasswordSession> {
	if (password === "" || /[\r\n]/.test(password)) throw new Error("the vault password is empty or has a line break; it cannot be used for an SSH login");
	const sshProgram = options.ssh ?? "ssh";
	const dir = await mkdtemp(join(options.runtimeDir, "pw-"));
	await chmod(dir, 0o700);
	const control = join(dir, "c");
	const socket = join(dir, "a.sock");
	if (/["\\\s$`'%]/.test(dir)) {
		await rm(dir, { recursive: true, force: true });
		throw new Error("the private runtime directory has unusual characters");
	}
	const nonce = randomBytes(32).toString("hex");
	let secret: string | undefined = password;
	let answered = 0;
	// The helper: Node, no dependencies. Reads nothing from the environment; sends nonce + prompt, prints the answer.
	const helperJs = join(dir, "askpass.cjs");
	await writeFile(
		helperJs,
		`"use strict";
const net = require("node:net");
const c = net.connect(${JSON.stringify(socket)});
let out = "";
c.on("connect", () => c.end(JSON.stringify({ nonce: ${JSON.stringify(nonce)}, prompt: String(process.argv[2] || "") }) + "\\n"));
c.on("data", (d) => { out += d.toString("utf8"); });
c.on("error", () => process.exit(1));
c.on("close", () => { if (out === "") process.exit(1); process.stdout.write(out); });
`,
		{ mode: 0o600 },
	);
	const helper = join(dir, "askpass");
	await writeFile(helper, `#!/bin/sh\nexec ${shellQuote(options.node ?? process.execPath)} ${shellQuote(helperJs)} "$@"\n`, { mode: 0o700 });

	const server: Server = createServer({ allowHalfOpen: true }, (conn) => {
		let input = "";
		conn.setTimeout(10_000, () => conn.destroy());
		conn.on("error", () => undefined);
		conn.on("data", (chunk: Buffer) => {
			input += chunk.toString("utf8");
			if (input.length > 4096) conn.destroy();
		});
		conn.on("end", () => {
			let ok = false;
			try {
				const req = JSON.parse(input.trim()) as { nonce?: unknown; prompt?: unknown };
				const given = Buffer.from(typeof req.nonce === "string" ? req.nonce : "");
				const want = Buffer.from(nonce);
				const prompt = typeof req.prompt === "string" ? req.prompt : "";
				ok = given.length === want.length && timingSafeEqual(given, want) && PASSWORD_PROMPT.test(prompt) && !NOT_A_PASSWORD.test(prompt) && secret !== undefined;
			} catch {
				ok = false;
			}
			const value = secret;
			if (ok && value !== undefined) {
				answered++;
				conn.end(value);
			} else conn.end();
			// One request, answered or not: the socket goes away.
			secret = undefined;
			server.close();
			void rm(socket, { force: true }).catch(() => undefined);
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socket, () => resolve());
	});
	await chmod(socket, 0o600);
	password = "";

	// The wrapper pi-env runs: a client of the master only (no login methods, no master of its own).
	const wrapper = join(dir, "ssh");
	await writeFile(
		wrapper,
		`#!/bin/sh\nexec ${shellQuote(sshProgram)} -o ControlMaster=no -o ControlPath=${shellQuote(control)} -o PubkeyAuthentication=no -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o BatchMode=yes "$@"\n`,
		{ mode: 0o700 },
	);

	const args = [
		"-o", "ControlMaster=yes",
		"-o", `ControlPath=${control}`,
		"-o", "ControlPersist=no",
		"-o", "BatchMode=no",
		"-o", "PubkeyAuthentication=no",
		"-o", "IdentitiesOnly=yes",
		"-o", "IdentityAgent=none",
		"-o", "PreferredAuthentications=keyboard-interactive,password",
		"-o", "NumberOfPasswordPrompts=1",
		"-N",
		...sshArguments({ ...target } as SshTarget),
	];
	const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", SSH_ASKPASS: helper, SSH_ASKPASS_REQUIRE: "force" };
	if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
	const master: ChildProcess = spawn(sshProgram, args, { env, stdio: ["ignore", "ignore", "pipe"], detached: false });
	let stderr = "";
	master.stderr?.on("data", (chunk: Buffer) => {
		if (stderr.length < 8192) stderr += chunk.toString("utf8");
	});
	let exited = false;
	master.on("exit", () => {
		exited = true;
	});
	master.on("error", () => {
		exited = true;
	});
	const cleanup = async (): Promise<void> => {
		secret = undefined;
		server.close();
		if (!exited) master.kill("SIGTERM");
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	};
	const deadline = Date.now() + (options.timeoutMs ?? 30_000);
	while (!(await pathExists(control))) {
		if (exited || Date.now() > deadline) {
			await cleanup();
			throw new PasswordLoginError(sshDiagnostic(stderr, exited));
		}
		await new Promise((r) => setTimeout(r, 40));
	}
	return {
		ssh: wrapper,
		get answered() {
			return answered;
		},
		close: cleanup,
	};
}

export class PasswordLoginError extends Error {
	override name = "PasswordLoginError";
}

/** ssh's own words (it never prints the password), one line, for the error. */
function sshDiagnostic(stderr: string, exited: boolean): string {
	const lines = stderr.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !/^Warning: Permanently added/.test(l));
	if (lines.some((l) => /REMOTE HOST IDENTIFICATION HAS CHANGED/.test(l))) return "HOST KEY CHANGED: refusing to connect";
	if (lines.some((l) => /Host key verification failed|No .* host key is known/.test(l))) return "host key not accepted yet";
	const denied = lines.find((l) => /Permission denied/.test(l));
	if (denied) return `Permission denied: the vault password was refused (${denied.replace(/^.*Permission denied\s*/, "").slice(0, 120)})`;
	return lines.at(-1)?.slice(0, 300) ?? (exited ? "ssh exited without logging in" : "the password login timed out");
}
