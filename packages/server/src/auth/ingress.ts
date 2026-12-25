/**
 * Door 1: Home Assistant Supervisor Ingress, on its own listener (`ingress_port`, default 7422, not published). Home
 * Assistant has already signed the person in; the Supervisor adds `X-Remote-User-Id` / `-Name` / `-Display-Name` to each
 * request and WebSocket upgrade. Here the identity is read per request and per socket, from nothing else:
 *
 *   - only the Supervisor's address (`ingressPeer`, 172.30.32.2) is believed; any other peer gets 403;
 *   - no cookie is ever read or set (HA serves every add-on from one origin, a cookie would leak across them);
 *   - the person's account is made on first sight (`upsertHaUser`); the very first one becomes the admin;
 *   - a WebSocket proxy that drops headers uses `POST /api/auth/ws-ticket`: a one-time ticket bound to the person that
 *     only this listener accepts (its own `WsTickets`, never the one of :7420).
 *
 * The main listener (:7420) never looks at `X-Remote-User-*` or `X-Ingress-Path`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { ACCOUNT_DISABLED } from "@jeffi/shared/protocol";
import type { HaUserRecord } from "../ha/types.ts";
import { type Actor, AuthDisabledError, type AuthStore } from "./store.ts";
import { normalizeAddress } from "./trust.ts";
import { WsTickets } from "./ws-tickets.ts";

export const INGRESS_PEER = "172.30.32.2";
const REMOTE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The `sessionHash` of an Ingress socket: `ingress:<userId>` (a real session hash is hex, so they never collide). */
const INGRESS_HASH = /^ingress:(\d+)$/;

export const ingressHash = (userId: number): string => `ingress:${userId}`;

/** The person of an Ingress socket's `sessionHash`; undefined for a session cookie's hash. */
export function ingressUserId(sessionHash: string): number | undefined {
	const match = INGRESS_HASH.exec(sessionHash);
	return match === null ? undefined : Number(match[1]);
}

export interface IngressOptions {
	store: AuthStore;
	/** Home Assistant users, to tell whether the first person is an HA admin (config/auth/list). */
	listHaUsers: () => Promise<HaUserRecord[]>;
	/** Where the Supervisor connects from (default `INGRESS_PEER`; tests use 127.0.0.1). */
	peer?: string;
	defaultMemberAreas: () => string[];
	haAuthAvailable: () => boolean;
}

export type IngressIdentity = { actor: Actor } | { status: 401 | 403; error: string };

function header(req: IncomingMessage, name: string): string | undefined {
	const value = req.headers[name];
	const first = Array.isArray(value) ? value[0] : value;
	return typeof first === "string" && first.trim() !== "" ? first.trim() : undefined;
}

function send(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	res.end(JSON.stringify(body));
}

export class IngressAuth {
	readonly #options: IngressOptions;
	readonly #peer: string;
	readonly #tickets = new WsTickets();

	constructor(options: IngressOptions) {
		this.#options = options;
		this.#peer = options.peer ?? INGRESS_PEER;
	}

	peerAllowed(req: IncomingMessage): boolean {
		return normalizeAddress(req.socket.remoteAddress) === this.#peer;
	}

	/**
	 * The page's Origin is the host this request was addressed to (the Supervisor passes the browser's host as
	 * `X-Forwarded-Host`; its peer address is already checked). `allowMissing`: no Origin passes (not a browser).
	 */
	originAllowed(req: IncomingMessage, allowMissing: boolean): boolean {
		const origin = header(req, "origin");
		if (origin === undefined) return allowMissing;
		const host = (header(req, "x-forwarded-host") ?? header(req, "host"))?.split(",")[0]?.trim();
		try {
			return host !== undefined && new URL(origin).host === host;
		} catch {
			return false;
		}
	}

	/** The person this request is from, made on first sight. */
	async resolve(req: IncomingMessage): Promise<IngressIdentity> {
		if (!this.peerAllowed(req)) return { status: 403, error: "this port only serves Home Assistant Ingress" };
		const haUserId = header(req, "x-remote-user-id");
		if (haUserId === undefined || !REMOTE_ID.test(haUserId)) return { status: 401, error: "no Home Assistant user" };
		const { store } = this.#options;
		const name = header(req, "x-remote-user-name")?.slice(0, 100) ?? "";
		const displayName = header(req, "x-remote-user-display-name")?.slice(0, 100) ?? name;
		let isHaAdmin = false;
		let haUnreachable = false;
		// Only the very first person decides who becomes admin. While Home Assistant cannot say, they are a member whose role
		// stays unlocked: the next request after it answers makes the verified owner the admin (fail closed, then self-heal).
		if (!store.hasAdmin()) {
			try {
				const found = (await this.#options.listHaUsers()).find((u) => u.id === haUserId);
				isHaAdmin = found !== undefined && (found.is_owner || found.group_ids.includes("system-admin"));
			} catch {
				haUnreachable = true;
			}
		}
		try {
			return { actor: store.upsertHaUser({ haUserId, username: name, displayName, isHaAdmin, haUnreachable, defaultMemberAreas: this.#options.defaultMemberAreas() }) };
		} catch (error) {
			if (error instanceof AuthDisabledError) return { status: 403, error: ACCOUNT_DISABLED };
			throw error;
		}
	}

	/** The live person a one-time ticket was issued for (the ticket is used up). */
	ticketActor(ticket: string): Actor | undefined {
		const hash = this.#tickets.consume(ticket);
		const userId = hash === undefined ? undefined : ingressUserId(hash);
		return userId === undefined ? undefined : this.#options.store.actor(userId);
	}

	/** `GET /api/auth/state` and `POST /api/auth/ws-ticket` for an identified person; no cookie is touched. */
	handleAuth(req: IncomingMessage, res: ServerResponse, pathname: string, actor: Actor): void {
		const route = pathname.slice("/api/auth/".length);
		if (route === "state" && req.method === "GET") {
			send(res, 200, { needsSetup: false, haAuthAvailable: this.#options.haAuthAvailable(), ingress: true, user: actor, sessions: 1 });
		} else if (route === "ws-ticket" && req.method === "POST") {
			if (!this.originAllowed(req, true)) return send(res, 403, { error: "cross-origin request refused" });
			const ticket = this.#tickets.issue(ingressHash(actor.userId));
			if (ticket === undefined) return send(res, 429, { error: "too many WebSocket tickets; try again in a minute" });
			send(res, 200, { ticket });
		} else send(res, 404, { error: "not found" });
	}
}
