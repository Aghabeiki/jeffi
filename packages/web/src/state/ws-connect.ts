/**
 * Open /ws with a one-time ticket (packages/server/src/auth/ws-tickets.ts). Some proxies (a preview gateway, a tunnel)
 * re-open the WebSocket upstream without the browser's cookie but forward the subprotocols, so before each (re)connect
 * the page asks for a ticket over HTTP (where the cookie does travel) and offers it as `jeffi.ticket.<ticket>` after the
 * fixed `jeffi.v1`; a proxy that echoes the first offered subprotocol echoes the harmless one. The cookie still goes
 * along where it can.
 *
 * SocketFactory is synchronous, so the factory returns a stand-in that fetches the ticket, then opens the real socket
 * and forwards its events. A 401 from the ticket request is reported as a CLOSE_UNAUTHORIZED close (the app then asks
 * whether the sign-in is really gone).
 */
import { CLOSE_UNAUTHORIZED, WS_PROTOCOL, WS_TICKET_PREFIX } from "@jeffi/shared/protocol";
import type { SocketFactory, SocketLike } from "./client.ts";
import { appPath } from "../lib/base-url.ts";

/** Synthetic close code for a ticket request that failed for another reason: the client retries with backoff. */
export const CLOSE_TICKET_FAILED = 1006;

export type TicketResult = { ok: true; ticket: string } | { ok: false; status: number };

export async function fetchWsTicket(fetchImpl: typeof fetch = fetch): Promise<TicketResult> {
	try {
		const res = await fetchImpl(appPath("/api/auth/ws-ticket"), {
			method: "POST",
			credentials: "same-origin",
			cache: "no-store",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
		if (!res.ok) return { ok: false, status: res.status };
		const data = (await res.json()) as { ticket?: unknown };
		return typeof data.ticket === "string" && data.ticket !== "" ? { ok: true, ticket: data.ticket } : { ok: false, status: 0 };
	} catch {
		return { ok: false, status: 0 };
	}
}

/** The subprotocols to offer: the fixed one first, then the ticket. */
export function wsProtocols(ticket: string): string[] {
	return [WS_PROTOCOL, `${WS_TICKET_PREFIX}${ticket}`];
}

export type OpenedSocket<S> = { ok: true; socket: S } | { ok: false; status: number };

export interface AuthenticatedSocketOptions<S> {
	/** Open without a ticket (cookie only) when the ticket request fails for any reason but a 401. */
	cookieFallback?: boolean;
	getTicket?: () => Promise<TicketResult>;
	openSocket?: (url: string, protocols: string[]) => S;
	/** Checked once the ticket is back: true opens nothing (the caller went away meanwhile). */
	cancelled?: () => boolean;
}

/**
 * The one way the page opens an authenticated socket: ask for a ticket, then open `url` offering it. A failed ticket
 * request is `{ ok: false, status }` (401: signed out); `openSocket` throwing rejects.
 */
export async function openAuthenticatedWebSocket<S = WebSocket>(url: string, options: AuthenticatedSocketOptions<S> = {}): Promise<OpenedSocket<S>> {
	const ticket = await (options.getTicket ?? (() => fetchWsTicket()))();
	if (options.cancelled?.() === true) return { ok: false, status: 0 };
	if (!ticket.ok && !(options.cookieFallback === true && ticket.status !== 401)) return { ok: false, status: ticket.status };
	const openSocket = options.openSocket ?? ((u, protocols) => new WebSocket(u, protocols) as unknown as S);
	return { ok: true, socket: openSocket(url, ticket.ok ? wsProtocols(ticket.ticket) : [WS_PROTOCOL]) };
}

export interface TicketSocketOptions {
	/** The /ws URL (`ws(s)://host/ws`). */
	url: string;
	getTicket?: () => Promise<TicketResult>;
	openSocket?: (url: string, protocols: string[]) => SocketLike;
}

/** A SocketFactory whose sockets fetch a fresh ticket first. */
export function ticketSocketFactory(options: TicketSocketOptions): SocketFactory {
	const getTicket = options.getTicket ?? (() => fetchWsTicket());
	const openSocket = options.openSocket ?? ((url, protocols) => new WebSocket(url, protocols) as unknown as SocketLike);
	return () => new TicketSocket(options.url, getTicket, openSocket);
}

class TicketSocket implements SocketLike {
	onopen: (() => void) | null = null;
	onclose: ((ev?: { code?: number; reason?: string }) => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((ev: { data: unknown }) => void) | null = null;
	#inner: SocketLike | null = null;
	#closed = false;

	constructor(url: string, getTicket: () => Promise<TicketResult>, openSocket: (url: string, protocols: string[]) => SocketLike) {
		openAuthenticatedWebSocket(url, { getTicket, openSocket, cancelled: () => this.#closed }).then(
			(result) => this.#opened(result),
			() => this.#failed({ code: CLOSE_TICKET_FAILED, reason: "could not open" }),
		);
	}

	#failed(ev: { code: number; reason: string }): void {
		if (this.#closed) return;
		this.#closed = true;
		this.onclose?.(ev);
	}

	#opened(result: OpenedSocket<SocketLike>): void {
		if (this.#closed) return;
		if (!result.ok) return this.#failed(result.status === 401 ? { code: CLOSE_UNAUTHORIZED, reason: "not logged in" } : { code: CLOSE_TICKET_FAILED, reason: "ticket request failed" });
		const inner = result.socket;
		this.#inner = inner;
		inner.onopen = () => this.onopen?.();
		inner.onmessage = (ev) => this.onmessage?.(ev);
		inner.onerror = () => this.onerror?.();
		inner.onclose = (ev) => {
			this.#closed = true;
			this.onclose?.(ev);
		};
	}

	send(data: string): void {
		if (this.#inner === null) throw new Error("not open");
		this.#inner.send(data);
	}

	close(): void {
		if (this.#inner !== null) {
			this.#inner.close();
			return;
		}
		// Closed before the ticket came: never open a socket, and say so like a socket would.
		if (this.#closed) return;
		this.#closed = true;
		queueMicrotask(() => this.onclose?.({ code: 1000, reason: "closed" }));
	}
}
