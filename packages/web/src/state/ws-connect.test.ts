import { CLOSE_UNAUTHORIZED } from "@jeffi/shared/protocol";
import { describe, expect, it, vi } from "vitest";
import type { SocketLike } from "./client.ts";
import { Client } from "./client.ts";
import { fetchWsTicket, openAuthenticatedWebSocket, type TicketResult, ticketSocketFactory, wsProtocols } from "./ws-connect.ts";

class FakeSocket implements SocketLike {
	onopen: (() => void) | null = null;
	onclose: ((ev?: { code?: number; reason?: string }) => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((ev: { data: unknown }) => void) | null = null;
	sent: string[] = [];
	closed = false;
	readonly url: string;
	readonly protocols: string[];
	constructor(url: string, protocols: string[]) {
		this.url = url;
		this.protocols = protocols;
	}
	send(data: string): void {
		this.sent.push(data);
	}
	close(): void {
		this.closed = true;
	}
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(result: TicketResult | (() => Promise<TicketResult>)) {
	const opened: FakeSocket[] = [];
	const getTicket = vi.fn(typeof result === "function" ? result : async () => result);
	const factory = ticketSocketFactory({
		url: "wss://jeffi.example/ws",
		getTicket,
		openSocket: (url, protocols) => {
			const s = new FakeSocket(url, protocols);
			opened.push(s);
			return s;
		},
	});
	return { factory, opened, getTicket };
}

describe("WebSocket ticket connect", () => {
	it("asks for a ticket, then opens /ws offering jeffi.v1 first and the ticket second, and forwards events", async () => {
		const { factory, opened, getTicket } = setup({ ok: true, ticket: "T".repeat(43) });
		const sock = factory();
		const events: string[] = [];
		sock.onopen = () => events.push("open");
		sock.onmessage = (ev) => events.push(`msg ${String(ev.data)}`);
		sock.onclose = (ev) => events.push(`close ${ev?.code}`);
		expect(() => sock.send("early")).toThrow();
		await flush();
		expect(getTicket).toHaveBeenCalledTimes(1);
		expect(opened).toHaveLength(1);
		expect(opened[0]!.url).toBe("wss://jeffi.example/ws");
		expect(opened[0]!.protocols).toEqual(["jeffi.v1", `jeffi.ticket.${"T".repeat(43)}`]);
		opened[0]!.onopen?.();
		opened[0]!.onmessage?.({ data: "x" });
		sock.send("hi");
		expect(opened[0]!.sent).toEqual(["hi"]);
		sock.close();
		expect(opened[0]!.closed).toBe(true);
		opened[0]!.onclose?.({ code: 1000 });
		expect(events).toEqual(["open", "msg x", "close 1000"]);
		expect(wsProtocols("abc")).toEqual(["jeffi.v1", "jeffi.ticket.abc"]);
	});

	it("a 401 from the ticket request is a CLOSE_UNAUTHORIZED close; other failures a retryable close; nothing opens", async () => {
		for (const [status, code] of [
			[401, CLOSE_UNAUTHORIZED],
			[429, 1006],
			[500, 1006],
			[0, 1006],
		] as const) {
			const { factory, opened } = setup({ ok: false, status });
			const sock = factory();
			const codes: (number | undefined)[] = [];
			sock.onclose = (ev) => codes.push(ev?.code);
			await flush();
			expect(codes, String(status)).toEqual([code]);
			expect(opened).toHaveLength(0);
		}
	});

	it("closed before the ticket arrives: no socket is ever opened", async () => {
		let release: (r: TicketResult) => void = () => undefined;
		const { factory, opened } = setup(() => new Promise<TicketResult>((r) => (release = r)));
		const sock = factory();
		sock.close();
		release({ ok: true, ticket: "T".repeat(43) });
		await flush();
		expect(opened).toHaveLength(0);
	});

	it("a fresh ticket per (re)connect, and the Client goes to login on a 401", async () => {
		let n = 0;
		const statuses: TicketResult[] = [{ ok: true, ticket: "a".repeat(43) }, { ok: false, status: 401 }];
		const { factory, opened, getTicket } = setup(async () => statuses[n++]!);
		const conns: { authRejected?: boolean; phase: string }[] = [];
		const client = new Client({ createSocket: factory, onFrame: () => undefined, onConn: (c) => conns.push(c), onOutbox: () => undefined, baseDelayMs: 1, maxDelayMs: 1, random: () => 0 });
		client.start();
		await flush();
		expect(opened).toHaveLength(1);
		opened[0]!.onclose?.({ code: 1006 });
		await new Promise((r) => setTimeout(r, 20));
		expect(getTicket).toHaveBeenCalledTimes(2);
		expect(conns.at(-1)).toMatchObject({ phase: "offline", authRejected: true });
		client.stop();
	});

	it("fetchWsTicket POSTs JSON same-origin and reads {ticket}", async () => {
		const calls: [string, RequestInit][] = [];
		const ok = await fetchWsTicket((async (url: string, init: RequestInit) => {
			calls.push([url, init]);
			return new Response(JSON.stringify({ ticket: "abc" }), { status: 200 });
		}) as unknown as typeof fetch);
		expect(ok).toEqual({ ok: true, ticket: "abc" });
		expect(calls[0]![0]).toBe("/api/auth/ws-ticket");
		expect(calls[0]![1]).toMatchObject({ method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" } });
		expect(await fetchWsTicket((async () => new Response("{}", { status: 401 })) as unknown as typeof fetch)).toEqual({ ok: false, status: 401 });
		expect(await fetchWsTicket((async () => Promise.reject(new Error("down"))) as unknown as typeof fetch)).toEqual({ ok: false, status: 0 });
	});

	it("openAuthenticatedWebSocket offers the ticket; without one it fails, or with cookieFallback opens on jeffi.v1 alone (never on a 401)", async () => {
		const open = (getTicket: () => Promise<TicketResult>, cookieFallback?: boolean) => {
			const seen: string[][] = [];
			const result = openAuthenticatedWebSocket("ws://x/ws", { getTicket, cookieFallback, openSocket: (_url, protocols) => (seen.push(protocols), protocols) });
			return { result, seen };
		};
		const good = open(async () => ({ ok: true, ticket: "T" }));
		expect(await good.result).toEqual({ ok: true, socket: ["jeffi.v1", "jeffi.ticket.T"] });
		const strict = open(async () => ({ ok: false, status: 500 }));
		expect(await strict.result).toEqual({ ok: false, status: 500 });
		expect(strict.seen).toEqual([]);
		const lenient = open(async () => ({ ok: false, status: 500 }), true);
		expect(await lenient.result).toEqual({ ok: true, socket: ["jeffi.v1"] });
		const signedOut = open(async () => ({ ok: false, status: 401 }), true);
		expect(await signedOut.result).toEqual({ ok: false, status: 401 });
		expect(signedOut.seen).toEqual([]);
		let gone = false;
		const cancelled = openAuthenticatedWebSocket("ws://x/ws", { getTicket: async () => ({ ok: true, ticket: "T" }), openSocket: () => (gone = true), cancelled: () => true });
		expect(await cancelled).toEqual({ ok: false, status: 0 });
		expect(gone).toBe(false);
	});
});
