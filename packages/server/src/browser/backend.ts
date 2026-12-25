/**
 * Where browser containers come from. Everything above this (sessions, CDP, grants, live view,
 * vault fills, idle shutdown, session caps) is shared; only starting, stopping and reconciling containers differs.
 *
 * - `direct`: the server runs `docker run` itself (docker.ts). For the server on a host with Docker access, and for the tests.
 * - `gatekeeper`: the server has no Docker access at all. It asks the gatekeeper (gatekeeper/, a small static binary that
 *   alone holds the Docker socket) over a Unix socket: `start <session>`, `stop <session>`, `list`. The gatekeeper
 *   decides everything about the container; the server only prepares `<sessionsDir>/<session>/run` (the two sockets) and
 *   `<sessionsDir>/<session>/files` in the sessions volume the two share, which the gatekeeper mounts by volume subpath.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import type { BrowserMode } from "@jeffi/shared/protocol";
import type { BrowserConfig } from "./config.ts";
import { availability, containerName, createBrowserNetworkEnsurer, type DockerRunner, instanceId, reap, runArgs } from "./docker.ts";
import type { BrowserLocale } from "./locale.ts";
import { BrowserRefusal } from "./actions.ts";

export interface SessionDirs {
	/** Container name (direct) or gatekeeper session id: what `stop` takes. */
	name: string;
	/** The two sockets (mounted at /run/jeffi). Short: Unix socket paths are limited to ~108 bytes. */
	socketDir: string;
	/** downloads/ and uploads/ (mounted at /files). */
	filesDir: string;
	/** The owner's clock and language the container starts with (locale.ts). */
	locale: BrowserLocale;
	/** Direct backend only: the container runs as another uid (nobody when the server is root), so its paths are chowned to it. */
	handOver?: true;
}

export interface BrowserBackend {
	readonly kind: "direct" | "gatekeeper" | "remote";
	/** One line for the boot log. */
	describe(): string;
	/** Directories and name for a new session of this conversation. */
	prepare(conversationId: string, locale: BrowserLocale): Promise<SessionDirs>;
	/** The conversation's files directory (downloads served to the owner), whether or not a browser runs. */
	filesDir(conversationId: string): string;
	/** Start the container (the directories exist). Throws BrowserRefusal. */
	launch(session: SessionDirs, conversationId: string): Promise<void>;
	stop(name: string): Promise<void>;
	/** Remove what an earlier server left behind. Returns how many, or undefined when the backend could not be asked. */
	reconcile(): Promise<number | undefined>;
	/** Why browsers cannot start now, or undefined. */
	unavailable(): Promise<string | undefined>;
	/** Whether the session has a VNC screen, when the backend knows better than the socket directory (remote). */
	hasScreen?(name: string): boolean;
	/** Copy a local upload into the session's /files/uploads (remote: the container is on another host). */
	pushUpload?(name: string, filename: string, localPath: string): Promise<void>;
	/** Copy a finished download from the session's /files/downloads/<guid> to `localDestPath` (remote). */
	pullDownload?(name: string, guid: string, localDestPath: string): Promise<void>;
	/** Delete a canceled download on the backend's side (remote). */
	removeDownload?(name: string, guid: string): Promise<void>;
}

export class DirectBackend implements BrowserBackend {
	readonly kind = "direct";
	readonly instance: string;
	readonly #run: DockerRunner;
	readonly #config: BrowserConfig;
	readonly #dataDir: string;
	readonly #socketRoot: () => Promise<string>;
	readonly #ensureNetwork: () => Promise<void>;

	constructor(options: { config: BrowserConfig; run: DockerRunner; dataDir: string; socketRoot: () => Promise<string> }) {
		this.#config = options.config;
		this.#run = options.run;
		this.#dataDir = resolve(options.dataDir);
		this.#socketRoot = options.socketRoot;
		this.instance = instanceId(this.#dataDir);
		this.#ensureNetwork = createBrowserNetworkEnsurer(options.run);
	}

	describe(): string {
		return this.#config.image;
	}

	async prepare(conversationId: string, locale: BrowserLocale): Promise<SessionDirs> {
		const nonce = randomBytes(4).toString("hex");
		return { name: containerName(this.instance, conversationId, nonce), socketDir: join(await this.#socketRoot(), `b-${nonce}`), filesDir: this.filesDir(conversationId), locale, handOver: true };
	}

	filesDir(conversationId: string): string {
		return join(this.#dataDir, "browser", conversationId, "files");
	}

	async launch(session: SessionDirs, conversationId: string): Promise<void> {
		const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
		const gid = typeof process.getgid === "function" ? process.getgid() : 1000;
		const user = uid === 0 ? "65534:65534" : `${uid}:${gid}`;
		const lifetimeS = Math.ceil(this.#config.maxLifetimeMs / 1000) + 60;
		const args = runArgs({ name: session.name, instance: this.instance, conversationId, config: this.#config, socketDir: session.socketDir, filesDir: session.filesDir, user, lifetimeS, locale: session.locale });
		await this.#ensureNetwork();
		const started = await this.#run(args, { timeoutMs: 60_000 });
		if (started.code !== 0) throw new BrowserRefusal(`the browser container did not start: ${started.stderr.trim().split("\n").slice(-1)[0] || `docker exit ${started.code}`}`);
	}

	async stop(name: string): Promise<void> {
		await this.#run(["rm", "-f", name], { timeoutMs: 30_000 }).catch(() => undefined);
	}

	reconcile(): Promise<number> {
		return reap(this.#run, this.instance).catch(() => 0);
	}

	unavailable(): Promise<string | undefined> {
		return availability(this.#run, this.#config.image);
	}
}

/** The gatekeeper's session id for a conversation: stable (its files persist), and within ^[a-z0-9]{8,40}$. */
export function gatekeeperSession(conversationId: string): string {
	if (/^\d{1,39}$/.test(conversationId)) return `c${conversationId.padStart(7, "0")}`;
	return `h${createHash("sha256").update(conversationId).digest("hex").slice(0, 32)}`;
}

export type GatekeeperReply = { ok: true; sessions?: string[] } | { ok: false; error: string };

/** One request on the gatekeeper's socket: one line out, one JSON line back. */
export function gatekeeperRequest(socketPath: string, line: string, timeoutMs = 120_000): Promise<GatekeeperReply> {
	return new Promise((resolveReply, reject) => {
		const socket = connect(socketPath);
		let data = "";
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			socket.destroy();
			try {
				const reply = JSON.parse(data.trim()) as GatekeeperReply;
				if (typeof reply?.ok !== "boolean") throw new Error("bad");
				resolveReply(reply);
			} catch {
				reject(new Error("gave an unreadable answer"));
			}
		};
		const fail = (error: Error) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			reject(error);
		};
		socket.setTimeout(timeoutMs, () => fail(new Error("did not answer in time")));
		socket.on("connect", () => socket.write(`${line}\n`));
		// A refusal may arrive before our write is read (EPIPE): a complete answer line wins over the error.
		socket.on("error", (error: NodeJS.ErrnoException) =>
			data.includes("\n") ? finish() : fail(new Error(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "is not running" : (error.code ?? error.message))),
		);
		socket.on("data", (chunk) => {
			data += chunk.toString("utf8");
			if (data.length > 64 * 1024) fail(new Error("answered too much"));
			else if (data.includes("\n")) finish();
		});
		socket.on("end", finish);
	});
}

export class GatekeeperBackend implements BrowserBackend {
	readonly kind = "gatekeeper";
	readonly socket: string;
	readonly sessionsDir: string;

	constructor(options: { socket: string; sessionsDir: string }) {
		this.socket = options.socket;
		this.sessionsDir = resolve(options.sessionsDir);
	}

	describe(): string {
		return `gatekeeper ${this.socket}`;
	}

	async prepare(conversationId: string, locale: BrowserLocale): Promise<SessionDirs> {
		const name = gatekeeperSession(conversationId);
		return { name, socketDir: join(this.sessionsDir, name, "run"), filesDir: this.filesDir(conversationId), locale };
	}

	filesDir(conversationId: string): string {
		return join(this.sessionsDir, gatekeeperSession(conversationId), "files");
	}

	async #ask(line: string): Promise<GatekeeperReply> {
		try {
			return await gatekeeperRequest(this.socket, line);
		} catch (error) {
			throw new BrowserRefusal(`the browser gatekeeper (${this.socket}) ${(error as Error).message}`);
		}
	}

	async launch(session: SessionDirs): Promise<void> {
		const reply = await this.#ask(`start ${session.name} ${session.locale.timeZone} ${session.locale.language}`);
		if (!reply.ok) throw new BrowserRefusal(`the browser container did not start: gatekeeper: ${withUpgradeHint(reply.error)}`);
	}

	async stop(name: string): Promise<void> {
		await this.#ask(`stop ${name}`).catch(() => undefined);
	}

	async reconcile(): Promise<number | undefined> {
		const reply = await this.#ask("list").catch(() => undefined);
		if (reply?.ok !== true) return undefined;
		const sessions = reply.sessions ?? [];
		for (const name of sessions) await this.stop(name);
		return sessions.length;
	}

	async unavailable(): Promise<string | undefined> {
		try {
			const reply = await this.#ask("list");
			return reply.ok ? undefined : `the browser gatekeeper refused: ${reply.error}`;
		} catch (error) {
			return (error as Error).message;
		}
	}
}

/**
 * The deployment's backend, chosen on every launch: the gatekeeper when its socket exists (production: the server has no
 * Docker access), else the Docker CLI directly (development). The socket can appear after the server started (the
 * gatekeeper container came up later), so nothing is decided at boot. A running session is stopped by the backend that
 * started it.
 */
const SOCKET_PROBE_TTL_MS = 2_000;

export class AutoBackend implements BrowserBackend {
	readonly #direct: () => DirectBackend;
	readonly #gatekeeper: () => GatekeeperBackend;
	readonly #socket: string;
	readonly #mode: (() => BrowserMode) | undefined;
	readonly #remote: (() => BrowserBackend) | undefined;
	readonly #startedBy = new Map<string, BrowserBackend>();
	readonly #now: () => number;
	#socketPresent: boolean;
	#probedAt: number;
	#probing: Promise<void> | undefined;
	#directBackend: DirectBackend | undefined;
	#gatekeeperBackend: GatekeeperBackend | undefined;
	#remoteBackend: BrowserBackend | undefined;

	constructor(options: { socket: string; direct: () => DirectBackend; gatekeeper: () => GatekeeperBackend; mode?: () => BrowserMode; remote?: () => BrowserBackend; now?: () => number }) {
		this.#socket = options.socket;
		this.#now = options.now ?? Date.now;
		// The one synchronous look, at boot; afterwards the answer is refreshed in the background (#gatekeeperUp).
		this.#socketPresent = existsSync(options.socket);
		this.#probedAt = this.#now();
		this.#mode = options.mode;
		this.#remote = options.remote;
		this.#direct = options.direct;
		this.#gatekeeper = options.gatekeeper;
	}

	get #current(): BrowserBackend {
		if (this.#mode?.() === "remote" && this.#remote) return (this.#remoteBackend ??= this.#remote());
		if (this.#gatekeeperUp) return (this.#gatekeeperBackend ??= this.#gatekeeper());
		return (this.#directBackend ??= this.#direct());
	}

	/**
	 * Whether the gatekeeper's socket exists, as of the last probe. This is read on every download request and browser
	 * call, so it never touches the disk itself: once the answer is older than the TTL it asks `stat` in the background
	 * and keeps answering from the last result. Only the check before a start waits for a fresh one (`unavailable`).
	 */
	get #gatekeeperUp(): boolean {
		if (this.#now() - this.#probedAt >= SOCKET_PROBE_TTL_MS) void this.#probe();
		return this.#socketPresent;
	}

	/** One probe at a time, stamped when it ends: a `stat` that stalls never piles up behind itself. */
	#probe(): Promise<void> {
		return (this.#probing ??= stat(this.#socket)
			.then(
				() => true,
				() => false,
			)
			.then((present) => {
				this.#socketPresent = present;
				this.#probedAt = this.#now();
				this.#probing = undefined;
			}));
	}

	get kind(): BrowserBackend["kind"] {
		return this.#current.kind;
	}

	describe(): string {
		return this.#current.describe();
	}

	async prepare(conversationId: string, locale: BrowserLocale): Promise<SessionDirs> {
		const backend = this.#current;
		const dirs = await backend.prepare(conversationId, locale);
		this.#startedBy.set(dirs.name, backend);
		return dirs;
	}

	filesDir(conversationId: string): string {
		return this.#current.filesDir(conversationId);
	}

	launch(session: SessionDirs, conversationId: string): Promise<void> {
		return (this.#startedBy.get(session.name) ?? this.#current).launch(session, conversationId);
	}

	async stop(name: string): Promise<void> {
		const backend = this.#startedBy.get(name) ?? this.#current;
		this.#startedBy.delete(name);
		await backend.stop(name);
	}

	async reconcile(): Promise<number | undefined> {
		const backend = this.#current;
		// Without Docker (production: only the gatekeeper does) there is nothing to list yet: ask again on the first use.
		if (backend.kind === "direct" && (await backend.unavailable()) !== undefined) return undefined;
		return backend.reconcile();
	}

	/** Asked before a start until it works, so a gatekeeper that has just come up serves the first request after it. */
	async unavailable(): Promise<string | undefined> {
		await this.#probe();
		return this.#current.unavailable();
	}

	// The optional copies exist only while the current backend has them (a mode change stops every session first).
	#by(name: string): BrowserBackend {
		return this.#startedBy.get(name) ?? this.#current;
	}

	get hasScreen(): ((name: string) => boolean) | undefined {
		return this.#current.hasScreen && ((name) => this.#by(name).hasScreen?.(name) ?? false);
	}

	get pushUpload(): ((name: string, filename: string, localPath: string) => Promise<void>) | undefined {
		return this.#current.pushUpload && (async (name, filename, localPath) => this.#by(name).pushUpload?.(name, filename, localPath));
	}

	get pullDownload(): ((name: string, guid: string, localDestPath: string) => Promise<void>) | undefined {
		return this.#current.pullDownload && (async (name, guid, localDestPath) => this.#by(name).pullDownload?.(name, guid, localDestPath));
	}

	get removeDownload(): ((name: string, guid: string) => Promise<void>) | undefined {
		return this.#current.removeDownload && (async (name, guid) => this.#by(name).removeDownload?.(name, guid));
	}
}

/**
 * A gatekeeper built from another version may not know `start <session> <timezone> <language>` and answers "bad request" (the
 * socket) or "forbidden command" (the SSH one); an upgraded gatekeeper never does, as the server checks the name and the
 * locale before it asks. The grammar stays strict, so the owner is told what to upgrade.
 */
export function withUpgradeHint(text: string | undefined): string {
	const said = text ?? "";
	return /bad request|forbidden command/i.test(said) ? `${said} (upgrade the gatekeeper and the gatekeeper-ssh image to match this Jeffi version)` : said;
}
