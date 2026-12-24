/**
 * The Docker CLI, for the browser containers only. The server needs `docker` on PATH (or `browser.dockerPath`) and access to
 * the daemon (the docker group, or DOCKER_HOST); nothing else in the server uses Docker.
 *
 * Every container the server starts carries `jeffi.browser=<instance>`, where the instance is derived from the server's
 * data dir: start-up reaps only its own instance's leftovers (after a crash), never another server's browsers.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { BrowserConfig } from "./config.ts";
import type { BrowserLocale } from "./locale.ts";

export type DockerResult = { code: number; stdout: string; stderr: string };
export type DockerRunner = (args: string[], options?: { timeoutMs?: number }) => Promise<DockerResult>;

export const LABEL = "jeffi.browser";
export const LABEL_CONVERSATION = "jeffi.conversation";
export const LABEL_STARTED = "jeffi.started";
/**
 * The browser containers' network: a dedicated, ordinary (not `--internal`) Docker bridge with inter-container
 * communication disabled and IPv4 only. The browser's network is open on purpose: Chromium resolves names
 * with Docker's resolver and connects directly, the LAN included, so WebRTC (UDP) and WebSockets work like on any machine.
 * Containers cannot reach each other (icc off). No IPv6: a dual-stack site never stalls on an address the host cannot route.
 */
export const BROWSER_NETWORK = "jeffi-browser-net";
/** The label of an image that talks to the network itself (docker/browser/Dockerfile). */
export const IMAGE_NETWORK_LABEL = "jeffi.browser.network";

export function dockerRunner(dockerPath: string): DockerRunner {
	return (args, options = {}) =>
		new Promise((resolveRun) => {
			execFile(dockerPath, args, { timeout: options.timeoutMs ?? 60_000, maxBuffer: 4 * 1024 * 1024, env: process.env }, (error, stdout, stderr) => {
				const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 127;
				resolveRun({ code, stdout: String(stdout), stderr: String(stderr || (error && code === 127 ? error.message : "")) });
			});
		});
}

/** Stable per data dir: two server instances (tests, e2e, the real one) never touch each other's browsers. */
export function instanceId(dataDir: string): string {
	return createHash("sha256").update(resolve(dataDir)).digest("hex").slice(0, 12);
}

export function containerName(instance: string, conversationId: string, nonce: string): string {
	return `jeffi-browser-${instance}-${conversationId}-${nonce}`;
}

/** Why the browser cannot start (no docker, no daemon, no image, an image that is not the browser's), or undefined. */
export async function availability(run: DockerRunner, image: string): Promise<string | undefined> {
	const result = await run(["image", "inspect", "--format", `{{index .Config.Labels "${IMAGE_NETWORK_LABEL}"}}`, image], { timeoutMs: 15_000 });
	if (result.code === 0) {
		if (result.stdout.trim() === "open") return undefined;
		return `the image ${image} is not a Jeffi browser image. Build it with docker/browser/build.sh and use it`;
	}
	if (result.code === 127 || /ENOENT|not found/i.test(result.stderr) && !/No such image/i.test(result.stderr)) return "the docker CLI is not available to Jeffi";
	if (/No such image|not found/i.test(result.stderr)) return `the browser image ${image} is not built (run docker/browser/build.sh)`;
	if (/permission denied|Cannot connect|Is the docker daemon running/i.test(result.stderr)) return `Jeffi cannot reach the Docker daemon (${result.stderr.trim().split("\n")[0]})`;
	return `docker failed: ${result.stderr.trim().split("\n")[0] || `exit ${result.code}`}`;
}

/**
 * A memoized, idempotent `() => Promise<void>` that guarantees the browser network exists before a container is started.
 * Concurrent calls share one in-flight promise; a rejection clears it so the next call retries.
 */
export function createBrowserNetworkEnsurer(run: DockerRunner): () => Promise<void> {
	let ready: Promise<void> | undefined;
	const ensure = async (): Promise<void> => {
		const inspect = async () => {
			const result = await run(["network", "inspect", BROWSER_NETWORK], { timeoutMs: 15_000 });
			if (result.code !== 0) return undefined;
			const parsed = JSON.parse(result.stdout) as { Driver?: string; Internal?: boolean; EnableIPv6?: boolean; Options?: Record<string, string> }[];
			return parsed[0];
		};
		let existing = await inspect();
		if (existing === undefined) {
			// A concurrent start may have created it first; the create then fails and the re-inspect below still succeeds.
			await run(["network", "create", "--driver", "bridge", "-o", "com.docker.network.bridge.enable_icc=false", BROWSER_NETWORK], { timeoutMs: 15_000 });
			existing = await inspect();
		}
		if (existing?.Driver !== "bridge" || existing.Internal === true || existing.EnableIPv6 === true || existing.Options?.["com.docker.network.bridge.enable_icc"] !== "false") {
			throw new Error(`${BROWSER_NETWORK} must be a normal (not --internal) IPv4-only Docker bridge with com.docker.network.bridge.enable_icc=false`);
		}
	};
	return () =>
		(ready ??=
			ensure().catch((error) => {
				ready = undefined;
				throw error;
			}));
}

/** Remove every container of this instance (all of them at start-up, or one conversation's). Returns how many. */
export async function reap(run: DockerRunner, instance: string, conversationId?: string): Promise<number> {
	const filters = ["--filter", `label=${LABEL}=${instance}`, ...(conversationId === undefined ? [] : ["--filter", `label=${LABEL_CONVERSATION}=${conversationId}`])];
	const list = await run(["ps", "-aq", ...filters], { timeoutMs: 20_000 });
	if (list.code !== 0) return 0;
	const ids = list.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
	if (ids.length === 0) return 0;
	await run(["rm", "-f", ...ids], { timeoutMs: 30_000 });
	return ids.length;
}

export interface RunSpec {
	name: string;
	instance: string;
	conversationId: string;
	config: BrowserConfig;
	/** Host directory with the two sockets (mounted at /run/jeffi). */
	socketDir: string;
	/** Host directory of this conversation's files (mounted at /files): downloads/, uploads/. */
	filesDir: string;
	/** Container uid:gid (the server's own, so sockets and files need no chmod). */
	user: string;
	lifetimeS: number;
	/** The owner's clock and language (TZ, BROWSER_LANG). */
	locale: BrowserLocale;
}

/** `docker run` arguments: the browser network (open, containers isolated from each other), non-root, no capabilities, read-only root, bounded memory/CPU/pids. */
export function runArgs(spec: RunSpec): string[] {
	const { config } = spec;
	return [
		"run",
		"-d",
		"--rm",
		"--name",
		spec.name,
		"--label",
		`${LABEL}=${spec.instance}`,
		"--label",
		`${LABEL_CONVERSATION}=${spec.conversationId}`,
		"--label",
		`${LABEL_STARTED}=${Date.now()}`,
		"--network",
		BROWSER_NETWORK,
		"--user",
		spec.user,
		"--cap-drop",
		"ALL",
		"--security-opt",
		"no-new-privileges",
		"--read-only",
		"--tmpfs",
		"/tmp:rw,nosuid,nodev,size=512m",
		"--memory",
		config.memory,
		"--memory-swap",
		config.memory,
		"--cpus",
		String(config.cpus),
		"--pids-limit",
		String(config.pidsLimit),
		"-e",
		`WIDTH=${config.viewport.width}`,
		"-e",
		`HEIGHT=${config.viewport.height}`,
		"-e",
		`LIFETIME_S=${spec.lifetimeS}`,
		"-e",
		`TZ=${spec.locale.timeZone}`,
		"-e",
		`BROWSER_LANG=${spec.locale.language}`,
		"-v",
		`${spec.socketDir}:/run/jeffi`,
		"-v",
		`${spec.filesDir}:/files`,
		config.image,
	];
}
