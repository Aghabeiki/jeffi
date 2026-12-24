/**
 * The remote gatekeeper (src/browser/remote-backend.ts) end to end: the server's `ssh` against the real
 * jeffi-gatekeeper-ssh image (OpenSSH + gk-shell), the real gatekeeper binary and real browser containers. The
 * browser reaches the test site on this host directly over its normal network (the bridge the gatekeeper creates); CDP and
 * VNC come back through gk-shell's `connect`. No forwarding is involved.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserRuntime } from "../src/browser/index.ts";
import { ensureAgentKey } from "../src/hosts/store.ts";
import { browserConfig, docker, dockerProblem, type Sites, startSites } from "./browser-helpers.ts";
import { createGatekeeper, type Gatekeeper, gatekeeperProblem } from "./gatekeeper-helpers.ts";
import { removeDir, tempDir } from "./helpers.ts";

const SSH_IMAGE = "jeffi-gatekeeper-ssh:1";

function sshImageProblem(): string | undefined {
	try {
		execFileSync("docker", ["image", "inspect", SSH_IMAGE], { stdio: "ignore", timeout: 15_000 });
		return undefined;
	} catch {
		return `the image ${SSH_IMAGE} is not available (build it with docker/gatekeeper-ssh/build.sh)`;
	}
}

const problem = dockerProblem() ?? gatekeeperProblem() ?? sshImageProblem();
if (problem !== undefined) console.warn(`\n[browser-remote.test] SKIPPED: ${problem}\n`);

const OTHER_HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

describe.skipIf(problem !== undefined)("remote browser gatekeeper over SSH", { timeout: 180_000 }, () => {
	let dataDir: string;
	let socketRoot: string;
	let keysDir: string;
	let sites: Sites;
	let gk: Gatekeeper;
	let sshContainer: string | undefined;
	let port = 0;
	let hostKey = "";
	const runtimes: BrowserRuntime[] = [];

	beforeAll(async () => {
		dataDir = await tempDir("jeffi-rbr-");
		socketRoot = await tempDir("rbr-");
		keysDir = await tempDir("rbr-keys-");
		sites = await startSites();
		gk = await createGatekeeper();
		const agentKey = await ensureAgentKey(dataDir);
		if (agentKey.publicKey === undefined) throw new Error(agentKey.error);
		sshContainer = docker([
			"run", "-d", "--rm", "--read-only",
			"--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=16m",
			"--tmpfs", "/run/sshd:rw,nosuid,nodev,noexec,mode=0755,size=4m",
			"--cap-drop", "ALL",
			...["CHOWN", "SETUID", "SETGID", "SYS_CHROOT", "DAC_OVERRIDE"].flatMap((cap) => ["--cap-add", cap]),
			"--security-opt", "no-new-privileges:true",
			"-p", "127.0.0.1::2222",
			"-e", `AUTHORIZED_KEY=${agentKey.publicKey}`,
			"-v", `${keysDir}:/etc/ssh/keys`,
			"-v", `${dirname(gk.socket)}:/run/gatekeeper`,
			"-v", `${gk.sessionsDir}:/sessions`,
			SSH_IMAGE,
		]);
		const deadline = Date.now() + 10_000;
		for (;;) {
			const out = spawnSync("docker", ["logs", sshContainer], { encoding: "utf8" });
			const logs = `${out.stdout}${out.stderr}`; // sshd -e logs to stderr
			const match = /\[gatekeeper-ssh\] host-key: (ssh-ed25519 \S+)/.exec(logs);
			if (match !== null && /Server listening/.test(logs)) {
				hostKey = match[1]!;
				break;
			}
			if (Date.now() > deadline) throw new Error(`gatekeeper-ssh did not start:\n${logs}`);
			await new Promise((r) => setTimeout(r, 100));
		}
		port = Number(/:(\d+)\s*$/m.exec(docker(["port", sshContainer, "2222/tcp"]))![1]);
	}, 60_000);

	afterAll(async () => {
		for (const runtime of runtimes) await runtime.close().catch(() => undefined);
		if (sshContainer !== undefined) execFileSync("docker", ["rm", "-f", sshContainer], { stdio: "ignore" });
		await gk?.dispose();
		await sites?.close();
		for (const dir of [dataDir, socketRoot, keysDir]) if (dir !== undefined) await removeDir(dir);
	}, 60_000);

	const runtime = (key: string): BrowserRuntime => {
		const config = browserConfig({ mode: "remote", remote: { host: "127.0.0.1", port, user: "gatekeeper", hostKey: key } });
		const created = new BrowserRuntime({ config, dataDir, socketRoot });
		runtimes.push(created);
		return created;
	};

	it("refuses a host whose key is not the pinned one", async () => {
		const why = await runtime(OTHER_HOST_KEY).manager.unavailable();
		expect(why).toBeTruthy();
		expect(gk.containers()).toEqual([]);
	});

	it("runs a browser behind the remote gatekeeper: the network is open, CDP and VNC out, downloads and uploads copied", async () => {
		const rt = runtime(hostKey);
		expect(await rt.manager.unavailable()).toBeUndefined();
		const { session } = await rt.manager.ensure("1");
		expect(gk.containers()).toHaveLength(1);

		// The browser sits on an ordinary Docker bridge: this host's address on it (the sites) is reached directly.
		const page = await session.navigate(`${sites.router}/welcome`);
		expect(page.error).toBeUndefined();
		expect(page.title).toBe("Router home");
		expect(sites.hits).toContain("router GET /welcome");

		// The remote x11vnc's RFB greeting, through `connect`.
		expect(session.screen).toBe(true);
		const greeting = await new Promise<string>((resolve, reject) => {
			const socket = connect(session.vncTarget()!.socketPath);
			socket.once("data", (chunk: Buffer) => {
				socket.destroy();
				resolve(chunk.subarray(0, 4).toString("latin1"));
			});
			socket.once("error", reject);
		});
		expect(greeting).toBe("RFB ");

		// The download lands on the remote host and is pulled into dataDir over SSH.
		const download = await session.download(`${sites.router}/report.csv`, 15_000);
		expect(download.state).toBe("completed");
		expect(download.name).toBe("report.csv");
		expect(readFileSync(rt.file("1", "downloads", "report.csv")!, "utf8")).toContain("router,ok");

		// An upload is pushed into the remote session's files/uploads.
		const local = join(dataDir, "upload-src");
		mkdirSync(local, { recursive: true });
		writeFileSync(join(local, "note.txt"), "uploaded over ssh\n");
		await rt.manager.backend.pushUpload!(session.name, "note with space.txt", join(local, "note.txt"));
		const remote = join(gk.sessionsDir, session.name, "files", "uploads", "note with space.txt");
		expect(existsSync(remote)).toBe(true);
		expect(readFileSync(remote, "utf8")).toBe("uploaded over ssh\n");

		await rt.close();
		expect(gk.containers()).toEqual([]);
	});
});
