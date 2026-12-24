/** Who a WebSocket upgrade is from: on :7420 the session cookie or a one-time ticket, on the Ingress listener the Supervisor's headers or an Ingress ticket. */
import type { IncomingMessage } from "node:http";
import { readCookie, SESSION_COOKIE, type AuthHttp } from "../auth/http.ts";
import { ingressHash, type IngressAuth } from "../auth/ingress.ts";
import type { Actor } from "../auth/store.ts";

export interface UpgradeIdentity {
	sessionHash: string;
	actor: Actor;
	/** The session cookie to renew in the 101 response (:7420 only). */
	cookie?: string;
}

/** "refused": a foreign peer or a disabled person; undefined: nobody identified. */
export async function ingressIdentity(ingress: IngressAuth, req: IncomingMessage, ticket: string | undefined): Promise<UpgradeIdentity | "refused" | undefined> {
	const identity = req.headers["x-remote-user-id"] === undefined && ticket !== undefined ? undefined : await ingress.resolve(req).catch(() => undefined);
	if (identity !== undefined && "status" in identity && identity.status === 403) return "refused";
	const actor = identity !== undefined && "actor" in identity ? identity.actor : ticket === undefined ? undefined : ingress.ticketActor(ticket);
	return actor === undefined ? undefined : { sessionHash: ingressHash(actor.userId), actor };
}

export function cookieIdentity(auth: AuthHttp, req: IncomingMessage, ticket: string | undefined): UpgradeIdentity | undefined {
	const ticketSession = ticket === undefined ? undefined : auth.ticketSession(ticket);
	const cookie = readCookie(req, SESSION_COOKIE);
	const cookieAuth = auth.store.authenticate(cookie);
	const session = cookieAuth?.session ?? ticketSession;
	const actor = cookieAuth?.actor ?? (ticketSession === undefined ? undefined : auth.store.actor(ticketSession.userId));
	if (session === undefined || actor === undefined) return undefined;
	return { sessionHash: session.idHash, actor, ...(cookieAuth !== undefined && cookie !== undefined ? { cookie } : {}) };
}
