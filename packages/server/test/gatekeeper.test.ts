/**
 * The gatekeeper (gatekeeper/) against the real Docker: the exact container it makes, stop and idempotency, the session
 * cap, the lifetime cap with no server at all, reaping on restart, foreign containers left alone, peer-uid refusal,
 * hostile input, and symlinks planted in the sessions volume. Skipped (loudly) without Docker, the image, or cargo.
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gatekeeperRequest } from "../src/browser/backend.ts";
import { waitFor } from "./helpers.ts";
import { docker, dockerProblem, IMAGE, LOCALE } from "./browser-helpers.ts";
import { createGatekeeper, type Gatekeeper, gatekeeperProblem, GK_LABEL, GK_SESSION_LABEL, sessionDirs } from "./gatekeeper-helpers.ts";

const problem = dockerProblem() ?? gatekeeperProblem();
if (problem !== undefined) console.warn(`\n[gatekeeper.test] SKIPPED: ${problem}\n`);

const gks: Gatekeeper[] = [];
const foreign: string[] = [];
afterEach(async () => {
	for (const id of foreign.splice(0)) docker(["rm", "-f", id]);
	for (const gk of gks.splice(0)) await gk.dispose();
});

async function gatekeeper(env: Record<string, string> = {}): Promise<Gatekeeper> {
	const gk = await createGatekeeper(env);
	gks.push(gk);
	return gk;
}

const ask = (gk: Gatekeeper, line: string) => gatekeeperRequest(gk.socket, line, 60_000);

/** Raw bytes in, whatever comes back (or "" if the gatekeeper just closed). */
function raw(socket: string, chunks: (string | Buffer)[], gapMs = 0): Promise<string> {
	return new Promise((resolve) => {
		const s = connect(socket);
		let out = "";
		s.on("data", (c) => (out += c.toString()));
		s.on("error", () => resolve(out));
		s.on("close", () => resolve(out));
		s.on("connect", async () => {
			for (const c of chunks) {
				if (s.destroyed) break;
				s.write(c);
				if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
			}
		});
	});
}

const inspect = (name: string) => JSON.parse(docker(["inspect", name]))[0];

describe.skipIf(problem !== undefined)("gatekeeper against Docker", { timeout: 120_000 }, () => {
	it("start makes exactly the hardened container; stop removes it; both are idempotent", async () => {
		const gk = await gatekeeper({ GK_MEMORY: "768m", GK_CPUS: "1.25", GK_PIDS_LIMIT: "300" });
		sessionDirs(gk, "c0000005");
		expect(await ask(gk, `start c0000005 ${LOCALE}`)).toEqual({ ok: true });
		expect(await ask(gk, `start c0000005 ${LOCALE}`)).toEqual({ ok: true });
		expect(gk.containers()).toHaveLength(1);
		const c = inspect(`jeffi-browser-${gk.instance}-c0000005`);
		const h = c.HostConfig;
		expect(h.NetworkMode).toBe("jeffi-browser-net");
		const net = JSON.parse(docker(["network", "inspect", "jeffi-browser-net"]))[0];
		// An ordinary IPv4 bridge (an open network on purpose); containers still cannot reach each other.
		expect([net.Driver, net.Internal, net.EnableIPv6]).toEqual(["bridge", false, false]);
		expect(net.Options["com.docker.network.bridge.enable_icc"]).toBe("false");
		expect(h.CapDrop).toEqual(["ALL"]);
		expect(h.CapAdd ?? []).toEqual([]);
		expect(h.Privileged).toBe(false);
		expect(h.ReadonlyRootfs).toBe(true);
		expect(h.SecurityOpt[0]).toBe("no-new-privileges");
		expect(h.SecurityOpt).toHaveLength(2);
		expect(h.SecurityOpt[1]).toMatch(/^seccomp=\{"defaultAction":"SCMP_ACT_ERRNO"/);
		expect(h.Tmpfs).toEqual({ "/tmp": "rw,nosuid,nodev,size=512m" });
		expect([h.Memory, h.MemorySwap, h.NanoCpus, h.PidsLimit]).toEqual([768 * 1024 * 1024, 768 * 1024 * 1024, 1_250_000_000, 300]);
		expect(c.Config.Env).toEqual(expect.arrayContaining(["TZ=UTC", "BROWSER_LANG=en-US"]));
		expect(h.AutoRemove).toBe(true);
		expect(h.IpcMode).toBe("private");
		expect(h.Binds ?? []).toEqual([]);
		expect(h.Devices ?? []).toEqual([]);
		expect(h.Mounts).toEqual([
			{ Type: "volume", Source: gk.volume, Target: "/run/jeffi", VolumeOptions: { NoCopy: true, Subpath: "c0000005/run" } },
			{ Type: "volume", Source: gk.volume, Target: "/files", VolumeOptions: { NoCopy: true, Subpath: "c0000005/files" } },
		]);
		expect(c.Mounts.map((m: { Type: string; Name: string; Destination: string }) => `${m.Type} ${m.Name} ${m.Destination}`).sort()).toEqual([`volume ${gk.volume} /files`, `volume ${gk.volume} /run/jeffi`]);
		expect(c.Config.User).toBe(`${process.getuid!()}:${process.getgid!()}`);
		expect(c.Config.User.startsWith("0:")).toBe(false);
		expect(c.Config.Image).toBe(IMAGE);
		expect(c.Config.Entrypoint).toEqual(["tini", "--", "/entrypoint.sh"]);
		expect(c.Config.Labels).toMatchObject({ [GK_LABEL]: gk.instance, [GK_SESSION_LABEL]: "c0000005" });
		expect(c.Config.Env).toEqual(expect.arrayContaining(["CHROMIUM_SANDBOX=1", "LIFETIME_S=7260"]));
		expect(c.NetworkSettings.Networks).not.toHaveProperty("bridge");
		expect(await ask(gk, "list")).toEqual({ ok: true, sessions: ["c0000005"] });
		expect(await ask(gk, "stop c0000005")).toEqual({ ok: true });
		expect(await ask(gk, "stop c0000005")).toEqual({ ok: true });
		expect(gk.containers()).toEqual([]);
		expect(await ask(gk, "list")).toEqual({ ok: true, sessions: [] });
	});

	it("stop answers only when a browser that is ending by itself is gone, and its name is free", async () => {
		const gk = await gatekeeper();
		sessionDirs(gk, "c0000006");
		for (let i = 0; i < 5; i++) {
			expect(await ask(gk, `start c0000006 ${LOCALE}`)).toEqual({ ok: true });
			docker(["kill", gk.containers()[0]!]);
			expect(await ask(gk, "stop c0000006")).toEqual({ ok: true });
			expect(gk.containers()).toEqual([]);
		}
	});

	it("refuses an image without the open-network label by name, and leaves no container behind", async () => {
		const gk = await gatekeeper({ GK_IMAGE: "alpine:3" });
		sessionDirs(gk, "c0000003");
		expect(await ask(gk, `start c0000003 ${LOCALE}`)).toEqual({ ok: false, error: "not a Jeffi browser image" });
		expect(gk.containers()).toEqual([]);
	});

	it("caps sessions, and GK_CHROMIUM_SANDBOX=0 drops only the seccomp profile", async () => {
		const gk = await gatekeeper({ GK_MAX_SESSIONS: "1", GK_CHROMIUM_SANDBOX: "0" });
		for (const s of ["c0000001", "c0000002"]) sessionDirs(gk, s);
		expect(await ask(gk, `start c0000001 ${LOCALE}`)).toEqual({ ok: true });
		expect(await ask(gk, `start c0000002 ${LOCALE}`)).toEqual({ ok: false, error: "too many sessions" });
		expect(await ask(gk, `start c0000001 ${LOCALE}`)).toEqual({ ok: true });
		const c = inspect(`jeffi-browser-${gk.instance}-c0000001`);
		expect(c.HostConfig.SecurityOpt).toEqual(["no-new-privileges"]);
		expect(c.Config.Env).toContain("CHROMIUM_SANDBOX=0");
		expect(await ask(gk, "stop c0000001")).toEqual({ ok: true });
		expect(await ask(gk, `start c0000002 ${LOCALE}`)).toEqual({ ok: true });
	});

	it("removes a container at its lifetime cap with no Jeffi at all, and reaps its leftovers on restart", async () => {
		const gk = await gatekeeper({ GK_LIFETIME_S: "10" });
		sessionDirs(gk, "c0000001");
		expect(await ask(gk, `start c0000001 ${LOCALE}`)).toEqual({ ok: true });
		expect(gk.containers()).toHaveLength(1);
		// Nobody is connected to the browser and nobody calls stop: the gatekeeper's sweep removes it (the in-container
		// backstop is at 70 s).
		await waitFor(() => gk.log().includes("lifetime: removed c0000001"), 40_000, "lifetime removal");
		expect(gk.containers()).toEqual([]);

		const gk2 = await gatekeeper();
		sessionDirs(gk2, "c0000002");
		expect(await ask(gk2, `start c0000002 ${LOCALE}`)).toEqual({ ok: true });
		await gk2.kill("SIGKILL");
		expect(gk2.containers()).toHaveLength(1);
		await gk2.start();
		expect(gk2.log()).toContain("removed 1 leftover(s)");
		expect(gk2.containers()).toEqual([]);
	});

	it("never touches a foreign container: a similar name without the label, or a spoofed label on another name", async () => {
		const gk = await gatekeeper();
		const similar = docker(["run", "-d", "--name", `jeffi-browser-${gk.instance}-c0000009`, "--network", "none", "--entrypoint", "sleep", IMAGE, "300"]);
		const spoofed = docker(["run", "-d", "--name", `gk-foreign-${gk.instance}`, "--label", `${GK_LABEL}=${gk.instance}`, "--label", `${GK_SESSION_LABEL}=c0000008`, "--network", "none", "--entrypoint", "sleep", IMAGE, "300"]);
		foreign.push(similar, spoofed);
		const alive = (id: string) => docker(["ps", "-q", "--no-trunc", "--filter", `id=${id}`]) === id;
		expect(await ask(gk, "list")).toEqual({ ok: true, sessions: [] });
		expect(await ask(gk, "stop c0000009")).toEqual({ ok: true });
		expect(await ask(gk, "stop c0000008")).toEqual({ ok: true });
		sessionDirs(gk, "c0000009");
		expect(await ask(gk, `start c0000009 ${LOCALE}`)).toEqual({ ok: false, error: "name in use" });
		await gk.kill("SIGKILL");
		await gk.start(); // reaps only its own
		expect(gk.log()).toContain("removed 0 leftover(s)");
		expect(alive(similar)).toBe(true);
		expect(alive(spoofed)).toBe(true);
	});

	it("refuses a peer with another uid (SO_PEERCRED), whatever it sends", async () => {
		const gk = await gatekeeper({ GK_ALLOW_UID: "4242" });
		sessionDirs(gk, "c0000001");
		expect(await ask(gk, `start c0000001 ${LOCALE}`)).toEqual({ ok: false, error: "not allowed" });
		expect(await ask(gk, "list")).toEqual({ ok: false, error: "not allowed" });
		expect(gk.containers()).toEqual([]);
		expect(gk.log()).toContain(`refused a connection from uid Some(${process.getuid!()})`);
	});

	it("survives hostile input without reaching Docker: traversal, junk, long lines, slow-loris, a connection flood", async () => {
		const gk = await gatekeeper();
		sessionDirs(gk, "c0000001");
		const bad = '{"error":"bad request","ok":false}\n';
		const lines = ["start ../../etc", "start c0000001/../x", "start /etc/passwd", "start C0000001", "start c0000001\r", "start c00\u000000001"].map((l) => `${l} ${LOCALE}\n`);
		// the locale is as strict as the session: a path, a flag, a separator, a wrong shape or a missing part never starts anything
		lines.push("start c0000001\n", "start c0000001 UTC\n", `start c0000001 ${LOCALE} --privileged\n`, "start c0000001 ../../etc/localtime en-US\n", "start c0000001 UTC en_US\n", "start c0000001 UTC;id en-US\n", "start c0000001 Europe/Amsterdam/ nl\n");
		lines.push("run alpine\n", "list\nlist\n", "\n", `start c0000001 ${LOCALE}\nstop c0000001\n`);
		for (const line of lines) {
			expect(await raw(gk.socket, [line]), JSON.stringify(line)).toBe(bad);
		}
		// A megabyte: refused after 128 bytes and closed (the writer may see the close before the answer).
		expect(["", bad]).toContain(await raw(gk.socket, ["x".repeat(1 << 20)]));
		expect(await raw(gk.socket, [Buffer.from([0xff, 0xfe, 0x00, 0x0a])])).toBe(bad);
		// Slow-loris: one byte at a time never completes a request; the connection is dropped at the 2 s deadline.
		const t = Date.now();
		expect(await raw(gk.socket, `start c0000001 ${LOCALE}\n`.split(""), 400)).toBe('{"error":"timeout","ok":false}\n');
		expect(Date.now() - t).toBeLessThan(8_000);
		// A flood: idle connections are served one after another and each times out; real requests queue behind them.
		const flood = await Promise.all([...Array.from({ length: 8 }, () => raw(gk.socket, [])), ...Array.from({ length: 40 }, () => raw(gk.socket, ["list\n"]))]);
		expect(flood.slice(0, 8).every((r) => r === "" || r.includes('"ok":false'))).toBe(true);
		expect(flood.slice(8).every((r) => r === '{"ok":true,"sessions":[]}\n')).toBe(true);
		expect(await ask(gk, "list")).toEqual({ ok: true, sessions: [] });
		expect(gk.containers()).toEqual([]);
	}, 180_000);

	it("a symlink planted in the sessions volume cannot redirect a mount outside it", async () => {
		const gk = await gatekeeper();
		const outside = join(gk.sessionsDir, "..", "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "secret"), "host secret");
		// The session directory itself, run/ and files/: absolute links and links that climb out of the volume.
		symlinkSync("/", join(gk.sessionsDir, "c0000001"));
		mkdirSync(join(gk.sessionsDir, "c0000002"));
		symlinkSync("/etc", join(gk.sessionsDir, "c0000002", "run"));
		mkdirSync(join(gk.sessionsDir, "c0000002", "files"));
		mkdirSync(join(gk.sessionsDir, "c0000003", "run"), { recursive: true });
		symlinkSync("../../outside", join(gk.sessionsDir, "c0000003", "files"));
		symlinkSync(outside, join(gk.sessionsDir, "c0000004"));
		for (const s of ["c0000001", "c0000002", "c0000003", "c0000004"]) {
			expect(await ask(gk, `start ${s} ${LOCALE}`), s).toEqual({ ok: false, error: "session directory missing or invalid" });
		}
		// A missing directory is refused the same way, and nothing was created.
		expect(await ask(gk, `start c0000005 ${LOCALE}`)).toEqual({ ok: false, error: "session directory missing or invalid" });
		expect(gk.containers()).toEqual([]);
		// A link that stays inside the volume resolves inside it: the mount can only show what the server can already write.
		sessionDirs(gk, "c0000006");
		writeFileSync(join(gk.sessionsDir, "c0000006", "files", "mine"), "x");
		mkdirSync(join(gk.sessionsDir, "c0000007", "run"), { recursive: true });
		symlinkSync("../c0000006/files", join(gk.sessionsDir, "c0000007", "files"));
		expect(await ask(gk, `start c0000007 ${LOCALE}`)).toEqual({ ok: true });
		const name = `jeffi-browser-${gk.instance}-c0000007`;
		expect(docker(["exec", name, "ls", "/files"]).split("\n")).toEqual(["downloads", "mine", "uploads"]);
		rmSync(outside, { recursive: true, force: true });
	});
});
