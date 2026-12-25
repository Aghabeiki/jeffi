import type { ClientFrame, ServerFrame } from "@jeffi/shared/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { backoffDelay, Client, type Clock, type SocketLike } from "./client.ts";
import type { ConnInfo, OutgoingMessage } from "./store.ts";

class FakeClock implements Clock {
	t = 0;
	private timers: { at: number; fn: () => void; id: number }[] = [];
	private seq = 0;
	now() {
		return this.t;
	}
	setTimeout(fn: () => void, ms: number) {
		const id = ++this.seq;
		this.timers.push({ at: this.t + ms, fn, id });
		return id;
	}
	clearTimeout(h: unknown) {
		this.timers = this.timers.filter((x) => x.id !== h);
	}
	advance(ms: number) {
		const end = this.t + ms;
		for (;;) {
			this.timers.sort((a, b) => a.at - b.at);
			const next = this.timers[0];
			if (!next || next.at > end) break;
			this.timers.shift();
			this.t = next.at;
			next.fn();
		}
		this.t = end;
	}
}

class FakeSocket implements SocketLike {
	sent: ClientFrame[] = [];
	closed = false;
	onopen: (() => void) | null = null;
	onclose: ((ev?: { code?: number; reason?: string }) => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((ev: { data: unknown }) => void) | null = null;
	send(data: string) {
		this.sent.push(JSON.parse(data) as ClientFrame);
	}
	close() {
		this.closed = true;
	}
	/** Server side helpers. */
	deliver(f: ServerFrame) {
		this.onmessage?.({ data: JSON.stringify(f) });
	}
	drop(code?: number) {
		this.onclose?.(code === undefined ? undefined : { code });
	}
}

const hello: ServerFrame = {
	type: "hello",
	agent: { name: "jeffi", version: "1", protocol: 1, modelReady: true, vault: "absent" },
	hosts: [],
	conversations: [],
	rootConversationId: "root",
	serverTime: 0,
};

describe("Client", () => {
	let clock: FakeClock;
	let sockets: FakeSocket[];
	let frames: ServerFrame[];
	let conns: ConnInfo[];
	let outbox: OutgoingMessage[];
	let client: Client;
	let ids: number;

	const sock = () => sockets[sockets.length - 1]!;

	beforeEach(() => {
		clock = new FakeClock();
		sockets = [];
		frames = [];
		conns = [];
		outbox = [];
		ids = 0;
		client = new Client({
			createSocket: () => {
				const s = new FakeSocket();
				sockets.push(s);
				return s;
			},
			onFrame: (f) => frames.push(f),
			onConn: (c) => conns.push(c),
			onOutbox: (o) => (outbox = o),
			clock,
			random: () => 1,
			newId: () => `id${++ids}`,
			ackTimeoutMs: 5000,
			baseDelayMs: 100,
			maxDelayMs: 1000,
		});
	});

	it("connects, waits for hello, then subscribes", () => {
		client.subscribe("c1");
		client.start();
		expect(sock().sent).toEqual([]);
		sock().deliver(hello);
		expect(sock().sent).toEqual([{ type: "subscribe", conversationId: "c1" }]);
		expect(client.connection.phase).toBe("connected");
	});

	it("subscribing inside the hello handler sends exactly one subscribe", () => {
		client = new Client({
			createSocket: () => {
				const s = new FakeSocket();
				sockets.push(s);
				return s;
			},
			onFrame: (f) => {
				if (f.type === "hello") client.subscribe(f.rootConversationId);
			},
			onConn: () => {},
			onOutbox: () => {},
			clock,
		});
		client.start();
		sock().deliver(hello);
		expect(sock().sent).toEqual([{ type: "subscribe", conversationId: "root" }]);
	});

	it("switching conversation unsubscribes the old one", () => {
		client.subscribe("c1");
		client.start();
		sock().deliver(hello);
		client.subscribe("c2");
		expect(sock().sent.slice(1)).toEqual([
			{ type: "unsubscribe", conversationId: "c1" },
			{ type: "subscribe", conversationId: "c2" },
		]);
	});

	it("reconnects with growing, capped backoff and re-subscribes on the new socket", () => {
		client.subscribe("c1");
		client.start();
		sock().deliver(hello);
		sock().drop();
		expect(client.connection.phase).toBe("reconnecting");
		expect(sockets).toHaveLength(1);
		clock.advance(99);
		expect(sockets).toHaveLength(1);
		clock.advance(1);
		expect(sockets).toHaveLength(2);
		sock().drop();
		clock.advance(199);
		expect(sockets).toHaveLength(2);
		clock.advance(1);
		expect(sockets).toHaveLength(3);
		sock().deliver(hello);
		expect(sock().sent).toEqual([{ type: "subscribe", conversationId: "c1" }]);
		expect(client.connection.attempt).toBe(0);
	});

	it("backoff is capped and jittered", () => {
		expect(backoffDelay(1, 500, 15000, () => 1)).toBe(500);
		expect(backoffDelay(10, 500, 15000, () => 1)).toBe(15000);
		expect(backoffDelay(10, 500, 15000, () => 0)).toBe(7500);
	});

	it("a submit with files names their upload ids, keeps them for the row on screen, and re-sends them", () => {
		client.start();
		sock().deliver(hello);
		const msg = client.submit("c1", "", "follow_up", [{ id: "u1", kind: "text", name: "a.txt", size: 1 }]);
		expect(msg.attachments?.map((a) => a.name)).toEqual(["a.txt"]);
		sock().drop();
		clock.advance(100);
		sock().deliver(hello);
		expect(sock().sent.filter((f) => f.type === "submit")).toEqual([expect.objectContaining({ attachments: ["u1"] })]);
	});

	it("submit is idempotent: same requestId and reqId re-sent after reconnect until acked", () => {
		client.subscribe("c1");
		client.start();
		sock().deliver(hello);
		const msg = client.submit("c1", "restart nginx");
		const first = sock().sent.find((f) => f.type === "submit");
		expect(first).toMatchObject({ type: "submit", requestId: msg.requestId, reqId: msg.reqId, text: "restart nginx", mode: "follow_up" });
		expect(outbox).toHaveLength(1);

		sock().drop();
		clock.advance(100);
		sock().deliver(hello);
		const resent = sock().sent.filter((f) => f.type === "submit");
		expect(resent).toEqual([first]);
		// subscribe goes before the re-sent submit
		expect(sock().sent[0]).toEqual({ type: "subscribe", conversationId: "c1" });

		sock().deliver({ type: "ack", reqId: msg.reqId, ok: true });
		// acked: kept as "sent" until the transcript shows it, never re-sent
		expect(outbox).toMatchObject([{ requestId: msg.requestId, state: "sent" }]);
		// a late duplicate ack is harmless
		sock().deliver({ type: "ack", reqId: msg.reqId, ok: true });
		expect(outbox).toHaveLength(1);
		sock().drop();
		clock.advance(100);
		sock().deliver(hello);
		expect(sock().sent.filter((f) => f.type === "submit")).toHaveLength(0);
		client.reconcile("c1", new Set([msg.requestId]), new Set());
		expect(outbox).toHaveLength(0);
	});

	it("messages typed while offline are sent after the next hello", () => {
		client.subscribe("c1");
		client.start();
		client.submit("c1", "hello?");
		expect(sock().sent).toEqual([]);
		sock().deliver(hello);
		expect(sock().sent.map((f) => f.type)).toEqual(["subscribe", "submit"]);
	});

	it("re-sends on ack timeout while connected", () => {
		client.start();
		sock().deliver(hello);
		const msg = client.submit("c1", "x");
		clock.advance(5000);
		const submits = sock().sent.filter((f) => f.type === "submit");
		expect(submits).toHaveLength(2);
		expect(submits[0]).toEqual(submits[1]);
		expect(outbox[0]?.attempts).toBe(2);
		sock().deliver({ type: "ack", reqId: msg.reqId, ok: true });
		clock.advance(20_000);
		expect(sock().sent.filter((f) => f.type === "submit")).toHaveLength(2);
	});

	it("a negative ack is terminal: marked failed, not retried", () => {
		client.start();
		sock().deliver(hello);
		const msg = client.submit("c1", "x");
		sock().deliver({ type: "ack", reqId: msg.reqId, ok: false, error: "no_model" });
		expect(outbox[0]).toMatchObject({ state: "failed", error: "no_model" });
		clock.advance(30_000);
		expect(sock().sent.filter((f) => f.type === "submit")).toHaveLength(1);
		client.retry(msg.requestId);
		const submits = sock().sent.filter((f) => f.type === "submit");
		expect(submits).toHaveLength(2);
		expect(submits[1]).toMatchObject({ requestId: msg.requestId });
		client.discard(msg.requestId);
		expect(outbox).toHaveLength(0);
	});

	it("request() resolves with the ack, or offline/disconnected", async () => {
		expect(await client.request({ type: "abort", conversationId: "c1" })).toEqual({ ok: false, error: "offline" });
		client.start();
		sock().deliver(hello);
		const p = client.request({ type: "new_conversation", title: "x" });
		const sent = sock().sent.at(-1)!;
		expect(sent.type).toBe("new_conversation");
		sock().deliver({ type: "ack", reqId: sent.reqId!, ok: true, data: { conversationId: "c9" } });
		expect(await p).toEqual({ ok: true, data: { conversationId: "c9" } });

		const p2 = client.request({ type: "abort", conversationId: "c1" });
		sock().drop();
		expect(await p2).toEqual({ ok: false, error: "disconnected" });
	});

	it("flags a suspected bad token after repeated closes before hello", () => {
		client.start();
		for (let i = 0; i < 3; i++) {
			sock().drop();
			clock.advance(10_000);
		}
		expect(conns.at(-1)?.authSuspect).toBe(true);
		expect(client.connection.phase).toBe("connecting");
		sock().drop();
		expect(client.connection.phase).toBe("offline");
	});

	it("reconnectNow skips the backoff wait", () => {
		client.start();
		sock().deliver(hello);
		sock().drop();
		expect(sockets).toHaveLength(1);
		client.reconnectNow();
		expect(sockets).toHaveLength(2);
		// no extra socket when the scheduled retry would have fired
		clock.advance(1000);
		expect(sockets).toHaveLength(2);
	});

	it("forceReconnect replaces a live-looking socket and re-subscribes", () => {
		client.subscribe("c1");
		client.start();
		sock().deliver(hello);
		const old = sock();
		client.forceReconnect();
		expect(old.closed).toBe(true);
		expect(sockets).toHaveLength(2);
		old.deliver({ type: "live", conversationId: "c1", live: { status: "idle", tools: [], approvals: [], queue: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } } });
		expect(frames.filter((f) => f.type === "live")).toHaveLength(0); // the old socket is detached
		sock().deliver(hello);
		expect(sock().sent).toEqual([{ type: "subscribe", conversationId: "c1" }]);
	});

	it("ignores malformed frames", () => {
		client.start();
		sock().onmessage?.({ data: "not json" });
		sock().onmessage?.({ data: "42" });
		expect(frames).toEqual([]);
	});

	it("a sent message seen in the queue is retired when it leaves it uncommitted (withdrawn)", () => {
		client.start();
		sock().deliver(hello);
		const msg = client.submit("c1", "later");
		sock().deliver({ type: "ack", reqId: msg.reqId, ok: true });
		client.reconcile("c1", new Set(), new Set());
		expect(outbox).toHaveLength(1); // not seen yet: may still arrive
		client.reconcile("c1", new Set(), new Set([msg.requestId]));
		expect(outbox[0]).toMatchObject({ queuedSeen: true });
		client.reconcile("c1", new Set(), new Set());
		expect(outbox).toHaveLength(0);
		// A snapshot that does not show a sent message retires it too.
		const m2 = client.submit("c1", "x");
		sock().deliver({ type: "ack", reqId: m2.reqId, ok: true });
		client.reconcile("c1", new Set(), new Set(), true);
		expect(outbox).toHaveLength(0);
	});

	it("close code 4401 means the token was rejected: no retry", () => {
		client.start();
		sock().drop(4401);
		expect(client.connection).toMatchObject({ authRejected: true, phase: "offline" });
		clock.advance(60_000);
		expect(sockets).toHaveLength(1);
	});

	it("a refusal after a good connection reads as reconnecting; resume goes on with the backoff, once", () => {
		client.start();
		sock().deliver(hello);
		sock().drop(4401);
		expect(client.connection).toMatchObject({ authRejected: true, phase: "reconnecting", attempt: 1, authSuspect: false });
		client.resume();
		client.resume();
		expect(client.connection.authRejected).toBeUndefined();
		expect(sockets).toHaveLength(1); // not at once: a refusal that repeats must not spin
		clock.advance(10_000);
		expect(sockets).toHaveLength(2);
		sock().deliver(hello);
		expect(client.connection.phase).toBe("connected");
	});

	it("resume does nothing for a client that was not refused, or was stopped since", () => {
		client.start();
		sock().deliver(hello);
		client.resume();
		sock().drop(4401);
		client.stop();
		client.resume();
		clock.advance(60_000);
		expect(sockets).toHaveLength(1);
	});

	it("a silent socket is replaced after the heartbeat timeout", () => {
		client.subscribe("c1");
		client.start();
		sock().onopen?.();
		sock().deliver(hello);
		clock.advance(39_000);
		sock().deliver({ type: "heartbeat", serverTime: 1 });
		clock.advance(39_000);
		expect(sockets).toHaveLength(1);
		clock.advance(1_001);
		expect(sockets).toHaveLength(2);
		expect(sockets[0]!.closed).toBe(true);
		sock().deliver(hello);
		expect(sock().sent).toEqual([{ type: "subscribe", conversationId: "c1" }]);
	});
});
