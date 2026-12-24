/**
 * The admin runtime terminal (`/ws/terminal`, TERMINAL_WS_PATH): each socket gets one PTY shell (./pty.ts) in the
 * persistent <dataDir> environment. Refusals complete the upgrade and close with a TERMINAL_CLOSE code (a browser
 * cannot read an HTTP status on a failed upgrade). Input arrives as binary frames or `{type:"input",data}` text,
 * `{type:"resize",cols,rows}` resizes, and the shell's exit is announced as `{type:"exit",code}` before the close.
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { CLOSE_UNAUTHORIZED, TERMINAL_CLOSE } from "@jeffi/shared/protocol";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import { WS_PROTOCOL } from "@jeffi/shared/protocol";
import { spawnPty, type PtyHandle } from "./pty.ts";

export interface TerminalHubOptions {
	dataDir: string;
	/** The JEFFI_TERMINAL gate reads this (default: the process env); it also seeds each shell's environment. */
	env?: NodeJS.ProcessEnv;
	enabled?: boolean;
	maxSessions?: number;
	/** Called once per terminal session when it ends (exit, client close or kill). */
	onSessionEnd?: () => void;
}

/** `pty` is undefined while the shell is being set up (its directories are created without blocking the daemon). */
type Session = { socket: WebSocket; pty: PtyHandle | undefined; alive: boolean; sessionHash: string };

const BANNER = "\x1b[2mJeffi runtime shell — npm -g installs to /data/npm, Claude config in /data/claude\x1b[0m\r\n";

export class TerminalHub {
	readonly #wss: WebSocketServer;
	readonly #clients = new Set<Session>();
	readonly #dataDir: string;
	readonly #env: NodeJS.ProcessEnv;
	readonly #enabled: boolean;
	readonly #maxSessions: number;
	readonly #onSessionEnd: (() => void) | undefined;

	constructor(options: TerminalHubOptions) {
		this.#dataDir = options.dataDir;
		this.#env = options.env ?? process.env;
		this.#enabled = options.enabled ?? this.#env.JEFFI_TERMINAL !== "0";
		this.#maxSessions = options.maxSessions ?? 4;
		this.#onSessionEnd = options.onSessionEnd;
		this.#wss = new WebSocketServer({
			noServer: true,
			maxPayload: 256 * 1024,
			perMessageDeflate: false,
			handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
		});
	}

	/** The 101 response's cookie renewal (the same `renew` the main sockets use, wired in api/server.ts). */
	onHeaders(fn: (headers: string[], req: IncomingMessage) => void): void {
		this.#wss.on("headers", fn);
	}

	/** After the Origin and session checks in api/server.ts: one shell per socket. */
	handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, sessionHash: string, url: URL): void {
		this.#wss.handleUpgrade(req, socket, head, (ws) => this.#start(ws, sessionHash, url));
	}

	#start(ws: WebSocket, sessionHash: string, url: URL): void {
		// Listen first: a refused socket is closed at once, and a closing socket's write error would otherwise be uncaught.
		ws.on("error", () => undefined);
		if (!this.#enabled) return ws.close(TERMINAL_CLOSE.DISABLED, "terminal disabled");
		if (this.#clients.size >= this.#maxSessions) return ws.close(TERMINAL_CLOSE.TOO_MANY, "too many open terminals");
		const session: Session = { socket: ws, pty: undefined, alive: true, sessionHash };
		this.#clients.add(session);
		let ended = false;
		const finish = (): void => {
			if (ended) return;
			ended = true;
			session.pty?.kill();
			this.#clients.delete(session);
			this.#onSessionEnd?.();
		};
		ws.on("error", finish);
		ws.on("pong", () => {
			session.alive = true;
		});
		ws.on("close", finish);
		// Input that arrives while the shell is still being set up waits here and is applied in order.
		const early: [RawData, boolean][] = [];
		ws.on("message", (data, isBinary) => {
			if (session.pty === undefined) early.push([data, isBinary]);
			else this.#input(session.pty, data, isBinary);
		});
		spawnPty({ dataDir: this.#dataDir, cols: Number(url.searchParams.get("cols")) || 80, rows: Number(url.searchParams.get("rows")) || 24, env: this.#env }).then(
			(pty) => {
				// The socket went away (or began to close) while the shell was coming up: nobody can use it.
				if (ended || ws.readyState !== ws.OPEN) {
					finish();
					return pty.kill();
				}
				session.pty = pty;
				pty.onData((chunk) => {
					if (ws.readyState === ws.OPEN) ws.send(chunk);
				});
				pty.onExit((code) => {
					if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "exit", code }));
					ws.close(1000, "exited");
					finish();
				});
				ws.send(Buffer.from(BANNER, "utf8"));
				for (const [data, isBinary] of early.splice(0)) this.#input(pty, data, isBinary);
			},
			() => {
				// A fixed reason: an error text can exceed the 123-byte close-frame limit and names host paths.
				ws.close(TERMINAL_CLOSE.FAILED, "terminal failed");
				finish();
			},
		);
	}

	#input(pty: PtyHandle, data: RawData, isBinary: boolean): void {
		if (isBinary) {
			pty.write(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
			return;
		}
		let msg: { type?: string; cols?: number; rows?: number; data?: string };
		try {
			msg = JSON.parse(data.toString()) as typeof msg;
		} catch {
			return; // Not our JSON: a terminal client sends resize/input frames, anything else is ignored.
		}
		if (msg.type === "resize") pty.resize(Number(msg.cols), Number(msg.rows));
		else if (msg.type === "input" && typeof msg.data === "string") pty.write(msg.data);
	}

	/** Close (CLOSE_UNAUTHORIZED) every shell whose session ended: logout, expiry, password change, reset-admin. */
	dropInvalidSessions(isValid: (sessionHash: string) => boolean): void {
		for (const client of this.#clients) {
			if (!isValid(client.sessionHash)) client.socket.close(CLOSE_UNAUTHORIZED, "session ended");
		}
	}

	/** One heartbeat: drop sockets that did not answer the last ping (the same liveness rule as api/server.ts `#beat`). */
	ping(): void {
		for (const client of this.#clients) {
			if (!client.alive) {
				client.socket.terminate();
				continue;
			}
			client.alive = false;
			try {
				client.socket.ping();
			} catch {
				/* close follows */
			}
		}
	}

	async close(): Promise<void> {
		for (const client of this.#clients) {
			client.pty?.kill();
			client.socket.close(1001, "server shutting down");
		}
		this.#clients.clear();
		const force = setTimeout(() => {
			for (const ws of this.#wss.clients) ws.terminate();
		}, 300);
		force.unref();
		await new Promise<void>((done) => this.#wss.close(() => done()));
		clearTimeout(force);
	}
}