/**
 * `remote`: the gatekeeper runs on another Docker host behind an SSH forced command (docker/gatekeeper-ssh). The server
 * reaches it with its own SSH key and a pinned host key, one command per `ssh` run:
 *
 *   prep <session>                  stdin: the VNC password; creates the session's run/ and files/ directories
 *   gk start|stop <session>, gk list  the gatekeeper's own request, its JSON reply on stdout
 *   wait-ready <session>            returns once cdp.sock exists; prints `screen=1` when vnc.sock does too
 *   connect <session> cdp|vnc       one connection to the browser's CDP or VNC socket, over stdin/stdout
 *   put-upload <session> <hex name> stdin: the file;  get-download <session> <guid>: the file on stdout
 *   rm-download <session> <guid>, clean <session>
 *
 * Everything above the backend (CDP, live view) sees the same local socket directory as with a local
 * gatekeeper; only downloads and uploads are copied across (session.ts, tool.ts).
 */
import { type ChildProcess, type ChildProcessByStdio, spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { type BrowserBackend, type GatekeeperReply, gatekeeperSession, type SessionDirs, withUpgradeHint } from "./backend.ts";
import type { BrowserRemoteValues } from "@jeffi/shared/protocol";
import type { BrowserLocale } from "./locale.ts";
import { BrowserRefusal } from "./actions.ts";
import { VNC_PASSWORD_FILE, VNC_SOCKET } from "./vnc.ts";

export interface RemoteGatekeeperOptions {
	dataDir: string;
	socketRoot: () => Promise<string>;
	/** The server's own SSH key, created if missing: resolves to its path once `ssh` can read it, rejects when it cannot exist. */
	agentKey: () => Promise<string>;
	remote: () => BrowserRemoteValues;
	maxDownloadBytes: () => number;
	sshPath?: string;
}

interface SshRunOptions {
	stdin?: Buffer | string;
	/** Stream this local file to the command's stdin (never held in memory whole). */
	stdinFile?: string;
	/** Write the command's stdout to this local file as it arrives (counted against `maxStdout`; `SshResult.stdout` stays empty). */
	stdoutFile?: string;
	maxStdout?: number;
	timeoutMs?: number;
}

interface SshResult {
	code: number;
	stdout: Buffer;
	stderr: string;
}

const MAX_REPLY_BYTES = 64 * 1024;

/** A session's local CDP/VNC sockets and their per-connection `ssh` runs. */
interface Bridges {
	servers: Server[];
	streams: Set<ChildProcess>;
}

export class RemoteGatekeeperBackend implements BrowserBackend {
	readonly kind = "remote";
	readonly #options: RemoteGatekeeperOptions;
	readonly #dataDir: string;
	readonly #ssh: string;
	readonly #bridges = new Map<string, Bridges>();
	readonly #screens = new Map<string, boolean>();
	/** The `known_hosts` line on disk, and the write that put it there (writes never overlap). */
	#pinned = "";
	#pinning: Promise<void> = Promise.resolve();

	constructor(options: RemoteGatekeeperOptions) {
		this.#options = options;
		this.#dataDir = resolve(options.dataDir);
		this.#ssh = options.sshPath ?? "ssh";
	}

	get knownHostsPath(): string {
		return join(this.#dataDir, "browser", "remote_known_hosts");
	}

	describe(): string {
		const r = this.#options.remote();
		return `remote gatekeeper ${r.user}@${r.host}:${r.port}`;
	}

	async prepare(conversationId: string, locale: BrowserLocale): Promise<SessionDirs> {
		const name = gatekeeperSession(conversationId);
		return { name, socketDir: join(await this.#options.socketRoot(), name), filesDir: this.filesDir(conversationId), locale };
	}

	filesDir(conversationId: string): string {
		return join(this.#dataDir, "browser", conversationId, "files");
	}

	/** The pinned host key goes to `remote_known_hosts` (temp file + rename, so a running `ssh` never reads a truncated one) only when it changed. */
	async #pinHostKey(line: string): Promise<void> {
		const write = this.#pinning.then(async () => {
			if (this.#pinned === line) return;
			await mkdir(dirname(this.knownHostsPath), { recursive: true, mode: 0o700 });
			const temp = `${this.knownHostsPath}.${process.pid}.tmp`;
			await writeFile(temp, line, { mode: 0o600 });
			await rename(temp, this.knownHostsPath);
			this.#pinned = line;
		});
		this.#pinning = write.catch(() => undefined);
		await write;
	}

	/** The `ssh` options and destination for one run: waits for the server's key, and writes the pinned host key first. */
	async #baseArgs(): Promise<string[]> {
		const r = this.#options.remote();
		if (r.host === "" || r.hostKey === "") throw new BrowserRefusal("remote gatekeeper: set the host and host public key in Settings → Browser");
		const identityFile = await this.#options.agentKey();
		await this.#pinHostKey(`[${r.host}]:${r.port} ${r.hostKey}\n`);
		return [
			"-p", String(r.port),
			"-i", identityFile,
			"-o", "BatchMode=yes",
			"-o", "IdentitiesOnly=yes",
			"-o", "StrictHostKeyChecking=yes",
			"-o", `UserKnownHostsFile=${this.knownHostsPath}`,
			"-o", "GlobalKnownHostsFile=/dev/null",
			"-o", "ConnectTimeout=10",
			"-o", "ServerAliveInterval=15",
			"-o", "ServerAliveCountMax=3",
			"--", `${r.user}@${r.host}`,
		];
	}

	/** One remote command; stdout is capped at `maxStdout` bytes (more fails the run). */
	async #run(command: string[], options: SshRunOptions = {}): Promise<SshResult> {
		// A refusal from #baseArgs (host or key gone from the settings) is a rejection, which stop()'s `.catch` expects.
		const args = [...(await this.#baseArgs()), ...command];
		const maxStdout = options.maxStdout ?? MAX_REPLY_BYTES;
		return new Promise((resolveRun, reject) => {
			const child = spawn(this.#ssh, args, { stdio: ["pipe", "pipe", "pipe"] });
			const out: Buffer[] = [];
			const sink = options.stdoutFile === undefined ? undefined : createWriteStream(options.stdoutFile, { mode: 0o600 });
			const sinkDone = sink === undefined ? Promise.resolve() : new Promise<void>((done) => sink.once("close", done));
			sink?.on("error", (error) => {
				failure ??= error;
				child.kill("SIGKILL");
			});
			let outBytes = 0;
			let stderr = "";
			let failure: Error | undefined;
			const timer = setTimeout(() => {
				failure = new Error("did not answer in time");
				child.kill("SIGKILL");
			}, options.timeoutMs ?? 120_000);
			child.stdout.on("data", (chunk: Buffer) => {
				outBytes += chunk.length;
				if (outBytes > maxStdout) {
					failure ??= new Error("answered too much");
					child.kill("SIGKILL");
				} else if (sink !== undefined) {
					if (!sink.write(chunk)) {
						child.stdout.pause();
						sink.once("drain", () => child.stdout.resume());
					}
				} else out.push(chunk);
			});
			child.stderr.on("data", (chunk: Buffer) => {
				if (stderr.length < 8192) stderr += chunk.toString("utf8");
			});
			child.stdin.on("error", () => undefined);
			child.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				sink?.end();
				void sinkDone.then(() => {
					if (failure !== undefined) reject(failure);
					else resolveRun({ code: code ?? -1, stdout: Buffer.concat(out), stderr });
				});
			});
			if (options.stdinFile === undefined) child.stdin.end(options.stdin ?? "");
			else {
				const file = createReadStream(options.stdinFile);
				file.on("error", (error) => {
					failure ??= error;
					child.kill("SIGKILL");
				});
				file.pipe(child.stdin);
			}
		});
	}

	/** A command that must succeed; its failure is a refusal naming the remote's last stderr line. */
	async #must(command: string[], options: SshRunOptions = {}): Promise<SshResult> {
		let result: SshResult;
		try {
			result = await this.#run(command, options);
		} catch (error) {
			if (error instanceof BrowserRefusal) throw error;
			throw new BrowserRefusal(`remote gatekeeper (${command[0]}): ${(error as Error).message}`);
		}
		if (result.code !== 0) throw new BrowserRefusal(`remote gatekeeper (${command[0]}): ${lastLine(result.stderr) || `ssh exit ${result.code}`}`);
		return result;
	}

	async #gatekeeper(line: string[]): Promise<GatekeeperReply> {
		const result = await this.#must(["gk", ...line]);
		try {
			const reply = JSON.parse(result.stdout.toString("utf8").trim()) as GatekeeperReply;
			if (typeof reply?.ok !== "boolean") throw new Error("bad");
			return reply;
		} catch {
			throw new BrowserRefusal("remote gatekeeper gave an unreadable answer");
		}
	}

	async launch(session: SessionDirs): Promise<void> {
		const passwordFile = join(session.socketDir, VNC_PASSWORD_FILE);
		const password = await readFile(passwordFile).catch(() => Buffer.alloc(0)); // no file: no screen password
		await rm(passwordFile, { force: true });
		await this.#must(["prep", session.name], { stdin: password });
		const reply = await this.#gatekeeper(["start", session.name, session.locale.timeZone, session.locale.language]).catch((error: unknown) => {
			throw error instanceof BrowserRefusal ? new BrowserRefusal(withUpgradeHint(error.message)) : error;
		});
		if (!reply.ok) throw new BrowserRefusal(`the browser container did not start: remote gatekeeper: ${withUpgradeHint(reply.error)}`);
		const ready = await this.#must(["wait-ready", session.name], { timeoutMs: 60_000 });
		const screen = ready.stdout.toString("utf8").includes("screen=1");
		this.#screens.set(session.name, screen);
		const bridges: Bridges = { servers: [], streams: new Set() };
		this.#bridges.set(session.name, bridges);
		await this.#bridge(bridges, join(session.socketDir, "cdp.sock"), session.name, "cdp");
		if (screen) await this.#bridge(bridges, join(session.socketDir, VNC_SOCKET), session.name, "vnc");
	}

	/** Pipe one accepted local connection to its own `ssh … connect`; the connection is dropped when that cannot start. */
	async #pipe(bridges: Bridges, socket: Socket, name: string, which: "cdp" | "vnc"): Promise<void> {
		socket.on("error", () => undefined);
		// No args: the settings lost the host or key since launch.
		const args = await this.#baseArgs().catch(() => undefined);
		// stop(name) may have run during that wait: its bridges are no longer the session's. Checked before the spawn, so no ssh starts.
		if (args === undefined || socket.destroyed || this.#bridges.get(name) !== bridges) {
			socket.destroy();
			return;
		}
		let stream: ChildProcessByStdio<Writable, Readable, null>;
		try {
			stream = spawn(this.#ssh, [...args, "connect", name, which], { stdio: ["pipe", "pipe", "ignore"] });
		} catch {
			socket.destroy();
			return;
		}
		bridges.streams.add(stream);
		stream.stdin.on("error", () => undefined);
		socket.on("error", () => stream.kill());
		socket.on("close", () => stream.kill());
		// A spawn that failed never exits: forget it here too.
		stream.on("error", () => {
			bridges.streams.delete(stream);
			socket.destroy();
		});
		stream.on("exit", () => {
			bridges.streams.delete(stream);
			socket.end();
		});
		socket.pipe(stream.stdin);
		stream.stdout.pipe(socket);
	}

	/**
	 * A local socket for the browser's CDP or VNC socket: each connection is its own `ssh … connect <session> <which>`
	 * (gk-shell's socat to the remote socket). Not `-L`: sshd allows Unix-socket `-L` only together with TCP `-L`.
	 */
	async #bridge(bridges: Bridges, localPath: string, name: string, which: "cdp" | "vnc"): Promise<void> {
		await rm(localPath, { force: true });
		const server = createServer((socket) => void this.#pipe(bridges, socket, name, which));
		bridges.servers.push(server);
		await new Promise<void>((resolveListen, reject) => {
			server.once("error", reject);
			server.listen(localPath, () => resolveListen());
		});
		await chmod(localPath, 0o600);
	}

	hasScreen(name: string): boolean {
		return this.#screens.get(name) ?? false;
	}

	async stop(name: string): Promise<void> {
		const bridges = this.#bridges.get(name);
		this.#bridges.delete(name);
		this.#screens.delete(name);
		if (bridges !== undefined) {
			for (const server of bridges.servers) server.close();
			for (const stream of bridges.streams) stream.kill();
		}
		await this.#run(["gk", "stop", name]).catch(() => undefined);
		await this.#run(["clean", name]).catch(() => undefined);
	}

	async reconcile(): Promise<number | undefined> {
		const reply = await this.#gatekeeper(["list"]).catch(() => undefined);
		if (reply?.ok !== true) return undefined;
		const sessions = reply.sessions ?? [];
		for (const name of sessions) await this.stop(name);
		return sessions.length;
	}

	async unavailable(): Promise<string | undefined> {
		try {
			const reply = await this.#gatekeeper(["list"]);
			return reply.ok ? undefined : `the remote gatekeeper refused: ${reply.error}`;
		} catch (error) {
			return (error as Error).message;
		}
	}

	async pushUpload(name: string, filename: string, localPath: string): Promise<void> {
		await this.#must(["put-upload", name, Buffer.from(filename, "utf8").toString("hex")], { stdinFile: localPath });
	}

	async pullDownload(name: string, guid: string, localDestPath: string): Promise<void> {
		const partial = `${localDestPath}.part`;
		try {
			await this.#must(["get-download", name, guid], { maxStdout: this.#options.maxDownloadBytes() + 1024, stdoutFile: partial });
			await rename(partial, localDestPath);
		} catch (error) {
			await rm(partial, { force: true });
			throw error;
		}
	}

	async removeDownload(name: string, guid: string): Promise<void> {
		await this.#run(["rm-download", name, guid]).catch(() => undefined);
	}
}

function lastLine(text: string): string {
	return text.trim().split("\n").slice(-1)[0]?.trim() ?? "";
}
