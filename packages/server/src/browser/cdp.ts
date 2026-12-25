/**
 * A small Chrome DevTools Protocol client (no dependency). The browser container exposes no debugging port: Chromium
 * runs with `--remote-debugging-pipe` and the container forwards that pipe to one Unix socket (docker/browser). On the
 * pipe every message is one JSON object followed by a NUL byte.
 *
 * One connection carries the browser target and every page through flattened sessions (`Target.attachToTarget` with
 * `flatten: true`): a command for a page carries its `sessionId`, and events say which session they came from.
 *
 * Why not chrome-remote-interface or playwright-core: both expect a WebSocket endpoint (playwright also wants to own the
 * browser's lifecycle and pulls in ~10 MB); the pipe needs framing only, and the few domains used here (Target, Page,
 * Runtime, DOM, Input, Accessibility, Browser) are plain request/response plus events.
 *
 * Protocol frames are never logged: they carry page content and, during a vault fill, credentials.
 */
import { connect, type Socket } from "node:net";
import { reportProblem } from "../diagnostics/problem.ts";

export interface CdpTransport {
	send(message: string): void;
	/** One complete message (without its terminator). */
	onMessage(listener: (message: string) => void): void;
	onClose(listener: (error?: Error) => void): void;
	close(): void;
}

/** NUL-delimited JSON over a stream (Chromium's --remote-debugging-pipe). */
export function pipeTransport(socket: Socket): CdpTransport {
	// The unfinished message as the chunks that make it: joined once, when its NUL arrives. Appending to one string and
	// searching it per chunk would copy the whole message again for every 64 KB chunk.
	let partial: string[] = [];
	const messages: ((message: string) => void)[] = [];
	const closes: ((error?: Error) => void)[] = [];
	let closed = false;
	let lastError: Error | undefined;
	const finish = () => {
		if (closed) return;
		closed = true;
		for (const listener of closes) listener(lastError);
	};
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		let start = 0;
		for (let at = chunk.indexOf("\0"); at >= 0; at = chunk.indexOf("\0", start)) {
			partial.push(chunk.slice(start, at));
			const message = partial.join("");
			partial = [];
			start = at + 1;
			if (message !== "") for (const listener of messages) listener(message);
		}
		if (start < chunk.length) partial.push(chunk.slice(start));
	});
	socket.on("error", (error) => {
		lastError = error;
	});
	socket.on("close", finish);
	return {
		send(message) {
			if (closed) throw new CdpError("the browser connection is closed");
			socket.write(`${message}\0`);
		},
		onMessage: (listener) => void messages.push(listener),
		onClose: (listener) => void (closed ? listener(lastError) : closes.push(listener)),
		close: () => socket.destroy(),
	};
}

/** Connect to a Unix socket and wrap it as a pipe transport. */
export function connectPipe(path: string, timeoutMs = 10_000): Promise<CdpTransport> {
	return new Promise((resolve, reject) => {
		const socket = connect(path);
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new CdpError(`connecting to the browser timed out after ${timeoutMs} ms`));
		}, timeoutMs);
		socket.once("connect", () => {
			clearTimeout(timer);
			resolve(pipeTransport(socket));
		});
		socket.once("error", (error) => {
			clearTimeout(timer);
			reject(new CdpError(`cannot connect to the browser: ${(error as NodeJS.ErrnoException).code ?? error.message}`));
		});
	});
}

export class CdpError extends Error {
	override name = "CdpError";
	/** The protocol's error code, when the browser answered with an error. */
	readonly code: number | undefined;
	constructor(message: string, code?: number) {
		super(message);
		this.code = code;
	}
}

// biome-ignore lint/suspicious/noExplicitAny: protocol results are loosely shaped JSON.
export type CdpResult = any;
export type CdpEventListener = (params: CdpResult, sessionId: string | undefined) => void;

type Pending = { resolve: (value: CdpResult) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; method: string };

export class CdpConnection {
	readonly #transport: CdpTransport;
	readonly #pending = new Map<number, Pending>();
	readonly #listeners = new Map<string, Set<CdpEventListener>>();
	readonly #closeListeners = new Set<(error?: Error) => void>();
	readonly #timeoutMs: number;
	#next = 1;
	#closed = false;

	constructor(transport: CdpTransport, options: { timeoutMs?: number } = {}) {
		this.#transport = transport;
		this.#timeoutMs = options.timeoutMs ?? 30_000;
		transport.onMessage((text) => this.#receive(text));
		transport.onClose((error) => this.#finish(error));
	}

	get closed(): boolean {
		return this.#closed;
	}

	/** Send a command (to a flattened session when `sessionId` is given) and wait for its result. */
	send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs?: number): Promise<CdpResult> {
		if (this.#closed) return Promise.reject(new CdpError("the browser connection is closed"));
		const id = this.#next++;
		return new Promise((resolve, reject) => {
			const limit = timeoutMs ?? this.#timeoutMs;
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new CdpError(`${method} timed out after ${limit} ms`));
			}, limit);
			this.#pending.set(id, { resolve, reject, timer, method });
			try {
				this.#transport.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
			} catch (error) {
				clearTimeout(timer);
				this.#pending.delete(id);
				reject(error instanceof CdpError ? error : new CdpError(`sending ${method} failed`));
			}
		});
	}

	/** Listen to an event (`Page.loadEventFired`), or to every event with `"*"` (then `params` is `{ method, params }`). */
	on(method: string, listener: CdpEventListener): () => void {
		let set = this.#listeners.get(method);
		if (set === undefined) {
			set = new Set();
			this.#listeners.set(method, set);
		}
		set.add(listener);
		return () => set.delete(listener);
	}

	/** Resolve with the first `method` event (optionally from one session and matching `filter`), or reject on timeout. */
	waitFor(method: string, options: { sessionId?: string; timeoutMs: number; filter?: (params: CdpResult) => boolean }): Promise<CdpResult> {
		if (this.#closed) return Promise.reject(new CdpError("the browser connection is closed"));
		return new Promise((resolve, reject) => {
			const done = () => {
				clearTimeout(timer);
				off();
				offClose();
			};
			const off = this.on(method, (params, sessionId) => {
				if (options.sessionId !== undefined && sessionId !== options.sessionId) return;
				if (options.filter !== undefined && !options.filter(params)) return;
				done();
				resolve(params);
			});
			// A closed connection never sends the event: end the wait now, not at the timeout.
			const offClose = this.onClose(() => {
				done();
				reject(new CdpError("the browser connection is closed"));
			});
			const timer = setTimeout(() => {
				done();
				reject(new CdpError(`no ${method} within ${options.timeoutMs} ms`));
			}, options.timeoutMs);
		});
	}

	onClose(listener: (error?: Error) => void): () => void {
		if (this.#closed) {
			listener();
			return () => undefined;
		}
		this.#closeListeners.add(listener);
		return () => this.#closeListeners.delete(listener);
	}

	close(): void {
		this.#transport.close();
		this.#finish();
	}

	#receive(text: string): void {
		let message: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { message?: unknown; code?: unknown }; sessionId?: unknown };
		try {
			message = JSON.parse(text);
		} catch {
			return;
		}
		if (typeof message.id === "number") {
			const pending = this.#pending.get(message.id);
			if (pending === undefined) return;
			this.#pending.delete(message.id);
			clearTimeout(pending.timer);
			if (message.error !== undefined) {
				pending.reject(new CdpError(`${pending.method}: ${String(message.error.message ?? "protocol error")}`, typeof message.error.code === "number" ? message.error.code : undefined));
			} else pending.resolve(message.result ?? {});
			return;
		}
		if (typeof message.method !== "string") return;
		const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
		for (const listener of this.#listeners.get(message.method) ?? []) this.#call(listener, message.params ?? {}, sessionId);
		for (const listener of this.#listeners.get("*") ?? []) this.#call(listener, { method: message.method, params: message.params ?? {} }, sessionId);
	}

	#call(listener: CdpEventListener, params: unknown, sessionId: string | undefined): void {
		try {
			listener(params, sessionId);
		} catch (error) {
			// Never the frame: it may hold page content or a filled credential.
			reportProblem("error", "browser_listener_failed", {}, `[browser] CDP event listener failed: ${(error as Error).name}`, error);
		}
	}

	#finish(error?: Error): void {
		if (this.#closed) return;
		this.#closed = true;
		const reason = new CdpError(error ? `the browser connection closed (${(error as NodeJS.ErrnoException).code ?? error.message})` : "the browser connection closed");
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(reason);
		}
		this.#pending.clear();
		for (const listener of this.#closeListeners) {
			try {
				listener(error);
			} catch {
				/* ignore */
			}
		}
		this.#closeListeners.clear();
	}
}

/** Attach to a target (a flattened session): its session id, or undefined when the reply carries none. The one tab-attach every caller shares. */
export async function attachTarget(conn: Pick<CdpConnection, "send">, targetId: string, timeoutMs?: number): Promise<string | undefined> {
	const attached = (await conn.send("Target.attachToTarget", { targetId, flatten: true }, undefined, timeoutMs)) as { sessionId?: unknown } | undefined;
	return typeof attached?.sessionId === "string" ? attached.sessionId : undefined;
}
