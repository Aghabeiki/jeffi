import { spawn } from "node:child_process";
import { connect } from "node:net";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteGatekeeperBackend } from "../src/browser/remote-backend.ts";
import { removeDir, tempDir } from "./helpers.ts";

// Every spawn is recorded: a fake ssh that is started and killed at once may never get as far as leaving a trace.
vi.mock("node:child_process", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:child_process")>();
	return { ...real, spawn: vi.fn(real.spawn) };
});

let dir: string;
beforeEach(async () => {
	dir = await tempDir("jeffi-remote-stream-");
});
afterEach(async () => {
	await removeDir(dir);
});

/** A stand-in `ssh`: `put-upload` stores its stdin, `get-download` writes `$FAKE_DOWNLOAD_BYTES` bytes of "d". */
function fakeSsh(): string {
	const path = join(dir, "ssh");
	writeFileSync(
		path,
		`#!/bin/sh
while [ "$1" != "--" ]; do shift; done
shift 2
case "$1" in
  put-upload) cat > "${dir}/remote-upload" ;;
  connect) sleep 2 ;;
  get-download) head -c "$(cat "${dir}/download-bytes")" /dev/zero | tr '\\0' d ;;
  *) echo '{"ok":true}' ;;
esac
`,
	);
	chmodSync(path, 0o755);
	return path;
}

const backend = (maxDownloadBytes: number) =>
	new RemoteGatekeeperBackend({
		dataDir: dir,
		socketRoot: async () => join(dir, "sockets"),
		agentKey: async () => join(dir, "id"),
		remote: () => ({ host: "gk.example.com", port: 22, user: "gk", hostKey: "ssh-ed25519 AAAA" }),
		maxDownloadBytes: () => maxDownloadBytes,
		sshPath: fakeSsh(),
	});

describe("files across the remote gatekeeper", () => {
	it("pushes an upload as a stream and pulls a download straight into its file", async () => {
		const b = backend(10 * 1024 * 1024);
		const local = join(dir, "local.bin");
		writeFileSync(local, Buffer.alloc(6 * 1024 * 1024, 7));
		await b.pushUpload!("s", "local.bin", local);
		expect(statSync(join(dir, "remote-upload")).size).toBe(6 * 1024 * 1024);
		expect(readFileSync(join(dir, "remote-upload")).every((x) => x === 7)).toBe(true);

		writeFileSync(join(dir, "download-bytes"), String(5 * 1024 * 1024));
		const dest = join(dir, "pulled.bin");
		await b.pullDownload!("s", "guid", dest);
		expect(statSync(dest).size).toBe(5 * 1024 * 1024);
		expect(statSync(dest).mode & 0o777).toBe(0o600);
		expect(existsSync(`${dest}.part`)).toBe(false);
	});

	it("refuses a download over the limit and leaves no partial file", async () => {
		const b = backend(1024);
		writeFileSync(join(dir, "download-bytes"), String(256 * 1024));
		const dest = join(dir, "big.bin");
		await expect(b.pullDownload!("s", "guid", dest)).rejects.toThrow(/answered too much/);
		expect(readdirSync(dir).filter((n) => n.startsWith("big.bin"))).toEqual([]);
	});
});

describe("a connection that finishes setting up after stop()", () => {
	it("does not start an ssh (and its socket is closed)", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		let gated = false;
		let asked!: () => void;
		const waiting = new Promise<void>((resolve) => (asked = resolve));
		const b = new RemoteGatekeeperBackend({
			dataDir: dir,
			socketRoot: async () => join(dir, "sockets"),
			agentKey: async () => {
				if (gated) {
					asked();
					await gate;
				}
				return join(dir, "id");
			},
			remote: () => ({ host: "gk.example.com", port: 22, user: "gk", hostKey: "ssh-ed25519 AAAA" }),
			maxDownloadBytes: () => 1024,
			sshPath: fakeSsh(),
		});
		const session = await b.prepare("conv", { timeZone: "UTC", language: "en-US" });
		mkdirSync(session.socketDir, { recursive: true });
		await b.launch(session);
		gated = true;
		const socket = connect(join(session.socketDir, "cdp.sock"));
		socket.on("error", () => undefined);
		const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
		await waiting; // the server has accepted it and is waiting for the key
		const stopped = b.stop(session.name);
		gated = false;
		release();
		await stopped;
		await closed; // only the server closes it, once it has decided about the ssh
		expect(vi.mocked(spawn).mock.calls.filter(([, args]) => args.includes("connect"))).toEqual([]);
	});
});
