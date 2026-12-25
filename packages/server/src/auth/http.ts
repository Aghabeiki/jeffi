/**
 * Login over HTTP: the session cookie, the Origin check, and the `/api/auth/*` endpoints the web UI uses.
 *
 *   GET  /api/auth/state          {needsSetup, haAuthAvailable, ingress, user?: ActorView, sessions?}  (renews the cookie of a live session)
 *   GET  /api/auth/ha/start       sign in through Home Assistant (IndieAuth + PKCE, ./ha-oauth.ts); `?link=1` links the admin's own account
 *   GET  /api/auth/ha/callback    where Home Assistant sends the browser back
 *   POST /api/auth/setup          {username, password}  → creates the first admin (only while there is none, and never
 *                                 when Home Assistant sign-in or the add-on is there: 403); no session: the UI shows the
 *                                 login screen next, so the new password is typed once more
 *   POST /api/auth/login          {username, password}
 *   POST /api/auth/logout         ends this session
 *   POST /api/auth/logout-others  ends every other session of this person (needs a session)
 *   POST /api/auth/password       {current, password}; ends this person's other sessions (needs a session; an admin without a local
 *                                 password, e.g. created through Home Assistant, sets one without `current`)
 *   POST /api/auth/origins        {origins, revision?}: the addresses Jeffi accepts logins from (admin only)
 *   POST /api/auth/ws-ticket      → {ticket}: a one-time, 30 s WebSocket ticket for this session (needs a session;
 *                                 for proxies that open the WebSocket without the cookie, see ./ws-tickets.ts)
 *
 * CSRF: the cookie is `SameSite=Strict`, every POST must be `Content-Type: application/json` (an HTML form cannot send
 * that cross-site without a CORS preflight, which the server never answers), and a POST whose `Origin` is not the server's own
 * is refused. The WebSocket upgrade requires an Origin equal to the server's own (src/api/server.ts).
 *
 * https: a request is https when its socket is TLS, or when `X-Forwarded-Proto: https` comes from a reverse proxy on a
 * loopback or private address (127.0.0.0/8, ::1, 10/8, 172.16/12, 192.168/16, fc00::/7). The proxy must pass the Host
 * header through unchanged. Then the cookie gets `Secure` and the own origin is `https://<host>`.
 *
 * The Home Assistant Ingress listener (./ingress.ts) answers `state` and `ws-ticket` from the identity headers of the
 * Supervisor and never reads or sets a cookie; every other route here is refused on it.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { isTrustedProxy, normalizeAddress } from "./trust.ts";
import { ACCESS_SECTION, type OriginPolicy, parseOrigins } from "./origins.ts";
import { SettingsConflict, SettingsError } from "../store/settings.ts";

export { isTrustedProxy, normalizeAddress };
import { PASSWORD_MAX } from "./password.ts";
import { type Actor, AuthError, type AuthStore, hashSessionId, type Session, SESSION_TTL_MS } from "./store.ts";
import { WsTickets } from "./ws-tickets.ts";
import { reportProblem } from "../diagnostics/problem.ts";

export const SESSION_COOKIE = "jeffi_session";
const MAX_BODY = 8 * 1024;
/** Failed logins (and wrong current passwords) allowed per client address per window. */
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60_000;

export function requestIsHttps(req: IncomingMessage): boolean {
	if ((req.socket as { encrypted?: boolean }).encrypted === true) return true;
	const forwarded = req.headers["x-forwarded-proto"];
	const proto = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim().toLowerCase();
	return proto === "https" && isTrustedProxy(req.socket.remoteAddress);
}

/** A `Host`-style value (`name`, `name:port`, `[::1]:7420`) without anything that could smuggle a path or userinfo. */
function cleanHost(value: unknown): string | undefined {
	const first = (Array.isArray(value) ? value[0] : value);
	if (typeof first !== "string") return undefined;
	const host = first.split(",")[0]!.trim();
	return host === "" || host.length > 255 || /[\s/\\@?#]/.test(host) ? undefined : host;
}

/**
 * Jeffi's own origin as this request reached it, e.g. `http://127.0.0.1:7420`; undefined without a Host header. From a
 * trusted proxy address, `X-Forwarded-Host` (and `X-Forwarded-Proto`) replace Host.
 */
export function ownOrigin(req: IncomingMessage): string | undefined {
	const trusted = isTrustedProxy(req.socket.remoteAddress);
	const host = (trusted ? cleanHost(req.headers["x-forwarded-host"]) : undefined) ?? cleanHost(req.headers.host);
	if (host === undefined) return undefined;
	try {
		return new URL(`${requestIsHttps(req) ? "https" : "http"}://${host}`).origin;
	} catch {
		return undefined;
	}
}

/**
 * True when `origin` is the very address the browser typed (the `Host` it sent, not an `X-Forwarded-Host` override) and
 * that is loopback or a trusted-proxy address: the one case where an origin needs no entry in the allowed list.
 */
export function isDirectLocalOrigin(req: IncomingMessage, origin: string): boolean {
	let direct: string | undefined;
	try {
		direct = typeof req.headers.host === "string" ? new URL(`http://${req.headers.host}`).host : undefined;
	} catch {
		direct = undefined;
	}
	const url = new URL(origin);
	const host = url.hostname.replace(/^\[|\]$/g, "");
	return url.host === direct && (host === "localhost" || (isIP(host) !== 0 && isTrustedProxy(host)));
}

function normalizedOrigin(value: unknown): string | undefined {
	if (typeof value !== "string" || value === "" || value === "null") return undefined;
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
	} catch {
		return undefined;
	}
}

/** The page's origin the browser reports: `Origin`, else the `Referer`'s (same-origin GETs carry no Origin). */
function browserOrigin(req: IncomingMessage): string | undefined {
	return normalizedOrigin(req.headers.origin) ?? normalizedOrigin(req.headers.referer);
}

/**
 * The request's Origin equals Jeffi's own, or is one the owner listed (`policy`). `allowMissing`: a request without
 * Origin (not from a browser) passes. A refused origin is logged once.
 */
export function originAllowed(req: IncomingMessage, allowMissing: boolean, policy?: OriginPolicy): boolean {
	const origin = req.headers.origin;
	if (origin === undefined || origin === "") return allowMissing;
	const given = normalizedOrigin(origin);
	const own = ownOrigin(req);
	if (given !== undefined && (given === own || policy?.allowed(given) === true)) return true;
	if (given !== undefined && own !== undefined && isTrustedProxy(req.socket.remoteAddress) && given === own.replace(/^http:/, "https:")) return true;
	if (policy !== undefined && policy.firstRefusal(given ?? String(origin).slice(0, 100))) {
		reportProblem("warn", "origin_refused", {}, `[auth] refused origin ${String(given ?? origin).slice(0, 100).replace(/[^\x21-\x7e]/g, "?")} (Jeffi sees itself as ${own ?? "unknown"}). If this is your own address, add it in Settings \u2192 Account \u2192 Addresses or JEFFI_ORIGINS.`);
	}
	return false;
}

/** The session cookie gets `Secure` when the request is https, or the browser's page is an allowed https address. */
export function requestIsSecure(req: IncomingMessage, policy?: OriginPolicy): boolean {
	if (requestIsHttps(req)) return true;
	if (policy === undefined) return false;
	const page = browserOrigin(req);
	return page !== undefined && page.startsWith("https:") && (policy.allowed(page) || page === ownOrigin(req));
}

export function readCookie(req: IncomingMessage, name: string): string | undefined {
	const header = req.headers.cookie;
	if (typeof header !== "string") return undefined;
	for (const part of header.split(";")) {
		const eq = part.indexOf("=");
		if (eq === -1) continue;
		if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
	}
	return undefined;
}

export function sessionCookie(value: string, secure: boolean, maxAgeS = Math.floor(SESSION_TTL_MS / 1000)): string {
	return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;
}

export function clearedCookie(secure: boolean): string {
	return sessionCookie("", secure, 0);
}

/** Failed attempts per client address; a success does not reset another address's count. */
export class LoginLimiter {
	readonly #failures = new Map<string, number[]>();
	readonly #now: () => number;
	constructor(now: () => number = Date.now) {
		this.#now = now;
	}
	#recent(key: string): number[] {
		const cutoff = this.#now() - FAILURE_WINDOW_MS;
		const list = (this.#failures.get(key) ?? []).filter((t) => t > cutoff);
		if (list.length === 0) this.#failures.delete(key);
		else this.#failures.set(key, list);
		return list;
	}
	/** Seconds to wait, or 0 when an attempt is allowed now. */
	retryAfter(key: string): number {
		const list = this.#recent(key);
		if (list.length < MAX_FAILURES) return 0;
		return Math.max(1, Math.ceil((list[0]! + FAILURE_WINDOW_MS - this.#now()) / 1000));
	}
	fail(key: string): void {
		this.#failures.set(key, [...this.#recent(key), this.#now()]);
		if (this.#failures.size > 10_000) this.#failures.delete(this.#failures.keys().next().value!);
	}
	succeed(key: string): void {
		this.#failures.delete(key);
	}
}

class HttpError extends Error {
	readonly status: number;
	readonly retryAfter: number | undefined;
	constructor(status: number, message: string, retryAfter?: number) {
		super(message);
		this.status = status;
		this.retryAfter = retryAfter;
	}
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
	const type = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
	if (type !== "application/json") throw new HttpError(415, "send JSON (Content-Type: application/json)");
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY) throw new HttpError(413, "request too large");
		chunks.push(chunk as Buffer);
	}
	try {
		const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
		if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
		return value as Record<string, unknown>;
	} catch {
		throw new HttpError(400, "the body must be a JSON object");
	}
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}): void {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
	res.end(JSON.stringify(body));
}

export interface AuthHttpOptions {
	/** Called after sessions ended (logout, password change, sign out others): close their sockets. */
	onSessionsEnded?: () => void;
	/** Extra origins the owner opens Jeffi from (Settings → Account, JEFFI_ORIGINS). */
	origins?: OriginPolicy;
	/** One audit line for a change of the address list (never a secret). */
	audit?: (note: string) => void;
	/** Home Assistant can verify a person (src/auth/ha-oauth.ts): the login screen offers it, and setup is not forced. */
	haAuthAvailable?: () => boolean;
	/** Where `SUPERVISOR_TOKEN` is read (default: the process environment): inside the add-on Home Assistant owns sign-in. */
	env?: NodeJS.ProcessEnv;
}

export class AuthHttp {
	readonly store: AuthStore;
	readonly limiter: LoginLimiter;
	readonly tickets: WsTickets;
	readonly #options: AuthHttpOptions;

	constructor(store: AuthStore, options: AuthHttpOptions = {}, limiter: LoginLimiter = new LoginLimiter(), tickets: WsTickets = new WsTickets()) {
		this.store = store;
		this.#options = options;
		this.limiter = limiter;
		this.tickets = tickets;
	}

	/** After sessions ended: forget their tickets, then tell the server (close their sockets). */
	#sessionsEnded(): void {
		this.tickets.dropEnded((hash) => this.store.sessionByHash(hash) !== undefined);
		this.#options.onSessionsEnded?.();
	}

	/**
	 * The live session a WebSocket ticket was issued for; the ticket is used up. Undefined when the ticket is malformed,
	 * unknown, used, expired, or its session ended.
	 */
	ticketSession(ticket: string): Session | undefined {
		const sessionHash = this.tickets.consume(ticket);
		return sessionHash === undefined ? undefined : this.store.sessionByHash(sessionHash);
	}

	/** The live session and person of a request (cookie), the expiry pushed forward. */
	authenticate(req: IncomingMessage): { session: Session; actor: Actor } | undefined {
		return this.store.authenticate(readCookie(req, SESSION_COOKIE));
	}

	/** Handle `/api/auth/*`; false for any other path. */
	async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
		if (!pathname.startsWith("/api/auth/")) return false;
		try {
			await this.#route(req, res, pathname.slice("/api/auth/".length));
		} catch (error) {
			if (error instanceof HttpError) send(res, error.status, { error: error.message }, error.retryAfter === undefined ? {} : { "Retry-After": String(error.retryAfter) });
			else if (error instanceof AuthError) send(res, 400, { error: error.message });
			else throw error;
		}
		return true;
	}

	/**
	 * Whether the first admin must come from Home Assistant: no active admin yet and Home Assistant sign-in (or the add-on)
	 * is there. The UI's `needsSetup` and `POST setup` both read this, so a client on the published port cannot claim the
	 * empty admin seat before the first Home Assistant admin opens the panel.
	 */
	#haBootstrapOnly(): boolean {
		const env = this.#options.env ?? process.env;
		return !this.store.hasAdmin() && ((this.#options.haAuthAvailable?.() ?? false) || (env.SUPERVISOR_TOKEN?.trim() ?? "") !== "");
	}

	#originsView(req: IncomingMessage): Record<string, unknown> {
		const policy = this.#options.origins;
		const settings = policy?.store;
		return { origins: policy?.saved ?? [], env: policy?.env ?? [], revision: settings === undefined ? 0 : settings.get(ACCESS_SECTION).revision, own: ownOrigin(req) ?? null };
	}

	async #route(req: IncomingMessage, res: ServerResponse, route: string): Promise<void> {
		const policy = this.#options.origins;
		const secure = requestIsSecure(req, policy);
		if (route === "origins" && req.method === "GET") {
			const auth = this.authenticate(req);
			if (auth === undefined) throw new HttpError(401, "not logged in");
			if (auth.actor.role !== "admin") throw new HttpError(403, "only an admin can see the addresses");
			send(res, 200, this.#originsView(req));
			return;
		}
		if (route === "state") {
			if (req.method !== "GET") throw new HttpError(405, "method not allowed");
			const haAuthAvailable = this.#options.haAuthAvailable?.() ?? false;
			const cookie = readCookie(req, SESSION_COOKIE);
			const auth = this.store.authenticate(cookie);
			if (auth === undefined) {
				send(res, 200, { needsSetup: !this.store.hasAdmin() && !this.#haBootstrapOnly(), haAuthAvailable, ingress: false }, cookie ? { "Set-Cookie": clearedCookie(secure) } : {});
				return;
			}
			// Sliding: the cookie lives 30 days from now, like the session.
			send(res, 200, { needsSetup: false, haAuthAvailable, ingress: false, user: auth.actor, sessions: this.store.sessions(auth.actor.userId).length }, { "Set-Cookie": sessionCookie(cookie!, secure) });
			return;
		}
		if (req.method !== "POST") throw new HttpError(405, "method not allowed");
		if (!originAllowed(req, true, policy)) throw new HttpError(403, "cross-origin request refused");
		const body = await readJson(req);
		const client = normalizeAddress(req.socket.remoteAddress);
		const userAgent = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined;
		switch (route) {
			case "setup": {
				if (this.store.hasAdmin()) throw new HttpError(409, "the admin account already exists; log in");
				if (this.#haBootstrapOnly()) throw new HttpError(403, "Sign in through Home Assistant to bootstrap the first admin account");
				if (typeof body.password === "string" && body.password.length > PASSWORD_MAX) throw new HttpError(400, `the password must be at most ${PASSWORD_MAX} characters`);
				let admin;
				try {
					admin = await this.store.setup(String(body.username ?? ""), typeof body.password === "string" ? body.password : "");
				} catch (error) {
					if (error instanceof AuthError && error.message.includes("already exists")) throw new HttpError(409, "the admin account already exists; log in");
					throw error;
				}
				send(res, 201, { user: { username: admin.username } });
				return;
			}
			case "login": {
				const wait = this.limiter.retryAfter(client);
				if (wait > 0) throw new HttpError(429, `too many failed attempts; try again in ${Math.ceil(wait / 60)} min`, wait);
				if (!this.store.hasAdmin()) throw new HttpError(409, "there is no admin account yet; create it first");
				const password = typeof body.password === "string" && body.password.length <= PASSWORD_MAX ? body.password : "";
				const login = await this.store.login(body.username, password, userAgent);
				if (login === undefined) {
					this.limiter.fail(client);
					throw new HttpError(401, "wrong username or password");
				}
				this.limiter.succeed(client);
				send(res, 200, { user: { username: login.actor.username } }, { "Set-Cookie": sessionCookie(login.id, secure) });
				return;
			}
			case "origins": {
				const auth = this.authenticate(req);
				if (auth === undefined) throw new HttpError(401, "not logged in");
				if (auth.actor.role !== "admin") throw new HttpError(403, "only an admin can change the addresses");
				const settings = policy?.store;
				if (settings === undefined) throw new HttpError(404, "not found");
				let origins: string[];
				try {
					origins = parseOrigins(body.origins);
					const revision = typeof body.revision === "number" ? body.revision : undefined;
					const before = settings.value(ACCESS_SECTION).origins;
					settings.save(ACCESS_SECTION, { origins }, revision === undefined ? {} : { expectRevision: revision });
					this.#options.audit?.(`owner changed the addresses Jeffi accepts logins from (${before.length} -> ${origins.length})`);
				} catch (error) {
					if (error instanceof SettingsConflict) throw new HttpError(409, error.message);
					if (error instanceof SettingsError) throw new HttpError(400, error.message);
					throw error;
				}
				send(res, 200, this.#originsView(req));
				return;
			}
			case "logout": {
				const cookie = readCookie(req, SESSION_COOKIE);
				if (cookie) this.store.revoke(hashSessionId(cookie));
				send(res, 200, { ok: true }, { "Set-Cookie": clearedCookie(secure) });
				this.#sessionsEnded();
				return;
			}
			case "ws-ticket": {
				const cookie = readCookie(req, SESSION_COOKIE);
				const session = this.store.authenticate(cookie)?.session;
				if (session === undefined) throw new HttpError(401, "not logged in");
				const ticket = this.tickets.issue(session.idHash);
				if (ticket === undefined) throw new HttpError(429, "too many WebSocket tickets; try again in a minute", 60);
				// Sliding, like GET /state: a socket opened with the ticket cannot renew the cookie in its 101 response.
				send(res, 200, { ticket }, { "Set-Cookie": sessionCookie(cookie!, secure) });
				return;
			}
			case "logout-others": {
				const session = this.authenticate(req)?.session;
				if (session === undefined) throw new HttpError(401, "not logged in");
				const ended = this.store.revokeOthers(session.idHash);
				send(res, 200, { ended });
				this.#sessionsEnded();
				return;
			}
			case "password": {
				const auth = this.authenticate(req);
				if (auth === undefined) throw new HttpError(401, "not logged in");
				const { actor, session } = auth;
				const wait = this.limiter.retryAfter(client);
				if (wait > 0) throw new HttpError(429, `too many failed attempts; try again in ${Math.ceil(wait / 60)} min`, wait);
				if (actor.hasPassword) {
					const current = typeof body.current === "string" && body.current.length <= PASSWORD_MAX ? body.current : "";
					if (!(await this.store.verifyPassword(actor.userId, current))) {
						this.limiter.fail(client);
						throw new HttpError(400, "the current password is wrong");
					}
				} else if (actor.role !== "admin") throw new HttpError(403, "only an admin can set a local password");
				await this.store.setPassword(actor.userId, typeof body.password === "string" ? body.password : "", session.idHash);
				send(res, 200, { ok: true });
				this.#sessionsEnded();
				return;
			}
			default:
				throw new HttpError(404, "not found");
		}
	}
}
