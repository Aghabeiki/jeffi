/**
 * One-time WebSocket tickets: for proxies that open the upstream WebSocket themselves without the browser's cookie
 * (e.g. a preview gateway that only forwards the Origin and the subprotocols). The page asks for a ticket over HTTP
 * (`POST /api/auth/ws-ticket`, which needs the session cookie) and offers it as the subprotocol `jeffi.ticket.<ticket>`
 * next to the fixed `jeffi.v1`; the upgrade then authenticates as the ticket's session.
 *
 * A ticket is 32 random bytes (base64url), lives 30 s, works once, and only while its session lives. Only its sha256 is
 * kept, in memory (a restart drops outstanding tickets; the page simply asks again). Never log a ticket.
 */
import { createHash, randomBytes } from "node:crypto";
import { WS_TICKET_PREFIX } from "@jeffi/shared/protocol";

export const WS_TICKET_TTL_MS = 30_000;
/** Tickets one session may ask for per minute. */
const MAX_PER_MINUTE = 30;
/** Outstanding tickets at most (the oldest go first). */
const MAX_OUTSTANDING = 1000;
const TICKET = /^[A-Za-z0-9_-]{43}$/;

const hash = (ticket: string) => createHash("sha256").update(ticket).digest("hex");

export class WsTickets {
	readonly #tickets = new Map<string, { sessionHash: string; expiresAt: number }>();
	readonly #issued = new Map<string, number[]>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	/** A new ticket for this session; undefined when the session asked too often (rate limit). */
	issue(sessionHash: string): string | undefined {
		const now = this.#now();
		this.#prune(now);
		const recent = (this.#issued.get(sessionHash) ?? []).filter((t) => t > now - 60_000);
		if (recent.length >= MAX_PER_MINUTE) {
			this.#issued.set(sessionHash, recent);
			return undefined;
		}
		recent.push(now);
		this.#issued.set(sessionHash, recent);
		const ticket = randomBytes(32).toString("base64url");
		this.#tickets.set(hash(ticket), { sessionHash, expiresAt: now + WS_TICKET_TTL_MS });
		while (this.#tickets.size > MAX_OUTSTANDING) this.#tickets.delete(this.#tickets.keys().next().value!);
		return ticket;
	}

	/** The session hash of a valid ticket, which is used up by this call (valid or not); undefined when malformed, unknown, used or expired. */
	consume(ticket: string): string | undefined {
		if (!TICKET.test(ticket)) return undefined;
		const key = hash(ticket);
		const entry = this.#tickets.get(key);
		this.#tickets.delete(key);
		if (entry === undefined || entry.expiresAt <= this.#now()) return undefined;
		return entry.sessionHash;
	}

	/** Drop the tickets of sessions that ended (`alive` says which still live). */
	dropEnded(alive: (sessionHash: string) => boolean): void {
		for (const [key, entry] of this.#tickets) if (!alive(entry.sessionHash)) this.#tickets.delete(key);
		for (const sessionHash of this.#issued.keys()) if (!alive(sessionHash)) this.#issued.delete(sessionHash);
	}

	get size(): number {
		return this.#tickets.size;
	}

	#prune(now: number): void {
		for (const [key, entry] of this.#tickets) if (entry.expiresAt <= now) this.#tickets.delete(key);
		for (const [sessionHash, list] of this.#issued) if (list.every((t) => t <= now - 60_000)) this.#issued.delete(sessionHash);
	}
}

/**
 * The ticket offered in a `Sec-WebSocket-Protocol` header: undefined when none is offered, "" when the header offers
 * a malformed or more than one ticket (refused like a bad one).
 */
export function offeredTicket(header: string | string[] | undefined): string | undefined {
	const value = Array.isArray(header) ? header.join(",") : header;
	if (typeof value !== "string") return undefined;
	const tickets = value
		.split(",")
		.map((p) => p.trim())
		.filter((p) => p.startsWith(WS_TICKET_PREFIX))
		.map((p) => p.slice(WS_TICKET_PREFIX.length));
	if (tickets.length === 0) return undefined;
	return tickets.length === 1 && TICKET.test(tickets[0]!) ? tickets[0]! : "";
}
