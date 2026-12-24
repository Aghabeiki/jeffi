/**
 * The real gatekeeper (gatekeeper/, built with cargo) against the real Docker, for gatekeeper.test.ts and the gatekeeper
 * runs of browser-docker.test.ts. Each instance gets its own label instance, control socket and sessions volume: a local
 * named volume bound to a temp directory, so the server (this test process) and the browsers share it as in production.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { arch } from "node:os";
import { join, resolve } from "node:path";
import { IMAGE } from "./browser-helpers.ts";
import { removeDir, tempDir } from "./helpers.ts";

export const GK_LABEL = "jeffi.gatekeeper";
export const GK_SESSION_LABEL = "jeffi.session";
const GK_DIR = resolve(import.meta.dirname, "..", "..", "..", "gatekeeper");
const TARGET = `${arch() === "arm64" ? "aarch64" : "x86_64"}-unknown-linux-musl`;

let built: string | undefined;
/** Why the gatekeeper cannot be built here, or undefined (builds it once per process; cargo is incremental). */
export function gatekeeperProblem(): string | undefined {
	if (built !== undefined) return undefined;
	const bin = process.env.GATEKEEPER_BIN ?? join(GK_DIR, "target", TARGET, "release", "gatekeeper");
	try {
		if (process.env.GATEKEEPER_BIN === undefined) execFileSync("cargo", ["build", "--release", "--locked", "--target", TARGET], { cwd: GK_DIR, stdio: "ignore", timeout: 300_000 });
		if (!existsSync(bin)) return `no gatekeeper binary at ${bin}`;
		built = bin;
		return undefined;
	} catch {
		return `cannot build the gatekeeper (cargo + rustup target ${TARGET})`;
	}
}

export interface Gatekeeper {
	socket: string;
	sessionsDir: string;
	volume: string;
	instance: string;
	env: Record<string, string>;
	log(): string;
	/** Containers carrying this instance's label (ids), any state. */
	containers(): string[];
	start(): Promise<void>;
	kill(signal?: NodeJS.Signals): Promise<void>;
	/** Stop the process, remove its containers, volume and directories. */
	dispose(): Promise<void>;
}

const sh = (args: string[]) => execFileSync("docker", args, { encoding: "utf8", timeout: 60_000 }).trim();

/** A gatekeeper for the tests; `start: false` leaves it down (call `start()` later). */
export async function createGatekeeper(env: Record<string, string> = {}, options: { start?: boolean } = {}): Promise<Gatekeeper> {
	const root = await tempDir("jeffi-gk-");
	const sessionsDir = join(root, "sessions");
	mkdirSync(sessionsDir, { mode: 0o700 });
	const instance = `t${randomBytes(6).toString("hex")}`;
	const volume = `jeffi-gk-test-${instance}`;
	sh(["volume", "create", "--driver", "local", "--opt", "type=none", "--opt", "o=bind", "--opt", `device=${sessionsDir}`, "--label", `${GK_LABEL}.test=1`, volume]);
	const uid = process.getuid?.() ?? 1000;
	const gid = process.getgid?.() ?? 1000;
	const fullEnv: Record<string, string> = {
		GK_SOCKET: join(root, "ctl", "gatekeeper.sock"),
		GK_ALLOW_UID: String(uid),
		GK_IMAGE: IMAGE,
		GK_VOLUME: volume,
		GK_USER: `${uid}:${gid}`,
		GK_INSTANCE: instance,
		GK_MAX_SESSIONS: "2",
		...env,
	};
	let child: ChildProcess | undefined;
	let log = "";
	const containers = () => sh(["ps", "-aq", "--no-trunc", "--filter", `label=${GK_LABEL}=${instance}`]).split("\n").filter(Boolean);
	const gk: Gatekeeper = {
		socket: fullEnv.GK_SOCKET!,
		sessionsDir,
		volume,
		instance,
		env: fullEnv,
		log: () => log,
		containers,
		async start() {
			const from = log.length;
			child = spawn(built!, [], { env: { PATH: process.env.PATH ?? "", ...fullEnv }, stdio: ["ignore", "ignore", "pipe"] });
			child.stderr!.on("data", (c: Buffer) => (log += c.toString()));
			const deadline = Date.now() + 15_000;
			while (!log.slice(from).includes("listening on")) {
				if (child.exitCode !== null) throw new Error(`gatekeeper exited ${child.exitCode}:\n${log}`);
				if (Date.now() > deadline) throw new Error(`gatekeeper did not start:\n${log}`);
				await new Promise((r) => setTimeout(r, 25));
			}
		},
		async kill(signal = "SIGTERM") {
			const c = child;
			if (c === undefined || c.exitCode !== null || c.signalCode !== null) return;
			const exited = new Promise((r) => c.once("exit", r));
			c.kill(signal);
			await exited;
		},
		async dispose() {
			await gk.kill("SIGKILL");
			const ids = containers();
			if (ids.length > 0) sh(["rm", "-f", ...ids]);
			try {
				sh(["volume", "rm", "-f", volume]);
			} catch {
				/* still in use by a container being removed */
			}
			await removeDir(root);
		},
	};
	if (options.start !== false) await gk.start();
	return gk;
}

/** The server's part of a session: the run/ and files/ directories in the sessions volume. */
export function sessionDirs(gk: Gatekeeper, session: string): void {
	for (const d of ["run", "files/downloads", "files/uploads"]) mkdirSync(join(gk.sessionsDir, session, d), { recursive: true, mode: 0o700 });
}
