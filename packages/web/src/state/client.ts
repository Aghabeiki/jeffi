/**
 * The connection: one socket, reconnect with backoff, re-subscribe, and an
 * outbox that makes `submit` idempotent (one requestId per message, the same
 * frame re-sent until the server acks it). Plain TypeScript, no DOM: the
 * socket factory and the clock are injected so tests can drive it.
 */
import { type AckDataByFrame, CLOSE_UNAUTHORIZED, type ClientFrame, HEARTBEAT_TIMEOUT_MS, type ServerFrame, type UploadedAttachment } from "@jeffi/shared/protocol";
import type { ConnInfo, OutgoingMessage } from "./store.ts";

export interface SocketLike {
	send(data: string): void;
	close(): void;
	onopen: (() => void) | null;
	/** Browsers pass a CloseEvent; `code` 4401 (CLOSE_UNAUTHORIZED) means the token was rejected. */
	onclose: ((ev?: { code?: number; reason?: string }) => void) | null;
	onerror: (() => void) | null;
	onmessage: ((ev: { data: unknown }) => void) | null;
}

export type SocketFactory = () => SocketLike;

export interface Clock {
	now(): number;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

export const realClock: Clock = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
	clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface ClientOptions {
	createSocket: SocketFactory;
	onFrame: (frame: ServerFrame) => void;
	onConn: (conn: ConnInfo) => void;
	onOutbox: (outbox: OutgoingMessage[]) => void;
	clock?: Clock;
	random?: () => number;
	newId?: () => string;
	/** Re-send an unacked submit after this long while connected. */
	ackTimeoutMs?: number;
	baseDelayMs?: number;
	maxDelayMs?: number;
	/** Closes before any `hello` after which the token is suspected (fallback when no close code says so). */
	authSuspectAfter?: number;
	/** No frame at all for this long means the socket is dead (the server sends heartbeats). */
	silenceTimeoutMs?: number;
	/** Drop a sent (acked) message that never showed up in the transcript after this long. */
	sentTtlMs?: number;
}

export type AckResult = { ok: true; data?: unknown } | { ok: false; error: string };

/** The ack of a request frame: typed by `AckDataByFrame` when the frame answers with data, else an untyped `AckResult`. */
export type AckOf<T extends string> = T extends keyof AckDataByFrame ? { ok: true; data: AckDataByFrame[T] } | { ok: false; error: string } : AckResult;

/** Frames that can carry a reqId, without it. */
export type RequestFrame = ClientFrame extends infer F ? (F extends ClientFrame ? Omit<F, "reqId"> : never) : never;

interface PendingRequest {
	resolve: (r: AckResult) => void;
	timer: unknown;
}

export function randomId(): string {
	const c = globalThis.crypto;
	if (c && typeof c.randomUUID === "function") return c.randomUUID();
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Exponential backoff with jitter, capped. `attempt` starts at 1. */
export function backoffDelay(attempt: number, base: number, max: number, random: () => number): number {
	const exp = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
	return Math.round(exp * (0.5 + random() * 0.5));
}

export class Client {
	private readonly opts: Required<Omit<ClientOptions, "clock" | "random" | "newId">>;
	private readonly clock: Clock;
	private readonly random: () => number;
	private readonly newId: () => string;
	private socket: SocketLike | null = null;
	/** True after `hello` on the current socket. */
	private ready = false;
	private inHello = false;
	private stopped = true;
	/** Stopped by CLOSE_UNAUTHORIZED, until `resume`. */
	private refused = false;
	private retryTimer: unknown = null;
	private conn: ConnInfo = { phase: "connecting", attempt: 0, everConnected: false, authSuspect: false };
	private silenceTimer: unknown = null;
	private closesBeforeHello = 0;
	private subscribed: string | null = null;
	private outbox: OutgoingMessage[] = [];
	private readonly ackTimers = new Map<string, unknown>();
	private readonly pending = new Map<string, PendingRequest>();

	constructor(options: ClientOptions) {
		this.opts = {
			ackTimeoutMs: 10_000,
			baseDelayMs: 500,
			maxDelayMs: 15_000,
			authSuspectAfter: 3,
			silenceTimeoutMs: HEARTBEAT_TIMEOUT_MS,
			sentTtlMs: 60_000,
			...options,
		};
		this.clock = options.clock ?? realClock;
		this.random = options.random ?? Math.random;
		this.newId = options.newId ?? randomId;
	}

	get connection(): ConnInfo {
		return this.conn;
	}

	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.open();
	}

	stop(): void {
		this.stopped = true;
		this.refused = false;
		this.clearRetry();
		this.dropSocket();
		this.failPending("stopped");
	}

	/** The sign-in turned out to be good after all: go on after a refusal, on the backoff. */
	resume(): void {
		if (!this.refused) return;
		this.refused = false;
		this.stopped = false;
		this.scheduleRetry();
	}

	/** Reconnect right away (network came back, tab became visible). No-op while connected. */
	reconnectNow(): void {
		if (this.stopped || this.ready) return;
		if (this.socket && this.conn.phase === "connecting") return;
		this.clearRetry();
		this.dropSocket();
		this.open();
	}

	/** Drop the socket and open a new one now, even if it looks connected (it may be a zombie after the device slept). */
	forceReconnect(): void {
		if (this.stopped) return;
		this.clearRetry();
		this.dropSocket();
		this.failPending("disconnected");
		this.open();
	}

	/** Subscribe to one conversation; remembered and re-sent after every reconnect. */
	subscribe(conversationId: string): void {
		if (this.subscribed === conversationId) return;
		const previous = this.subscribed;
		this.subscribed = conversationId;
		if (!this.ready || this.inHello) return;
		if (previous) this.sendRaw({ type: "unsubscribe", conversationId: previous });
		this.sendRaw({ type: "subscribe", conversationId });
	}

	get subscription(): string | null {
		return this.subscribed;
	}

	/** Send a request frame and resolve with its ack; resolves `{ok:false}` if offline or no ack arrives. */
	request<F extends RequestFrame>(frame: F, timeoutMs = 15_000): Promise<AckOf<F["type"]>> {
		const failed = (error: string) => ({ ok: false, error }) as AckOf<F["type"]>;
		if (!this.ready || !this.socket) return Promise.resolve(failed("offline"));
		const reqId = this.newId();
		return new Promise<AckOf<F["type"]>>((resolve) => {
			const timer = this.clock.setTimeout(() => {
				this.pending.delete(reqId);
				resolve(failed("timeout"));
			}, timeoutMs);
			this.pending.set(reqId, { resolve: resolve as (r: AckResult) => void, timer });
			this.sendRaw({ ...frame, reqId } as ClientFrame);
		});
	}

	/** Queue a message. It is sent now if connected, otherwise after the next `hello`. */
	submit(conversationId: string, text: string, mode: "follow_up" | "steer" = "follow_up", attachments: UploadedAttachment[] = []): OutgoingMessage {
		const msg: OutgoingMessage = {
			requestId: this.newId(),
			reqId: this.newId(),
			conversationId,
			text,
			mode,
			...(attachments.length === 0 ? {} : { attachments }),
			at: this.clock.now(),
			state: "pending",
			attempts: 0,
		};
		this.outbox = [...this.outbox, msg];
		this.emitOutbox();
		if (this.ready) this.sendSubmit(msg);
		return msg;
	}

	/**
	 * Reconcile sent (acked) messages with what the server shows: a message whose requestId is committed (`committed`)
	 * is retired; one that is queued (`queued`) is remembered as seen, and retired once it leaves the queue without
	 * being committed (withdrawn). With `authoritative` (a snapshot), a sent message the conversation does not show is
	 * retired too.
	 */
	reconcile(conversationId: string, committed: ReadonlySet<string>, queued: ReadonlySet<string>, authoritative = false): void {
		let changed = false;
		const now = this.clock.now();
		const next: OutgoingMessage[] = [];
		for (const m of this.outbox) {
			if (m.state === "sent" && now - (m.sentAt ?? now) > this.opts.sentTtlMs) {
				changed = true;
				continue;
			}
			if (m.conversationId !== conversationId) {
				next.push(m);
				continue;
			}
			if (committed.has(m.requestId) && m.state !== "failed") {
				this.clearAckTimer(m.requestId);
				// A pending one whose ack is still on its way: keep it until the ack, hidden by the transcript.
				if (m.state === "sent") {
					changed = true;
					continue;
				}
			}
			if (m.state === "sent") {
				if (queued.has(m.requestId)) {
					if (!m.queuedSeen) {
						changed = true;
						next.push({ ...m, queuedSeen: true });
						continue;
					}
				} else if (m.queuedSeen || authoritative) {
					changed = true;
					continue;
				}
			}
			next.push(m);
		}
		if (changed) {
			this.outbox = next;
			this.emitOutbox();
		}
	}

	/** Re-send a message that failed (new attempt keeps the same requestId). */
	retry(requestId: string): void {
		const msg = this.outbox.find((m) => m.requestId === requestId);
		if (!msg || msg.state !== "failed") return;
		this.replace({ ...msg, state: "pending", error: undefined });
		if (this.ready) this.sendSubmit(this.outbox.find((m) => m.requestId === requestId)!);
	}

	/** Forget an unacked message (only safe for failed ones; a pending one may still land). */
	discard(requestId: string): void {
		this.clearAckTimer(requestId);
		this.outbox = this.outbox.filter((m) => m.requestId !== requestId);
		this.emitOutbox();
	}

	// ------------------------------------------------------------ internals

	private open(): void {
		this.setConn({ ...this.conn, phase: this.conn.everConnected ? "reconnecting" : "connecting", nextRetryAt: undefined });
		let sock: SocketLike;
		try {
			sock = this.opts.createSocket();
		} catch {
			this.scheduleRetry();
			return;
		}
		this.socket = sock;
		sock.onopen = () => {
			// Wait for hello, but not forever: an open socket that stays silent is dead.
			if (this.socket === sock) this.armSilence();
		};
		sock.onmessage = (ev) => {
			if (this.socket !== sock) return;
			let frame: ServerFrame;
			try {
				frame = JSON.parse(String(ev.data)) as ServerFrame;
			} catch {
				return;
			}
			if (!frame || typeof frame !== "object" || typeof (frame as { type?: unknown }).type !== "string") return;
			this.armSilence();
			this.handle(frame);
		};
		sock.onerror = () => {
			/* close follows */
		};
		sock.onclose = (ev) => {
			if (this.socket !== sock) return;
			this.socket = null;
			this.clearSilence();
			const hadHello = this.ready;
			this.ready = false;
			this.clearAllAckTimers();
			this.failPending("disconnected");
			if (ev?.code === CLOSE_UNAUTHORIZED) {
				// Never retry on its own: the app asks whether the sign-in is really gone (see `resume`).
				this.stopped = true;
				this.refused = true;
				this.clearRetry();
				const phase = this.conn.everConnected ? "reconnecting" : "offline";
				this.setConn({ ...this.conn, phase, attempt: Math.max(1, this.conn.attempt), nextRetryAt: undefined, authSuspect: false, authRejected: true });
				return;
			}
			if (!hadHello) this.closesBeforeHello += 1;
			if (this.stopped) return;
			this.scheduleRetry();
		};
	}

	private handle(frame: ServerFrame): void {
		if (frame.type === "hello") {
			this.ready = true;
			this.closesBeforeHello = 0;
			this.setConn({ phase: "connected", attempt: 0, everConnected: true, authSuspect: false });
			this.inHello = true;
			try {
				this.opts.onFrame(frame);
			} finally {
				this.inHello = false;
			}
			// The app may pick a conversation inside onFrame(hello); subscribe once, after it.
			if (this.subscribed) this.sendRaw({ type: "subscribe", conversationId: this.subscribed });
			for (const msg of this.outbox) if (msg.state === "pending") this.sendSubmit(msg);
			return;
		}
		if (frame.type === "ack") {
			const req = this.pending.get(frame.reqId);
			if (req) {
				this.pending.delete(frame.reqId);
				this.clock.clearTimeout(req.timer);
				req.resolve(frame.ok ? { ok: true, data: frame.data } : { ok: false, error: frame.error });
			}
			const msg = this.outbox.find((m) => m.reqId === frame.reqId);
			if (msg) {
				this.clearAckTimer(msg.requestId);
				if (frame.ok) {
					// Keep it on screen until the transcript shows it (see reconcile), so it never blinks out.
					if (msg.state === "pending") this.replace({ ...msg, state: "sent", sentAt: this.clock.now() });
				} else {
					this.replace({ ...msg, state: "failed", error: frame.error });
				}
			}
		}
		this.opts.onFrame(frame);
	}

	private sendSubmit(msg: OutgoingMessage): void {
		const frame: ClientFrame = {
			type: "submit",
			reqId: msg.reqId,
			conversationId: msg.conversationId,
			text: msg.text,
			requestId: msg.requestId,
			mode: msg.mode,
			...(msg.attachments === undefined ? {} : { attachments: msg.attachments.map((a) => a.id) }),
		};
		this.replace({ ...msg, attempts: msg.attempts + 1 });
		this.sendRaw(frame);
		this.clearAckTimer(msg.requestId);
		this.ackTimers.set(
			msg.requestId,
			this.clock.setTimeout(() => {
				this.ackTimers.delete(msg.requestId);
				const current = this.outbox.find((m) => m.requestId === msg.requestId);
				// (only "pending" ones are re-sent; "sent" means acked)
				if (current && current.state === "pending" && this.ready) this.sendSubmit(current);
			}, this.opts.ackTimeoutMs),
		);
	}

	private sendRaw(frame: ClientFrame): void {
		if (!this.socket) return;
		try {
			this.socket.send(JSON.stringify(frame));
		} catch {
			/* the close handler takes over */
		}
	}

	private scheduleRetry(): void {
		this.clearRetry();
		const attempt = this.conn.attempt + 1;
		const delay = backoffDelay(attempt, this.opts.baseDelayMs, this.opts.maxDelayMs, this.random);
		this.setConn({
			phase: this.conn.everConnected ? "reconnecting" : "offline",
			attempt,
			everConnected: this.conn.everConnected,
			nextRetryAt: this.clock.now() + delay,
			authSuspect: this.closesBeforeHello >= this.opts.authSuspectAfter,
		});
		this.retryTimer = this.clock.setTimeout(() => {
			this.retryTimer = null;
			this.open();
		}, delay);
	}

	/** (Re)start the dead-socket watchdog: any frame proves the socket is alive. */
	private armSilence(): void {
		this.clearSilence();
		const sock = this.socket;
		this.silenceTimer = this.clock.setTimeout(() => {
			this.silenceTimer = null;
			if (this.socket === sock && !this.stopped) this.forceReconnect();
		}, this.opts.silenceTimeoutMs);
	}

	private clearSilence(): void {
		if (this.silenceTimer !== null) this.clock.clearTimeout(this.silenceTimer);
		this.silenceTimer = null;
	}

	private clearRetry(): void {
		if (this.retryTimer !== null) this.clock.clearTimeout(this.retryTimer);
		this.retryTimer = null;
	}

	private dropSocket(): void {
		const s = this.socket;
		this.socket = null;
		this.clearSilence();
		this.ready = false;
		this.clearAllAckTimers();
		if (s) {
			s.onclose = null;
			s.onmessage = null;
			try {
				s.close();
			} catch {
				/* ignore */
			}
		}
	}

	private failPending(error: string): void {
		for (const [id, req] of this.pending) {
			this.clock.clearTimeout(req.timer);
			req.resolve({ ok: false, error });
			this.pending.delete(id);
		}
	}

	private clearAckTimer(requestId: string): void {
		const t = this.ackTimers.get(requestId);
		if (t !== undefined) this.clock.clearTimeout(t);
		this.ackTimers.delete(requestId);
	}

	private clearAllAckTimers(): void {
		for (const t of this.ackTimers.values()) this.clock.clearTimeout(t);
		this.ackTimers.clear();
	}

	private replace(msg: OutgoingMessage): void {
		this.outbox = this.outbox.map((m) => (m.requestId === msg.requestId ? msg : m));
		this.emitOutbox();
	}

	private setConn(conn: ConnInfo): void {
		this.conn = conn;
		this.opts.onConn(conn);
	}

	private emitOutbox(): void {
		this.opts.onOutbox(this.outbox);
	}
}
