/**
 * The owner's live view over VNC: the server terminates RFB between the web UI (noVNC) and the browser container's x11vnc.
 *
 * - The container's x11vnc listens only on `/run/jeffi/vnc.sock` (the session's directory, which only the server also
 *   mounts; no TCP port: the screen is only reachable through that socket). The server writes a random VNC password to `vnc.pass` there
 *   before the container starts; x11vnc deletes it after reading. The password never leaves the server: the server answers the
 *   VNC challenge (DES, `des.ts`) itself and offers the web client security type None on a WebSocket that already
 *   passed the owner's session check (api/server.ts, `/ws/browser-vnc`).
 * - the server parses every client-to-server message: view-only connections lose key, pointer and clipboard messages,
 *   SetEncodings is cut down to a fixed list (so x11vnc never switches on an extension whose messages the server cannot
 *   frame), SetDesktopSize and anything unknown close the connection. Server-to-client bytes pass through unchanged.
 * - The connection closes when the session's vault fence goes up (a vault-filled form is on screen), when the browser
 *   stops, and when the owner's login session ends.
 *
 * VNC authentication only uses the first 8 bytes of a password and is a weak challenge-response; the boundary is the
 * Unix socket (only the server can reach it), the password is defense in depth against anything else on the host that
 * could open the sessions volume.
 */
import { randomBytes } from "node:crypto";
import { connect, type Socket } from "node:net";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { VNC_CLOSE } from "@jeffi/shared/protocol";
import { type WebSocket, WebSocketServer } from "ws";
import { WS_PROTOCOL } from "@jeffi/shared/protocol";
import { vncAuthResponse } from "./des.ts";
import { reportProblem } from "../diagnostics/problem.ts";

export const VNC_SOCKET = "vnc.sock";
export const VNC_PASSWORD_FILE = "vnc.pass";

/**
 * Close codes of `/ws/browser-vnc` (besides CLOSE_UNAUTHORIZED): noBrowser (no running browser, or it stopped), noScreen
 * (it runs without a VNC screen), paused (a vault-filled form is on screen; reconnect when the status no
 * longer says paused), busy (too many viewers), protocol (the client sent something the server does not forward), upstream
 * (x11vnc refused or went away).
 */
export { VNC_CLOSE };

/** A random 8-character VNC password (VNC auth uses at most 8 bytes). */
export function newVncPassword(): string {
	return randomBytes(6).toString("base64url");
}

/** Encodings the web client may ask for: plain framebuffer encodings and harmless pseudo-encodings only. */
const ALLOWED_ENCODINGS = new Set<number>([
	0, // Raw
	1, // CopyRect
	2, // RRE
	5, // Hextile
	6, // Zlib
	7, // Tight
	15, // TRLE
	16, // ZRLE
	-223, // DesktopSize (server-driven resize notice)
	-224, // LastRect
	-239, // Cursor
	-240, // XCursor
	-307, // DesktopName
	...Array.from({ length: 10 }, (_, i) => -32 + i), // Tight JPEG quality levels
	...Array.from({ length: 10 }, (_, i) => -256 + i), // Tight compression levels
]);

/** Bytes pushed by one side of a bridge: read exactly while a handshake runs, or taken whole by the pump after it. */
class ByteQueue {
	#buffer = Buffer.alloc(0);
	#waiter: (() => void) | undefined;
	#ended = false;
	/** Called after every push and at the end (the pump). */
	onChange: (() => void) | undefined;

	get length(): number {
		return this.#buffer.length;
	}

	/** Everything queued and not yet consumed. */
	get bytes(): Buffer {
		return this.#buffer;
	}

	push(chunk: Buffer): void {
		this.#buffer = Buffer.concat([this.#buffer, chunk]);
		this.#waiter?.();
		this.onChange?.();
	}

	/** No more bytes will come (the peer closed): waiting reads fail at once. */
	end(): void {
		this.#ended = true;
		this.#waiter?.();
		this.onChange?.();
	}

	consume(n: number): void {
		this.#buffer = this.#buffer.subarray(n);
	}

	/** Take everything queued. */
	drain(): Buffer {
		const rest = this.#buffer;
		this.#buffer = Buffer.alloc(0);
		return rest;
	}

	async read(n: number, deadline: number, messages: { closed: string; late: string }): Promise<Buffer> {
		while (this.#buffer.length < n) {
			if (this.#ended) throw new Error(messages.closed);
			const left = deadline - Date.now();
			if (left <= 0) throw new Error(messages.late);
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, left);
				this.#waiter = () => {
					clearTimeout(timer);
					resolve();
				};
			});
			this.#waiter = undefined;
		}
		const out = this.#buffer.subarray(0, n);
		this.#buffer = this.#buffer.subarray(n);
		return out;
	}
}

/** Buffered exact reads from the VNC server's socket (the upstream handshake). */
class Reader {
	readonly #queue = new ByteQueue();
	readonly #onData = (chunk: Buffer) => this.#queue.push(chunk);
	readonly #onEnd = () => this.#queue.end();

	readonly socket: Socket;

	constructor(socket: Socket) {
		this.socket = socket;
		socket.on("data", this.#onData);
		socket.on("end", this.#onEnd);
		socket.on("close", this.#onEnd);
	}

	read(n: number, deadline: number): Promise<Buffer> {
		return this.#queue.read(n, deadline, { closed: "the VNC server closed the connection", late: "the VNC server did not answer in time" });
	}

	/** Stop reading; returns what was read past the handshake. */
	detach(): Buffer {
		this.socket.off("data", this.#onData);
		this.socket.off("end", this.#onEnd);
		this.socket.off("close", this.#onEnd);
		return this.#queue.drain();
	}
}

/**
 * Connect to x11vnc's Unix socket and authenticate (RFB 3.8, VNC authentication). Resolves with the socket right after
 * a successful SecurityResult (the next message expected by the server is ClientInit) and any bytes read past it.
 */
export async function connectVnc(socketPath: string, password: string, timeoutMs = 10_000): Promise<{ socket: Socket; rest: Buffer }> {
	const deadline = Date.now() + timeoutMs;
	const socket = await new Promise<Socket>((resolve, reject) => {
		const s = connect(socketPath);
		const timer = setTimeout(() => {
			s.destroy();
			reject(new Error("connecting to the browser's screen timed out"));
		}, timeoutMs);
		s.once("connect", () => {
			clearTimeout(timer);
			resolve(s);
		});
		s.once("error", (error: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			reject(new Error(`cannot connect to the browser's screen: ${error.code ?? error.message}`));
		});
	});
	socket.on("error", () => undefined);
	const reader = new Reader(socket);
	try {
		const version = (await reader.read(12, deadline)).toString("latin1");
		if (!/^RFB 003\.\d{3}\n$/.test(version) || version < "RFB 003.008\n") throw new Error("the VNC server speaks an unsupported protocol version");
		socket.write("RFB 003.008\n");
		const count = (await reader.read(1, deadline))[0]!;
		if (count === 0) {
			const length = (await reader.read(4, deadline)).readUInt32BE(0);
			await reader.read(Math.min(length, 1024), deadline);
			throw new Error("the VNC server refused the connection");
		}
		const types = [...(await reader.read(count, deadline))];
		// Only VNC authentication: never "None", which would mean x11vnc started without its password.
		if (!types.includes(2)) throw new Error("the VNC server does not ask for a password");
		socket.write(Buffer.from([2]));
		const challenge = await reader.read(16, deadline);
		socket.write(vncAuthResponse(password, challenge));
		const result = (await reader.read(4, deadline)).readUInt32BE(0);
		if (result !== 0) throw new Error("the VNC server refused Jeffi's password");
		return { socket, rest: reader.detach() };
	} catch (error) {
		reader.detach();
		socket.destroy();
		throw error;
	}
}

/** Who a live-view connection is and what it may do. */
export interface VncTarget {
	/** The container's x11vnc socket. */
	socketPath: string;
	password: string;
	/** Whether the vault fence is up (any tab): the screen is not shown. */
	paused(): boolean;
	/** Called when the fence goes up (synchronously, before a vault value is typed) or the browser ends. */
	onPause(listener: () => void): () => void;
	onEnd(listener: () => void): () => void;
	/** The owner took control on this connection (the agent's acting calls wait until it is released). */
	controlStarted(): () => void;
	/** The owner's input arrived (throttled by the caller): the idle timer starts again. */
	touch(): void;
}

/** What a client-to-server message is. */
export type ClientMessage =
	| { kind: "forward"; bytes: Buffer; input: boolean }
	| { kind: "drop"; reason: string }
	| { kind: "close"; reason: string };

/**
 * Parses the client's RFB messages (after ClientInit) and decides each one. `control`: the connection may send input.
 * Returns the decisions for the complete messages in `buffer` and how many bytes they used.
 */
export function parseClientMessages(buffer: Buffer, control: boolean): { messages: ClientMessage[]; used: number } {
	const messages: ClientMessage[] = [];
	let at = 0;
	while (at < buffer.length) {
		const type = buffer[at]!;
		const need = (n: number) => (buffer.length - at >= n ? n : 0);
		let size = 0;
		switch (type) {
			case 0: // SetPixelFormat
				size = need(20);
				if (size) messages.push({ kind: "forward", bytes: buffer.subarray(at, at + size), input: false });
				break;
			case 2: {
				// SetEncodings: rewritten to the allowed list.
				if (buffer.length - at < 4) break;
				const n = buffer.readUInt16BE(at + 2);
				if (n > 256) {
					messages.push({ kind: "close", reason: "too many encodings" });
					return { messages, used: buffer.length };
				}
				size = need(4 + 4 * n);
				if (!size) break;
				const kept: number[] = [];
				for (let i = 0; i < n; i++) {
					const encoding = buffer.readInt32BE(at + 4 + 4 * i);
					if (ALLOWED_ENCODINGS.has(encoding) && !kept.includes(encoding)) kept.push(encoding);
				}
				const out = Buffer.alloc(4 + 4 * kept.length);
				out[0] = 2;
				out.writeUInt16BE(kept.length, 2);
				kept.forEach((e, i) => out.writeInt32BE(e, 4 + 4 * i));
				messages.push({ kind: "forward", bytes: out, input: false });
				break;
			}
			case 3: // FramebufferUpdateRequest
				size = need(10);
				if (size) messages.push({ kind: "forward", bytes: buffer.subarray(at, at + size), input: false });
				break;
			case 4: // KeyEvent
			case 5: // PointerEvent
				size = need(type === 4 ? 8 : 6);
				if (size) messages.push(control ? { kind: "forward", bytes: buffer.subarray(at, at + size), input: true } : { kind: "drop", reason: "view only" });
				break;
			case 6: {
				// ClientCutText (plain Latin-1; ExtendedClipboard is never negotiated)
				if (buffer.length - at < 8) break;
				const length = buffer.readInt32BE(at + 4);
				if (length < 0 || length > 256 * 1024) {
					messages.push({ kind: "close", reason: "clipboard text too large" });
					return { messages, used: buffer.length };
				}
				size = need(8 + length);
				if (size) messages.push(control ? { kind: "forward", bytes: buffer.subarray(at, at + size), input: true } : { kind: "drop", reason: "view only" });
				break;
			}
			default:
				// SetDesktopSize (251) would resize the agent's screen; xvp (250), QEMU (255), Fence (248),
				// EnableContinuousUpdates (150) and anything else are never negotiated.
				messages.push({ kind: "close", reason: `message type ${type} is not supported` });
				return { messages, used: buffer.length };
		}
		if (!size) break;
		at += size;
	}
	return { messages, used: at };
}

/** The minimal WebSocket surface the bridge needs (ws's WebSocket). */
export interface BridgeSocket {
	readonly bufferedAmount: number;
	send(data: Buffer, options: { binary: true }, callback?: (error?: Error) => void): void;
	close(code: number, reason: string): void;
	on(event: "message", listener: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): this;
	on(event: "close", listener: () => void): this;
	on(event: "error", listener: (error: Error) => void): this;
}

const HIGH_WATER = 4 * 1024 * 1024;
const TOUCH_EVERY_MS = 10_000;

/**
 * One live-view connection: the web client's WebSocket (binary RFB) bridged to x11vnc, with the server as the RFB server
 * toward the client (security type None, after the owner's session check) and as the client toward x11vnc.
 */
export async function bridgeVnc(ws: BridgeSocket, target: VncTarget, options: { control: boolean; timeoutMs?: number; log?: (line: string, error: unknown) => void }): Promise<void> {
	const timeoutMs = options.timeoutMs ?? 10_000;
	let closed = false;
	let upstream: Socket | undefined;
	/** The viewer's bytes: read exactly during the handshake, then taken by the pump; ended on close so a waiting read wakes. */
	const client = new ByteQueue();
	const offs: (() => void)[] = [];
	let control = options.control;
	let handshakeDone = false;
	let releaseControl: (() => void) | undefined;
	const close = (code: number, reason: string) => {
		if (closed) return;
		closed = true;
		for (const off of offs.splice(0)) off();
		releaseControl?.();
		releaseControl = undefined;
		upstream?.destroy();
		client.end();
		try {
			ws.close(code, reason);
		} catch {
			/* already closing */
		}
	};
	// Toggle view/control on an already-connected socket without tearing it down: acquiring control registers the
	// release (so the agent's acting calls wait), dropping it calls that release immediately.
	const setControl = (next: boolean) => {
		if (closed || next === control) return;
		control = next;
		if (next) {
			releaseControl ??= target.controlStarted();
		} else {
			releaseControl?.();
			releaseControl = undefined;
		}
	};
	ws.on("error", () => close(VNC_CLOSE.upstream, "socket error"));
	ws.on("close", () => close(1000, "closed"));
	offs.push(target.onEnd(() => close(VNC_CLOSE.noBrowser, "the browser stopped")));
	offs.push(target.onPause(() => close(VNC_CLOSE.paused, "paused: a vault-filled form is on screen")));
	if (target.paused()) return close(VNC_CLOSE.paused, "paused: a vault-filled form is on screen");

	// Client bytes are queued until the handshake toward the client is done.
	ws.on("message", (data, isBinary) => {
		if (closed) return;
		if (!isBinary) {
			// Text frames are not RFB. After the handshake they may only be a live mode switch; anything else is rejected.
			if (!handshakeDone) return close(VNC_CLOSE.protocol, "binary RFB only");
			const raw = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
			if (raw.length > 256) return close(VNC_CLOSE.protocol, "control message too large");
			let parsed: unknown;
			try {
				parsed = JSON.parse(raw.toString("utf8"));
			} catch {
				return close(VNC_CLOSE.protocol, "binary RFB only");
			}
			if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as Record<string, unknown>).type === "mode") {
				const mode = (parsed as Record<string, unknown>).mode;
				if (mode === "view" || mode === "control") {
					setControl(mode === "control");
					return;
				}
			}
			return close(VNC_CLOSE.protocol, "binary RFB only");
		}
		const chunk = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
		if (client.length + chunk.length > 2 * 1024 * 1024) return close(VNC_CLOSE.protocol, "too much unparsed input");
		client.push(chunk);
	});
	const readClient = (n: number, deadline: number): Promise<Buffer> => client.read(n, deadline, { closed: "closed", late: "the viewer did not answer in time" });
	const send = (bytes: Buffer) => ws.send(bytes, { binary: true });

	let rest: Buffer;
	try {
		({ socket: upstream, rest } = await connectVnc(target.socketPath, target.password, timeoutMs));
	} catch (error) {
		options.log?.(`browser live view: ${(error as Error).message}`, error);
		return close(VNC_CLOSE.upstream, "the browser's screen is not reachable");
	}
	if (closed) {
		upstream.destroy();
		return;
	}
	const up = upstream;
	up.on("close", () => close(VNC_CLOSE.upstream, "the browser's screen went away"));

	// Toward the client: RFB 3.8, security type None (the owner's session was checked on the upgrade).
	try {
		const deadline = Date.now() + timeoutMs;
		send(Buffer.from("RFB 003.008\n", "latin1"));
		const version = (await readClient(12, deadline)).toString("latin1");
		if (version !== "RFB 003.008\n") throw new Error("unsupported viewer version");
		send(Buffer.from([1, 1]));
		const chosen = (await readClient(1, deadline))[0];
		if (chosen !== 1) throw new Error("unsupported security type");
		send(Buffer.from([0, 0, 0, 0]));
		await readClient(1, deadline); // ClientInit: always shared, whatever the viewer asked
		up.write(Buffer.from([1]));
	} catch (error) {
		return close(VNC_CLOSE.protocol, (error as Error).message.slice(0, 100));
	}
	if (closed) return;
	handshakeDone = true;
	if (control) releaseControl = target.controlStarted();

	// Server to client: unchanged, with backpressure.
	const forward = (chunk: Buffer) => {
		if (closed) return;
		ws.send(chunk, { binary: true }, () => {
			if (up.isPaused() && ws.bufferedAmount < HIGH_WATER / 4) up.resume();
		});
		if (ws.bufferedAmount > HIGH_WATER) up.pause();
	};
	if (rest.length > 0) forward(rest);
	up.on("data", forward);

	// Client to server: parsed and filtered.
	let lastTouch = 0;
	const pump = () => {
		if (closed) return;
		const { messages, used } = parseClientMessages(client.bytes, control);
		client.consume(used);
		for (const m of messages) {
			if (m.kind === "close") return close(VNC_CLOSE.protocol, m.reason);
			if (m.kind === "forward") {
				up.write(m.bytes);
				if (m.input && Date.now() - lastTouch > TOUCH_EVERY_MS) {
					lastTouch = Date.now();
					target.touch();
				}
			}
		}
	};
	client.onChange = pump;
	pump();
}

/** A live-view VNC socket (`/ws/browser-vnc`): closed with its login session, pinged like the main sockets. */
export type VncClient = { socket: WebSocket; alive: boolean; sessionHash: string; userId: number; conversationId: string };
/** Live-view VNC connections per browser at most. */
const MAX_VNC_PER_BROWSER = 4;
/** RFB from the viewer is small (input, requests); clipboard text is capped at 256 KB by the bridge. */
const MAX_VNC_FRAME_BYTES = 512 * 1024;

/** The `/ws/browser-vnc` sockets of the API server: the WebSocket server, the viewers it holds and the bridge of each to its browser. */
export class VncHub {
	readonly wss: WebSocketServer;
	readonly clients = new Set<VncClient>();
	readonly #target: (conversationId: string) => VncTarget | "none" | "no-screen";

	constructor(options: { target: (conversationId: string) => VncTarget | "none" | "no-screen" }) {
		this.#target = options.target;
		this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_VNC_FRAME_BYTES, perMessageDeflate: false, handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false) });
	}

	onHeaders(listener: (headers: string[], req: IncomingMessage) => void): void {
		this.wss.on("headers", listener);
	}

	/** The open sockets, for a forced close at shutdown. */
	sockets(): Iterable<WebSocket> {
		return this.wss.clients;
	}

	/** Stop accepting and forget the viewers (their sockets were closed by the caller). */
	close(): Promise<void> {
		this.clients.clear();
		return new Promise<void>((done) => this.wss.close(() => done()));
	}

	/** `/ws/browser-vnc?conversation=<id>&mode=view|control`, after the Origin and session checks: the screen over RFB; only `mode=control` forwards input. */
	handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, sessionHash: string, userId: number, url: URL): void {
		this.wss.handleUpgrade(req, socket, head, (ws) => this.#onSocket(ws, sessionHash, userId, url));
	}

	#onSocket(socket: WebSocket, sessionHash: string, userId: number, url: URL): void {
		socket.on("error", () => undefined);
		const conversationId = url.searchParams.get("conversation") ?? "";
		const mode = url.searchParams.get("mode") ?? "view";
		if (mode !== "view" && mode !== "control") return socket.close(VNC_CLOSE.protocol, "mode must be view or control");
		if (!/^\d{1,19}$/.test(conversationId)) return socket.close(VNC_CLOSE.noBrowser, "no browser is running in that conversation");
		const target = this.#target(conversationId);
		if (target === "none") return socket.close(VNC_CLOSE.noBrowser, "no browser is running in that conversation");
		if (target === "no-screen") return socket.close(VNC_CLOSE.noScreen, "this browser has no VNC screen");
		if ([...this.clients].filter((c) => c.conversationId === conversationId).length >= MAX_VNC_PER_BROWSER) {
			return socket.close(VNC_CLOSE.busy, "too many live views of this browser");
		}
		const client: VncClient = { socket, alive: true, sessionHash, userId, conversationId };
		this.clients.add(client);
		socket.on("pong", () => {
			client.alive = true;
		});
		socket.on("close", () => this.clients.delete(client));
		void bridgeVnc(socket, target, { control: mode === "control", log: (line, error) => reportProblem("error", "live_view_failed", {}, line, error) }).catch(() => socket.close(VNC_CLOSE.upstream, "live view failed"));
	}
}
