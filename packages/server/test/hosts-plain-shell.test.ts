/**
 * A host pi-env ships no helper for, for real: Alpine's busybox `ash` behind dropbear, no bash, `uname -m` saying mips.
 * The image is built from the rig's (rig/image, already here after rig/up.sh) plus dropbear; skipped without it.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HostManager } from "../src/hosts/manager.ts";
import { TrustStore } from "../src/hosts/trust.ts";
import { removeDir, tempDir } from "./helpers.ts";

const BASE = "jeffi-rig-sshd:latest";
const IMAGE = "jeffi-test-dropbear:latest";
const DOCKERFILE = `FROM ${BASE}
RUN apk add --no-cache dropbear && apk del bash coreutils procps util-linux \\
 && rm -f /bin/uname && printf '#!/bin/sh\\n[ "$1" = -m ] && echo mips || exec /bin/busybox uname "$@"\\n' > /bin/uname && chmod 755 /bin/uname \\
 && sed -i 's|^\\(ops:.*:\\)/bin/bash$|\\1/bin/sh|' /etc/passwd && adduser -D admin && echo 'admin:x9' | chpasswd && echo 'ops:x9' | chpasswd \\
 && mkdir /etc/dropbear/keys && dropbearkey -t ed25519 -f /etc/dropbear/keys/host
ENTRYPOINT ["/bin/sh", "-c", "while :; do dropbear -F -E -s -r /etc/dropbear/keys/host; sleep 0.2; done"]
`;

const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 });
function build(): string | undefined {
	if (docker("image", "inspect", BASE).status !== 0) return `no ${BASE} image (run rig/up.sh)`;
	const built = spawnSync("docker", ["build", "-q", "-t", IMAGE, "-"], { input: DOCKERFILE, encoding: "utf8", timeout: 120_000 });
	return built.status === 0 ? undefined : `the dropbear image did not build: ${built.stderr.slice(-300)}`;
}
const skip = build();
if (skip !== undefined) console.warn(`skipping plain-shell host tests: ${skip}`);

describe.skipIf(skip !== undefined)("a mips host with busybox ash and dropbear", () => {
	const name = `jeffi-test-ap-${process.pid}`;
	let dir: string;
	let hosts: HostManager;
	let trust: TrustStore;
	let env: ExecutionEnv;

	const root = (command: string) => docker("exec", name, "sh", "-c", command).stdout;
	const sleepers = () => root("ps -o args | grep '^sleep 3[0-9][0-9]' || true").trim();

	async function run(on: ExecutionEnv, command: string, options: { env?: Record<string, string>; timeout?: number } = {}, context: Context = BACKGROUND_CONTEXT) {
		const out = { stdout: "", stderr: "" };
		const result = await on.exec(command, { ...options, onOutput: (text, _context, info) => (out[info.stream] += text) }, context);
		return { result, ...out };
	}

	beforeAll(async () => {
		dir = await tempDir("jeffi-ap-");
		for (const user of ["ops", "admin"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, user)]);
		execFileSync("docker", ["run", "-d", "--rm", "--name", name, "-p", "127.0.0.1::22", IMAGE]);
		for (const user of ["ops", "admin"]) {
			const home = `/home/${user}`;
			docker("cp", join(dir, `${user}.pub`), `${name}:/tmp/${user}.pub`);
			root(`mkdir -p ${home}/.ssh && cp /tmp/${user}.pub ${home}/.ssh/authorized_keys && chown -R ${user} ${home} && chmod 700 ${home}/.ssh && chmod 600 ${home}/.ssh/authorized_keys`);
		}
		const port = Number(docker("port", name, "22/tcp").stdout.trim().split(":").pop());
		await writeFile(join(dir, "unused"), "");
		trust = new TrustStore(dir);
		hosts = new HostManager({
			hosts: [{ name: "ap", host: "127.0.0.1", port, user: "ops", tier: "lab", tags: [], identityFile: join(dir, "ops"), vaultIdentity: "ap-admin", privilegedUser: "admin" }],
			dataDir: dir,
			trust,
			privileged: async () => ({ ssh: "ssh", identityFile: join(dir, "admin"), expiresAt: Date.now() + 60_000 }),
		});
		await vi.waitFor(() => hosts.scan("ap"), { timeout: 15_000, interval: 200 });
		await hosts.accept("ap");
		env = await hosts.env("ap");
	}, 180_000);

	afterAll(async () => {
		await hosts?.close();
		docker("rm", "-f", name);
		if (dir !== undefined) await removeDir(dir);
	});

	it("connects, says it has a basic shell, and runs commands", async () => {
		expect(hosts.list()[0]).toMatchObject({ status: "connected", platform: expect.stringContaining("linux/mips (commands only") });
		const got = await run(env, "command -v bash || echo no-bash; pwd; echo bad >&2; exit 3");
		expect(got).toMatchObject({ result: { ok: true, value: { exitCode: 3 } }, stdout: "no-bash\n/home/ops\n", stderr: "bad\n" });
	});

	it("delivers large output whole", async () => {
		const got = await run(env, "seq 1 200000");
		expect(got.result.ok).toBe(true);
		expect(got.stdout.endsWith("199999\n200000\n")).toBe(true);
		expect(got.stdout.split("\n")).toHaveLength(200_001);
	});

	it("kills the command and its children on a timeout", async () => {
		const { result } = await run(env, "sleep 301 & sleep 302 | cat", { timeout: 1 });
		expect(result.ok ? "ok" : result.error.code).toBe("timeout");
		await expect.poll(sleepers, { timeout: 3000 }).toBe("");
	});

	it("kills them on abort, and when ssh itself dies", async () => {
		const controller = new AbortController();
		const running = run(env, "sleep 303 & sleep 304", {}, withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
		await expect.poll(sleepers, { timeout: 5000 }).toContain("sleep 304");
		controller.abort();
		expect((await running).result.ok).toBe(false);
		await expect.poll(sleepers, { timeout: 3000 }).toBe("");

		const orphan = run(env, "sleep 305 & sleep 306");
		await expect.poll(sleepers, { timeout: 5000 }).toContain("sleep 306");
		spawnSync("pkill", ["-KILL", "-P", String(process.pid), "-x", "ssh"]);
		expect((await orphan).result.ok).toBe(false);
		await expect.poll(sleepers, { timeout: 3000 }).toBe("");
		env = await hosts.env("ap");
	});

	it("leaves a detached background process alone, and does not wait for it", async () => {
		const { result } = await run(env, "sleep 307 >/dev/null 2>&1 &");
		expect(result).toEqual({ ok: true, value: { exitCode: 0 } });
		expect(sleepers()).toBe("sleep 307");
		root("pkill -f 'sleep 307' || killall sleep");
	});

	it("keeps env and stdin secrets out of every process list", async () => {
		const running = run(env, `printf '%s' "$PIPED" | { unset PIPED; cat; sleep 2; echo " $TOKEN"; }`, { env: { TOKEN: "tok-en-42", PIPED: "pa ss'word" } });
		await expect.poll(() => root("ps -o args"), { timeout: 5000 }).toContain("sleep 2");
		const remote = root("cat /proc/[0-9]*/cmdline | tr '\\0' ' '");
		const local = spawnSync("ps", ["-eo", "args"], { encoding: "utf8" }).stdout;
		for (const list of [remote, local]) expect(list).not.toMatch(/tok-en-42|pa ss'word/);
		expect((await running).stdout).toBe("pa ss'word tok-en-42\n");
	});

	it("refuses a bash-only command before it reaches the host, and reading a file", async () => {
		const { result } = await run(env, "((touch /tmp/ran))");
		expect(result.ok ? "" : result.error.message).toContain("basic /bin/sh");
		expect(root("ls /tmp")).not.toContain("ran");
		const read = await env.readTextFile("/etc/passwd", BACKGROUND_CONTEXT);
		expect(read.ok ? "" : read.error.code).toBe("not_supported");
		await expect(hosts.process("ap", "observer", ["true"], () => undefined)).rejects.toThrow("vault_sudo and MCP servers");
	});

	it("uses the privileged identity on its own connection", async () => {
		const privileged = await hosts.env("ap", "privileged");
		expect((await run(privileged, "id -un")).stdout).toBe("admin\n");
		expect((await run(env, "id -un")).stdout).toBe("ops\n");
	});

	it("knows what it refuses before a card is shown", () => {
		expect(hosts.refusal("ap", "bash", "((x))")).toContain("basic /bin/sh");
		expect(hosts.refusal("ap", "vault_sudo", "id")).toContain("vault_sudo and MCP servers");
		expect(hosts.refusal("ap", "bash", "uci show")).toBeUndefined();
	});

	it("keeps privileged commands running when an observer login is refused", async () => {
		const privileged = await hosts.env("ap", "privileged");
		const running = run(privileged, "sleep 2; echo done");
		await expect.poll(() => root("ps -o args"), { timeout: 5000 }).toContain("sleep 2");
		root("mv /home/ops/.ssh/authorized_keys /tmp/ops.keys");
		expect((await run(env, "true")).result.ok).toBe(false);
		root("mv /tmp/ops.keys /home/ops/.ssh/authorized_keys");
		expect((await running).stdout).toBe("done\n");
	});

	it("refuses a changed host key", async () => {
		root("rm /etc/dropbear/keys/host && dropbearkey -t ed25519 -f /etc/dropbear/keys/host >/dev/null && killall dropbear");
		await expect.poll(async () => ((await run(env, "true")).result.ok ? "ran" : (hosts.status("ap") ?? "")), { timeout: 10_000 }).toBe("untrusted");
		await expect(hosts.env("ap")).rejects.toThrow(/not been accepted|different SSH host key/);
		await expect(hosts.env("ap", "privileged")).rejects.toThrow(/not been accepted|different SSH host key/);
	});
});
