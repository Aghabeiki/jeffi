/** The plain `/bin/sh` environment with a fake `ssh` that runs the "remote" command line on this machine. */
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { HostKeyChangedError } from "@earendil-works/pi-env";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PlainShellEnv } from "../src/hosts/plain-shell.ts";
import { basicShell } from "../src/hosts/platform.ts";
import { removeDir, tempDir, waitFor } from "./helpers.ts";

/** The "remote" command line, run with bash: the runner needs `read -t`, which a `/bin/sh` here may not have. */
const REMOTE = "for last; do :; done\nlast=${last//\\/bin\\/sh/bash}";

let dir: string;
const lost: Error[] = [];

const script = async (name: string, body: string): Promise<string> => {
	const file = join(dir, name);
	await writeFile(file, `#!/usr/bin/env bash\n${body}\n`);
	await chmod(file, 0o700);
	return file;
};
const target = (ssh: string) => ({ host: "ap", hostKeyAlias: "ap", knownHostsFile: join(dir, "known_hosts"), ssh });
const env = (ssh: string) => new PlainShellEnv({ target: target(ssh), id: "ssh-sh:ap", cwd: dir, onLost: (error) => lost.push(error) });

async function run(shell: PlainShellEnv, command: string, options: { env?: Record<string, string>; timeout?: number } = {}, context = BACKGROUND_CONTEXT) {
	const out = { stdout: "", stderr: "" };
	const result = await shell.exec(command, { ...options, onOutput: (text, _context, info) => (out[info.stream] += text) }, context);
	return { result, ...out };
}

/** Whether a process still runs. A killed one stays listed as a zombie where nothing collects it, as in a container whose first process is no init. */
async function runs(pid: number): Promise<boolean> {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	return !/^State:\s+Z/m.test(await readFile(`/proc/${pid}/status`, "utf8").catch(() => ""));
}

let ssh: string;
beforeAll(async () => {
	dir = await tempDir("jeffi-plain-");
	ssh = await script("ssh", `printf '%s\\n' "$*" >> ${dir}/argv\n${REMOTE}\nexec bash -c "$last"`);
});
afterAll(async () => await removeDir(dir));

describe("PlainShellEnv", () => {
	it("returns the exit code with stdout and stderr apart, in the working directory", async () => {
		const got = await run(env(ssh), "pwd; echo bad >&2; exit 255");
		expect(got.result).toEqual({ ok: true, value: { exitCode: 255 } });
		expect(got.stdout).toBe(`${dir}\n`);
		expect(got.stderr).toBe("bad\n");
		expect(lost).toEqual([]);
	});

	it("keeps the end of its own watchdog out of the command's stderr, also on a slow machine", async () => {
		// The slow `kill` gives the runner's shell the time to notice that the watchdog died.
		const slow = await script("ssh-slow", `${REMOTE}\nkill() { builtin kill "$@"; sleep 0.05; }\nexport -f kill\nexec bash -c "$last"`);
		const got = await run(env(slow), "printf 'bad\\n' >&2");
		expect(got.result).toEqual({ ok: true, value: { exitCode: 0 } });
		expect(got.stderr).toBe("bad\n");
	});

	it("sends env and the command over stdin, never in ssh's arguments", async () => {
		const got = await run(env(ssh), 'echo "$TOKEN"', { env: { TOKEN: "s3cret'$(id)" } });
		expect(got.stdout).toBe("s3cret'$(id)\n");
		const argv = await readFile(join(dir, "argv"), "utf8");
		expect(argv).not.toContain("s3cret");
		expect(argv).not.toContain("TOKEN");
	});

	it("kills the command and its children on a timeout and on abort", async () => {
		for (const how of ["timeout", "aborted"] as const) {
			const pidFile = join(dir, how);
			const controller = new AbortController();
			const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
			const running = run(env(ssh), `sleep 30 & echo $! > ${pidFile}; wait`, how === "timeout" ? { timeout: 0.2 } : {}, context);
			if (how === "aborted") setTimeout(() => controller.abort(), 200);
			const { result } = await running;
			expect(result.ok ? "ok" : result.error.code).toBe(how);
			const pid = Number(await readFile(pidFile, "utf8"));
			// Killed is not yet gone: the kernel takes a moment, longer on a busy machine.
			await waitFor(async () => !(await runs(pid)), 500, "the killed child to be gone");
		}
	});

	it("takes a timeout with a fraction of a millisecond", async () => {
		const { result } = await run(env(ssh), "true", { timeout: 1.0001 });
		expect(result.ok).toBe(true);
	});

	it("refuses a bash-only command before ssh runs, and every file operation", async () => {
		const shell = env("/nonexistent/ssh");
		const { result } = await run(shell, "((rm -rf /srv))");
		expect(result.ok ? "" : result.error.message).toContain("basic /bin/sh");
		const read = await shell.readTextFile("/etc/hosts");
		expect(read.ok ? "" : read.error.message).toContain("only takes commands");
	});

	it("never puts what the command printed into the error of a dropped connection", async () => {
		// The connection drops after the command ran: its status line is lost and ssh exits with 255.
		const dropped = await script("ssh-dropped", `${REMOTE}\n{ bash -c "$last" 2>&1 1>&3 | sed -u '/^jeffi-exit-[0-9a-f]* [0-9]*$/d' >&2; } 3>&1\nexit 255`);
		const got = await run(env(dropped), 'echo "login with $TOKEN refused" >&2; echo "Host key verification failed." >&2', { env: { TOKEN: "s3cret-42" } });
		expect(got.result.ok ? "" : got.result.error.message).toBe("ssh ap failed: the connection ended");
		expect(got.stderr).toBe("login with s3cret-42 refused\nHost key verification failed.\n");
		expect(lost.splice(0).map((error) => error.constructor)).toEqual([Error]);
	});

	it("logs in at most four times at once to one server, and an abort ends the wait", async () => {
		const log = join(dir, "logins");
		const slow = await script("ssh-slow", `${REMOTE}\necho in >> ${log}; sleep 0.1; echo out >> ${log}\nexec bash -c "$last"`);
		const shells = [env(slow), env(slow)];
		const controller = new AbortController();
		const running = Array.from({ length: 8 }, (_, i) => run(shells[i % 2]!, "true"));
		const waiting = run(shells[0]!, "true", {}, withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
		controller.abort();
		expect((await waiting).result).toMatchObject({ ok: false, error: { code: "aborted" } });
		for (const got of await Promise.all(running)) expect(got.result.ok).toBe(true);
		let now = 0;
		let most = 0;
		for (const line of (await readFile(log, "utf8")).trim().split("\n")) most = Math.max(most, (now += line === "in" ? 1 : -1));
		expect(most).toBe(4);
	});

	it("counts the wait for a login place toward the timeout", async () => {
		const marker = join(dir, "ran");
		const hanging = await script("ssh-hanging", `sleep 0.6\n${REMOTE}\nexec bash -c "$last"`);
		const shell = env(hanging);
		const logins = Array.from({ length: 4 }, () => run(shell, "true"));
		const started = performance.now();
		const { result } = await run(shell, `touch ${marker}`, { timeout: 0.1 });
		expect(performance.now() - started).toBeLessThan(500);
		expect(result).toMatchObject({ ok: false, error: { code: "timeout" } });
		for (const got of await Promise.all(logins)) expect(got.result.ok).toBe(true);
		await expect(readFile(marker)).rejects.toThrow();
	});

	it("reports ssh itself failing as a lost host", async () => {
		const failing = await script("ssh-changed", "echo 'REMOTE HOST IDENTIFICATION HAS CHANGED' >&2\nexit 255");
		const { result } = await run(env(failing), "true");
		expect(result.ok).toBe(false);
		expect(lost).toEqual([expect.any(HostKeyChangedError)]);
	});
});

describe("basicShell", () => {
	const error = new Error("Unsupported remote architecture: mips");

	it("takes a Linux with a usable /bin/sh", async () => {
		const linux = await script("probe", "printf 'Linux\\nmips\\n/root\\n'");
		expect(await basicShell(error, target(linux))).toEqual({ arch: "mips", home: "/root" });
	});

	it("leaves a host whose /bin/sh has no `read -t` (dash) as unsupported", async () => {
		const old = await script("old-sh", `exec bash -c "read() { return 2; }; $2"`);
		const host = await script("probe-old", `for last; do :; done\nlast=\${last//\\/bin\\/sh/${old}}\nexec bash -c "$last"`);
		const usable = await script("probe-real", `${REMOTE}\nexec bash -c "$last"`);
		expect(await basicShell(error, target(usable))).toBeDefined();
		expect(await basicShell(error, target(host))).toBeUndefined();
	});

	it("leaves other systems, a failing probe and other errors as they were", async () => {
		const bsd = await script("probe-bsd", "printf 'FreeBSD\\nmips\\n/root\\n'");
		const none = await script("probe-none", "exit 127");
		expect(await basicShell(error, target(bsd))).toBeUndefined();
		expect(await basicShell(error, target(none))).toBeUndefined();
		expect(await basicShell(new Error("Permission denied"), target(bsd))).toBeUndefined();
	});
});
