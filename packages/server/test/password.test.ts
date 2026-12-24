/**
 * SSH password login (src/hosts/password.ts) against a throwaway sshd container this test starts and removes itself
 * (the rig's image, `rig/up.sh`; skipped when Docker or the image is missing). Checks:
 *  - the askpass helper is answered exactly once and pi-env's ssh processes ride on the master;
 *  - a wrong password is a clean error that does not carry the password;
 *  - the password is never in any process's argv or environment while the session is up;
 *  - end to end through the app: a first contact to user@127.0.0.1:<port> where the server's own key is refused logs in with
 *    a vault login item's password, remembers that credential, and the password is nowhere in the data dir (databases,
 *    known_hosts, audit log, transcript) or the runtime dir.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { acceptHostKey, connectSsh, RemoteExecutionEnv, scanHostKey } from "@earendil-works/pi-env";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { buildFauxModels } from "../src/harness/faux-script.ts";
import { PasswordLoginError, startPasswordSession } from "../src/hosts/password.ts";
import { HostStore } from "../src/hosts/store.ts";
import { TrustStore } from "../src/hosts/trust.ts";
import { lastAnswer, realGuard } from "./brain-helpers.ts";
import { removeDir, tempDir, testConfig, waitFor } from "./helpers.ts";
import { allFilesText, FOLDER_ID, MASTER, seedState, vaultSeed, writeFakeVault } from "./vault-helpers.ts";

const IMAGE = "jeffi-rig-sshd:latest";
const PASSWORD = `Pw-${process.pid}-Zq8!x#Kd`;
const USER = "pw";

function docker(...args: string[]): string {
	return execFileSync("docker", args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}
const dockerReady = (() => {
	try {
		docker("image", "inspect", IMAGE);
		return true;
	} catch {
		return false;
	}
})();

describe.skipIf(!dockerReady)("SSH password login (throwaway sshd container)", () => {
	const name = `jeffi-pwtest-${process.pid}-${Date.now()}`;
	let port = 0;
	const dirs: string[] = [];
	let app: App | undefined;

	beforeAll(async () => {
		docker(
			"run",
			"-d",
			"--rm",
			"--name",
			name,
			"-p",
			"127.0.0.1::22",
			"-e",
			"RIG_ROLE=lab",
			"-e",
			"RIG_PUBKEY=ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB4tPq0E1c1f8kq3mZr0Ff3HppJ8gC2YJmJzvF8nH0zA x",
			IMAGE,
		);
		port = Number(docker("port", name, "22").split("\n")[0]!.split(":").at(-1));
		// `none` auth makes sshd list the methods it accepts.
		const offers = (methods: RegExp, label: string) =>
			waitFor(
				() =>
					new Promise<true | undefined>((resolve) => {
						const args = ["-o", "PreferredAuthentications=none", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "ConnectTimeout=3", "-p", String(port), `${USER}@127.0.0.1`, "true"];
						execFile("ssh", args, { timeout: 5_000 }, (_error, _stdout, stderr) => resolve(methods.test(String(stderr)) ? true : undefined));
					}),
				20_000,
				label,
			);
		// Only once sshd answers: `docker run` returns earlier, and a HUP that reaches it before its handler is in place is
		// dropped (it is the container's pid 1), which leaves the old configuration for good.
		await offers(/Permission denied \(/, "sshd answers");
		// The password reaches the container over docker exec's stdin, never its argv.
		execFileSync(
			"docker",
			[
				"exec",
				"-i",
				"-u",
				"root",
				name,
				"bash",
				"-c",
				`adduser -D -s /bin/bash ${USER} >/dev/null; chpasswd >/dev/null 2>&1; sed -i "s/^AllowUsers ops$/AllowUsers ops ${USER}/" /etc/ssh/sshd_config.d/rig.conf; printf "PerSourcePenalties no\\nMatch User ${USER}\\n  PasswordAuthentication yes\\n" >> /etc/ssh/sshd_config.d/rig.conf; kill -HUP 1`,
			],
			{ input: `${USER}:${PASSWORD}\n` },
		);
		// Answering is not enough now either: the old process keeps answering (keys only) for a moment after the HUP.
		await offers(/Permission denied \([^)]*password/, "sshd offers password login");
	}, 60_000);

	afterAll(async () => {
		await app?.close();
		try {
			docker("rm", "-f", name);
		} catch {
			// already gone
		}
		for (const d of dirs) await removeDir(d);
	});

	async function trustedTarget() {
		const dir = await tempDir("jeffi-pw-");
		dirs.push(dir);
		const target = {
			host: "127.0.0.1",
			port,
			user: USER,
			knownHostsFile: join(dir, "known_hosts"),
			hostKeyAlias: "jeffi-t-test",
		};
		await acceptHostKey(target, (await scanHostKey(target)).lines);
		const runtimeDir = mkdtempSync(join(dir, "rt-"));
		return { dir, target, runtimeDir };
	}

	const processText = () => {
		let out = "";
		for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
			for (const file of ["cmdline", "environ"]) {
				try {
					out += readFileSync(`/proc/${pid}/${file}`, "latin1");
				} catch {
					// gone, or not ours
				}
			}
		}
		return out;
	};

	it("logs in once; pi-env's ssh rides on the master; the password is in no argv or environment", async () => {
		const { target, runtimeDir } = await trustedTarget();
		const session = await startPasswordSession(target, PASSWORD, {
			runtimeDir,
		});
		try {
			expect(session.answered).toBe(1);
			expect(processText()).not.toContain(PASSWORD);
			const { connection, remote } = await connectSsh({
				...target,
				ssh: session.ssh,
			});
			try {
				const env = new RemoteExecutionEnv({
					connection,
					id: "pw",
					cwd: remote.home,
				});
				expect(await env.exec(`[ "$(id -un)" = ${USER} ]`, {}, BACKGROUND_CONTEXT)).toEqual({ ok: true, value: { exitCode: 0 } });
				expect(await env.exec(`[ "$(id -un)" = root ]`, {}, BACKGROUND_CONTEXT)).toEqual({ ok: true, value: { exitCode: 1 } });
			} finally {
				connection.close();
			}
			// detect + deploy + serve: still one answer.
			expect(session.answered).toBe(1);
			expect(allFilesText(runtimeDir)).not.toContain(PASSWORD);
		} finally {
			await session.close();
		}
		expect(readdirSync(runtimeDir)).toEqual([]);
	}, 60_000);

	it("a wrong password is a clean error without the password, and leaves nothing behind", async () => {
		const { target, runtimeDir } = await trustedTarget();
		const wrong = `Wrong-${PASSWORD}`;
		const error = await startPasswordSession(target, wrong, {
			runtimeDir,
		}).then(
			() => new Error("logged in"),
			(e: unknown) => e as Error,
		);
		expect(error).toBeInstanceOf(PasswordLoginError);
		expect(error.message).toMatch(/Permission denied|refused/i);
		expect(error.message).not.toContain(wrong);
		expect(readdirSync(runtimeDir)).toEqual([]);
	}, 60_000);

	it("an unknown host key is never answered (strict checking), so no password is sent", async () => {
		const { dir, target, runtimeDir } = await trustedTarget();
		const error = await startPasswordSession({ ...target, knownHostsFile: join(dir, "empty_known_hosts") }, PASSWORD, { runtimeDir }).then(
			() => new Error("logged in"),
			(e: unknown) => e as Error,
		);
		expect(error.message).not.toBe("logged in");
		expect(error.message).toMatch(/host key/i);
		expect(error.message).not.toContain(PASSWORD);
	}, 60_000);

	it("end to end: a first contact logs in with a vault login's password; nothing stores or shows it", async () => {
		// The app's logs: everything it writes to the console or stdout/stderr during the test.
		let logs = "";
		const capture = (...args: unknown[]) => {
			logs += `${args.map(String).join(" ")}\n`;
		};
		const spies = [
			vi.spyOn(console, "log").mockImplementation(capture),
			vi.spyOn(console, "warn").mockImplementation(capture),
			vi.spyOn(console, "error").mockImplementation(capture),
			vi.spyOn(console, "info").mockImplementation(capture),
		];
		const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (capture(chunk), true));
		const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (capture(chunk), true));
		try {
			const dataDir = await tempDir("jeffi-pw-app-");
			const appDir = await tempDir("jeffi-pw-bw-");
			dirs.push(dataDir, appDir);
			writeFakeVault(
				appDir,
				seedState([
					{
						id: "item-pw",
						type: 1,
						name: "pw on test box",
						folderId: FOLDER_ID,
						login: {
							username: USER,
							password: PASSWORD,
							uris: [{ match: null, uri: `ssh://127.0.0.1:${port}` }],
						},
					},
				]),
			);
			const config = testConfig(dataDir, []);
			app = await startApp({
				config,
				guard: realGuard(dataDir),
				vault: vaultSeed(dataDir, appDir),
				port: 0,
				bind: "127.0.0.1",
				modelSetup: buildFauxModels("scripted-1"),
				webDist: join(dataDir, "no-web"),
				onReport: () => undefined,
			});
			await app.runtime.vault!.unlock(MASTER);
			const target = `${USER}@127.0.0.1:${port}`;
			const conversation = (await app.runtime.conversation(app.runtime.rootId))!;
			const submission = await conversation.submit({ type: "input", content: `run ${target} id -un`, requestId: "pw-1" }, BACKGROUND_CONTEXT);
			const pending = await waitFor(() => app!.runtime.approvals.list()[0], 30_000, "first-contact card");
			expect(pending.firstContact!.credentials.map((c) => c.id)).toEqual(["agent-key", "vault-password:item-pw"]);
			await app.runtime.approvals.answer(pending.id, "allow_once", undefined);
			await submission.wait(BACKGROUND_CONTEXT);
			expect(await lastAnswer(app, app.runtime.rootId as number)).toBe(`On ${target}: \`${USER}\``);
			// The approval made it a host "approved in chat", logging in with that login item's password.
			const store = new HostStore(dataDir);
			try {
				expect(store.list()).toEqual([expect.objectContaining({ user: USER, address: "127.0.0.1", port, source: "owner-chat", identity: expect.stringMatching(/^vault-password:/) })]);
			} finally {
				store.close();
			}
			// A second command rides on the remembered credential: no card.
			const second = await conversation.submit(
				{
					type: "input",
					content: `run ${target} uname -s`,
					requestId: "pw-2",
				},
				BACKGROUND_CONTEXT,
			);
			await second.wait(BACKGROUND_CONTEXT);
			expect(app.runtime.approvals.list()).toEqual([]);
			expect(await lastAnswer(app, app.runtime.rootId as number)).toBe(`On ${target}: \`Linux\``);
			expect(processText()).not.toContain(PASSWORD);

			// The machine's host key changes (reinstall, or someone in the middle): the next connection is refused, no
			// card is shown, nothing is re-trusted, and the stored key stays.
			const knownBefore = readFileSync(join(dataDir, "ssh", "known_hosts"), "utf8");
			execFileSync("docker", ["exec", "-u", "root", name, "sh", "-c", "rm -f /etc/ssh/ssh_host_*; ssh-keygen -A >/dev/null; kill -HUP 1; pkill -u " + USER + " || true"]);
			await waitFor(
				async () => {
					try {
						await scanHostKey({ host: "127.0.0.1", port, user: USER, knownHostsFile: "/dev/null", hostKeyAlias: "probe" });
						return true;
					} catch {
						return undefined;
					}
				},
				20_000,
				"sshd back with new keys",
			);
			app.runtime.hosts.closePrivileged();
			const third = await conversation.submit({ type: "input", content: `run ${target} id -un`, requestId: "pw-3" }, BACKGROUND_CONTEXT);
			await third.wait(BACKGROUND_CONTEXT);
			expect(app.runtime.approvals.list()).toEqual([]);
			expect(await lastAnswer(app, app.runtime.rootId as number)).toMatch(/HOST KEY CHANGED: refusing to connect|different SSH host key/);
			expect(readFileSync(join(dataDir, "ssh", "known_hosts"), "utf8")).toBe(knownBefore);
			const after = new TrustStore(dataDir);
			try {
				expect(after.keys()).toHaveLength(1);
			} finally {
				after.close();
			}
			expect(processText()).not.toContain(PASSWORD);
			await app.close();
			app = undefined;
			// Databases, known_hosts, the audit log and the transcript: no password anywhere in the data dir.
			expect(existsSync(join(dataDir, "audit"))).toBe(true);
			expect(allFilesText(dataDir)).not.toContain(PASSWORD);
		} finally {
			for (const spy of [...spies, out, err]) spy.mockRestore();
		}
		expect(logs).not.toContain(PASSWORD);
	}, 120_000);
});
