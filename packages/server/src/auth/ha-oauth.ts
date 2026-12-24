/**
 * Door 2: sign in through Home Assistant on the direct port (:7420), as a hardened IndieAuth + PKCE (S256) client.
 *
 *   GET /api/auth/ha/start[?link=1]   remembers `{verifier, clientId, redirectUri, token/ws endpoints}` under a random
 *                                     `state` (10 min, at most 64), sets the `jeffi_oauth=<state>` cookie (HttpOnly,
 *                                     SameSite=Lax: the browser comes back from another site) and redirects to
 *                                     `<HA>/auth/authorize`. `link=1` (an admin's session) links that admin's own
 *                                     account to the Home Assistant person instead of creating one.
 *   GET /api/auth/ha/callback         checks cookie == state, uses the entry once, trades the code for a token at HA, asks
 *                                     HA who it is (`auth/current_user` on a throwaway WebSocket), drops the token, and
 *                                     starts a `jeffi_session` (SameSite=Strict). The answer is a 200 page that
 *                                     navigates to `/`, not a 302: a Strict cookie set on a cross-site redirect chain is
 *                                     not sent with the first request of that chain.
 *
 * The app's own origin (`client_id` = `<origin>/`, byte for byte at the token request) must be one the owner allows or a
 * loopback/private address: an attacker-chosen `Host` or `X-Forwarded-Host` never becomes the `client_id`.
 */
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import WebSocket from "ws";
import type { HaClient } from "../ha/client.ts";
import { HA_SECTION, normalizeHaUrl } from "../ha/settings.ts";
import type { SettingsStore } from "../store/settings.ts";
import { isDirectLocalOrigin, LoginLimiter, ownOrigin, readCookie, sessionCookie } from "./http.ts";
import type { OriginPolicy } from "./origins.ts";
import { type Actor, AuthDisabledError, AuthError, type AuthStore } from "./store.ts";

export const OAUTH_COOKIE = "jeffi_oauth";
const OAUTH_TTL_MS = 600_000;
const MAX_PENDING = 64;
/** One address's own unfinished sign-ins: the oldest of its own goes first, never another address's. */
const MAX_PENDING_PER_CALLER = 8;
const HA_TIMEOUT_MS = 10_000;
/** Core as add-ons reach it for the OAuth token request when no URL is configured (the Supervisor's `/core` proxy only carries /api and /websocket). */
const SUPERVISOR_TOKEN_URL = "http://homeassistant:8123/auth/token";
/** The Supervisor's `/core/websocket` proxy only accepts the Supervisor token, so a user's OAuth token is checked on Core itself. */
const SUPERVISOR_USER_WS_URL = "ws://homeassistant:8123/api/websocket";

interface Pending {
	verifier: string;
	clientId: string;
	tokenUrl: string;
	wsUrl: string;
	linkAdminUserId: number | undefined;
	caller: string;
	expiresAt: number;
}

export interface HaOAuthOptions {
	store: AuthStore;
	ha: HaClient;
	settings: SettingsStore;
	origins: OriginPolicy;
	/** The Supervisor token is set: `auto` mode reaches Core through it. */
	supervisorToken: string | undefined;
	defaultMemberAreas: () => string[];
	/** Replaces where the token and WebSocket requests go (tests). */
	endpoints?: { tokenUrl: string; wsUrl: string };
	now?: () => number;
}

class OAuthError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

const b64 = (bytes: Buffer) => bytes.toString("base64url");

function page(res: ServerResponse, status: number, body: string, headers: Record<string, string | string[]> = {}): void {
	res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...headers });
	res.end(body);
}

const REDIRECT_PAGE = '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"><title>Signed in</title><script>location.replace("/")</script><a href="/">Continue</a>';

function stripSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

/** The address a sign-in request comes from (behind a proxy, the proxy's). */
const callerOf = (req: IncomingMessage): string => req.socket.remoteAddress ?? "unknown";

export class HaOAuthHandler {
	readonly #o: HaOAuthOptions;
	readonly #pending = new Map<string, Pending>();
	readonly #failures: LoginLimiter;

	constructor(options: HaOAuthOptions) {
		this.#o = options;
		this.#failures = new LoginLimiter(options.now);
	}

	/** Home Assistant is configured (Supervisor or external) and answers: the login screen may offer it. */
	haAuthAvailable(): boolean {
		const status = this.#o.ha.status();
		if (status.source === "none" || !status.connected) return false;
		return status.source === "supervisor" ? this.#o.supervisorToken !== undefined : true;
	}

	/** Handle `/api/auth/ha/<route>`; false for another route. */
	async handle(req: IncomingMessage, res: ServerResponse, route: string): Promise<boolean> {
		if (route !== "ha/start" && route !== "ha/callback") return false;
		try {
			if (req.method !== "GET") throw new OAuthError(405, "method not allowed");
			if (route === "ha/start") this.#start(req, res);
			else await this.#callback(req, res);
		} catch (error) {
			// Only a sign-in the caller got wrong counts toward the lock (a poisoned Host, a replayed or refused callback), never a start that went well or Home Assistant being down; a finished sign-in resets it.
			if (error instanceof OAuthError && error.status >= 400 && error.status < 500 && error.status !== 405 && error.status !== 429) this.#failures.fail(callerOf(req));
			if (error instanceof OAuthError) page(res, error.status, `<!doctype html><meta charset="utf-8"><p>${error.message.replace(/[<>&"]/g, "?")}</p><p><a href="/">Back</a></p>`);
			else if (error instanceof AuthDisabledError) page(res, 403, '<!doctype html><meta charset="utf-8"><p>This account is disabled.</p>');
			else if (error instanceof AuthError) page(res, 403, `<!doctype html><meta charset="utf-8"><p>${error.message.replace(/[<>&"]/g, "?")}</p>`);
			else throw error;
		}
		return true;
	}

	/** The origin the browser reached Jeffi at, when it is one we may put in a `client_id`. */
	#appOrigin(req: IncomingMessage): string {
		const origin = ownOrigin(req);
		if (origin === undefined) throw new OAuthError(400, "the request has no usable Host header");
		// The loopback/private exemption is for the address the browser typed (Host); a forwarded host must be an allowed origin.
		const local = isDirectLocalOrigin(req, origin);
		if (!this.#o.origins.allowed(origin) && !local) {
			throw new OAuthError(400, `${origin} is not an address Jeffi is set up for; add it in Settings → Account → Addresses (or JEFFI_ORIGINS) and try again.`);
		}
		return origin;
	}

	#haBase(appOrigin: string): string {
		const values = this.#o.settings.value(HA_SECTION);
		if (values.mode === "external") return stripSlash(normalizeHaUrl(values.url).httpBase.replace(/\/api$/, ""));
		const urls = this.#o.ha.snapshot().networkUrls;
		const external = urls.external ?? urls.cloud ?? undefined;
		const internal = urls.internal ?? undefined;
		const chosen = appOrigin.startsWith("https:") ? (external ?? internal) : (internal ?? external);
		return stripSlash(chosen ?? `http://${new URL(appOrigin).hostname}:8123`);
	}

	/** Where the code is traded and the token checked: the configured Home Assistant URL (any mode); Core's add-on address only in `auto` without one. */
	#endpoints(): { tokenUrl: string; wsUrl: string } {
		if (this.#o.endpoints !== undefined) return this.#o.endpoints;
		const values = this.#o.settings.value(HA_SECTION);
		if (values.mode === "external" || values.url.trim() !== "") {
			const urls = normalizeHaUrl(values.url);
			return { tokenUrl: `${urls.httpBase.replace(/\/api$/, "")}/auth/token`, wsUrl: urls.wsUrl };
		}
		return { tokenUrl: SUPERVISOR_TOKEN_URL, wsUrl: SUPERVISOR_USER_WS_URL };
	}

	#start(req: IncomingMessage, res: ServerResponse): void {
		if (!this.haAuthAvailable()) throw new OAuthError(503, "Home Assistant is not connected");
		// Unauthenticated starts must not evict other people's pending states: each start counts against the caller's address.
		const caller = callerOf(req);
		if (this.#failures.retryAfter(caller) > 0) throw new OAuthError(429, "too many sign-in attempts; try again in a few minutes");
		const url = new URL(req.url ?? "/", "http://localhost");
		const appOrigin = this.#appOrigin(req);
		let linkAdminUserId: number | undefined;
		if (url.searchParams.get("link") === "1") {
			const actor = this.#o.store.authenticate(readCookie(req, "jeffi_session"))?.actor;
			if (actor?.role !== "admin") throw new OAuthError(403, "linking needs an admin signed in here");
			linkAdminUserId = actor.userId;
		}
		const now = (this.#o.now ?? Date.now)();
		for (const [key, entry] of this.#pending) if (entry.expiresAt <= now) this.#pending.delete(key);
		const own = [...this.#pending].filter(([, entry]) => entry.caller === caller);
		for (const [key] of own.slice(0, Math.max(0, own.length - MAX_PENDING_PER_CALLER + 1))) this.#pending.delete(key);
		while (this.#pending.size >= MAX_PENDING) this.#pending.delete(this.#pending.keys().next().value!);
		const state = b64(randomBytes(32));
		const verifier = b64(randomBytes(32));
		const clientId = `${appOrigin}/`;
		const redirectUri = `${appOrigin}/api/auth/ha/callback`;
		this.#pending.set(state, { verifier, clientId, ...this.#endpoints(), linkAdminUserId, caller, expiresAt: now + OAUTH_TTL_MS });
		const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", state, code_challenge: b64(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256" });
		res.writeHead(302, {
			Location: `${this.#haBase(appOrigin)}/auth/authorize?${query.toString()}`,
			"Set-Cookie": `${OAUTH_COOKIE}=${state}; HttpOnly; SameSite=Lax; Path=/api/auth/ha; Max-Age=600${appOrigin.startsWith("https:") ? "; Secure" : ""}`,
			"Cache-Control": "no-store",
		});
		res.end();
	}

	async #callback(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://localhost");
		const state = url.searchParams.get("state") ?? "";
		const code = url.searchParams.get("code") ?? "";
		const cookie = readCookie(req, OAUTH_COOKIE);
		const entry = this.#pending.get(state);
		this.#pending.delete(state);
		if (state === "" || cookie !== state || entry === undefined || entry.expiresAt <= (this.#o.now ?? Date.now)()) throw new OAuthError(400, "the sign-in expired or did not start here; start again");
		if (url.searchParams.has("error") || code === "" || code.length > 2048) throw new OAuthError(400, "Home Assistant did not approve the sign-in");
		const token = await this.#exchange(entry, code);
		const who = await this.#currentUser(entry.wsUrl, token);
		const { store } = this.#o;
		let actor: Actor;
		if (entry.linkAdminUserId !== undefined) actor = store.linkHaUser(entry.linkAdminUserId, who.id, who.name);
		else actor = store.upsertHaUser({ haUserId: who.id, username: who.name, displayName: who.name, isHaAdmin: who.is_owner === true || who.is_admin === true, defaultMemberAreas: this.#o.defaultMemberAreas() });
		const secure = entry.clientId.startsWith("https:");
		const userAgent = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined;
		const { id } = store.createSession(actor.userId, userAgent);
		this.#failures.succeed(callerOf(req));
		page(res, 200, REDIRECT_PAGE, { "Set-Cookie": [sessionCookie(id, secure), `${OAUTH_COOKIE}=; HttpOnly; SameSite=Lax; Path=/api/auth/ha; Max-Age=0${secure ? "; Secure" : ""}`] });
	}

	async #exchange(entry: Pending, code: string): Promise<string> {
		const body = new URLSearchParams({ grant_type: "authorization_code", code, client_id: entry.clientId, code_verifier: entry.verifier });
		let response: Response;
		try {
			response = await fetch(entry.tokenUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(HA_TIMEOUT_MS) });
		} catch {
			throw new OAuthError(502, "Home Assistant could not be reached");
		}
		if (!response.ok) throw new OAuthError(400, "Home Assistant refused the sign-in code");
		const json = (await response.json().catch(() => ({}))) as { access_token?: unknown };
		if (typeof json.access_token !== "string" || json.access_token === "") throw new OAuthError(502, "Home Assistant sent no access token");
		return json.access_token;
	}

	/** Who the token belongs to, asked over a WebSocket that is closed at once; the token is never stored. */
	#currentUser(wsUrl: string, token: string): Promise<{ id: string; name: string; is_owner?: boolean; is_admin?: boolean }> {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(wsUrl);
			const fail = (message: string) => {
				clearTimeout(timer);
				ws.terminate();
				reject(new OAuthError(502, message));
			};
			const timer = setTimeout(() => fail("Home Assistant did not answer"), HA_TIMEOUT_MS);
			timer.unref();
			ws.on("error", () => fail("Home Assistant could not be reached"));
			// HA hanging up before it answered (a proxy, a restart) ends the wait now, not at the timeout.
			ws.on("close", () => fail("Home Assistant closed the connection"));
			ws.on("message", (raw) => {
				let msg: { type?: string; id?: number; success?: boolean; result?: { id?: unknown; name?: unknown; is_owner?: unknown; is_admin?: unknown } };
				try {
					msg = JSON.parse(String(raw)) as typeof msg;
				} catch {
					return fail("Home Assistant sent an unreadable answer");
				}
				if (msg.type === "auth_required") ws.send(JSON.stringify({ type: "auth", access_token: token }));
				else if (msg.type === "auth_ok") ws.send(JSON.stringify({ id: 1, type: "auth/current_user" }));
				else if (msg.type === "auth_invalid") fail("Home Assistant did not accept the token");
				else if (msg.type === "result" && msg.id === 1) {
					const user = msg.result;
					if (msg.success !== true || typeof user?.id !== "string" || typeof user.name !== "string") return fail("Home Assistant did not say who you are");
					clearTimeout(timer);
					ws.close();
					resolve({ id: user.id, name: user.name, is_owner: user.is_owner === true, is_admin: user.is_admin === true });
				}
			});
		});
	}
}
