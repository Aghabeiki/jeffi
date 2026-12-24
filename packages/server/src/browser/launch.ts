/**
 * Bring-up of one browser's directories and its CDP pipe: the fresh socket directory with the VNC password file, the
 * hand-over to the container's user, and the wait for the container's DevTools socket. `BrowserSession.start` (session.ts) calls these.
 */
import { chown, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionDirs } from "./backend.ts";
import { connectPipe } from "./cdp.ts";
import { pathExists } from "../store/exists.ts";
import { newVncPassword, VNC_PASSWORD_FILE } from "./vnc.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * the server as root runs a direct container as nobody (65534): give it the paths it must use. A no-op otherwise, and for a
 * gatekeeper or remote browser (its files belong to the gatekeeper's user, or to the remote host).
 */
export async function handOver(path: string, enabled: boolean): Promise<void> {
	if (enabled && typeof process.getuid === "function" && process.getuid() === 0) await chown(path, 65534, 65534);
}

/** A fresh socket directory (with the screen's VNC password), downloads/, uploads/ and the shots directory. Returns the VNC password. */
export async function prepareDirs(dirs: SessionDirs, shotsDir: string): Promise<string> {
	const { socketDir, filesDir } = dirs;
	// A fresh socket directory: a stale cdp.sock from an earlier browser must not be mistaken for this one's.
	await rm(socketDir, { recursive: true, force: true });
	await mkdir(socketDir, { recursive: true, mode: 0o700 });
	for (const dir of [join(filesDir, "downloads"), join(filesDir, "uploads"), shotsDir]) await mkdir(dir, { recursive: true, mode: 0o700 });
	// The screen's VNC password: read once by the container's x11vnc, which deletes the file (entrypoint.sh).
	const password = newVncPassword();
	await writeFile(join(socketDir, VNC_PASSWORD_FILE), `${password}\n`, { mode: 0o600 });
	for (const path of [socketDir, join(socketDir, VNC_PASSWORD_FILE), filesDir, join(filesDir, "downloads"), join(filesDir, "uploads")]) await handOver(path, dirs.handOver === true);
	return password;
}

/** Wait for the container's DevTools socket and connect to it; undefined when the socket never appeared in 30 s. */
export async function connectCdp(socketDir: string, now: () => number): Promise<Awaited<ReturnType<typeof connectPipe>> | undefined> {
	const cdpSock = join(socketDir, "cdp.sock");
	const deadline = now() + 30_000;
	while (!(await pathExists(cdpSock))) {
		if (now() > deadline) return undefined;
		await sleep(100);
	}
	for (let attempt = 0; ; attempt++) {
		try {
			return await connectPipe(cdpSock);
		} catch (error) {
			if (attempt > 40) throw error;
			await sleep(100);
		}
	}
}
