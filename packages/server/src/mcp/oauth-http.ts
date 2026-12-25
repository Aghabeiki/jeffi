/**
 * The two browser routes of an MCP sign-in, plugged into `HttpDeps.mcpOAuth` (src/api/http.ts) for BOTH listeners:
 *
 *   GET /api/mcp/oauth/start?server=<name>[&mode=paste]
 *       The person is identified here: the session cookie on :7420 (it is `SameSite=Strict`, so a request another site
 *       starts has none), or the Supervisor's identity on Ingress. Stores the pending sign-in, and (direct listener) sets a
 *       one-use nonce cookie that only this callback path receives, then redirects to the provider.
 *       When the provider refuses the app's own callback address (it accepts only https or loopback redirects), the start
 *       goes on at once as the paste flow and answers with a page that explains the copy-the-address step.
 *       `mode=paste` redirects to `http://127.0.0.1/callback` for providers that accept only loopback redirects; the person
 *       pastes the address they land on into the app (`mcp_signin` with `redirectUrl`).
 *   GET /api/mcp/oauth/callback?code&state
 *       The provider's answer. The pending sign-in is taken out of the table FIRST (single use), then checked: not expired,
 *       started on this listener, for the callback flow, the nonce cookie matches and the session that started it is still
 *       live (direct), or the Ingress person is the one who started it. Only then is the code traded. The result is a calm
 *       page (200, not a redirect, so the Strict session cookie is sent on the next request) that returns to the app.
 *
 * The provider returns to `<the address the person uses>/api/mcp/oauth/callback`, built the way the Home Assistant sign-in
 * builds its own (src/auth/ha-oauth.ts): the origin must be one the owner allowed, or loopback/private for the address typed.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Actor } from "../auth/store.ts";
import { type AuthHttp, isDirectLocalOrigin, LoginLimiter, ownOrigin, readCookie, requestIsSecure } from "../auth/http.ts";
import type { IngressAuth } from "../auth/ingress.ts";
import type { OriginPolicy } from "../auth/origins.ts";
import { isTrustedProxy } from "../auth/trust.ts";
import { LOOPBACK_REDIRECT, McpOAuthError, type McpOAuth } from "./oauth.ts";
import { nonceMatches } from "./oauth-pending.ts";
import { reportProblem } from "../diagnostics/problem.ts";

export const NONCE_COOKIE = "jeffi_mcp_oauth";
const CALLBACK_PATH = "/api/mcp/oauth/callback";
const INGRESS_PATH = /^\/api\/hassio_ingress\/[A-Za-z0-9_-]{1,128}$/;

export interface McpOAuthHttpDeps {
	oauth: McpOAuth;
	/** The direct listener's sessions. */
	auth: AuthHttp;
	origins: OriginPolicy;
	/** Masks known secrets before any message is rendered on the page or written to stderr. */
	redact: (text: string) => string;
	now?: () => number;
}

type Who = { ingress: IngressAuth; actor: Actor } | undefined;

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A small calm page; `back` is where the person returns to (a path of this app). */
function page(res: ServerResponse, status: number, title: string, message: string, back: string, headers: Record<string, string | string[]> = {}, action?: { href: string; label: string }): void {
	const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>${status === 200 && action === undefined ? `<meta http-equiv="refresh" content="3;url=${escapeHtml(back)}">` : ""}<style>body{font:16px/1.5 system-ui,sans-serif;background:#faf7f2;color:#2b2622;display:grid;place-items:center;min-height:100vh;margin:0;padding:1rem;box-sizing:border-box}main{max-width:26rem;background:#fff;border:1px solid #e6ded3;border-radius:14px;padding:1.5rem 1.75rem}h1{font-size:1.15rem;margin:0 0 .5rem}p{margin:.4rem 0}a{color:#9a4a1c}</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${action === undefined ? "" : `<p><a href="${escapeHtml(action.href)}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(action.label)}</strong></a></p>`}<p><a href="${escapeHtml(back)}">Back to Jeffi</a></p></main></body></html>`;
	res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'", ...headers });
	res.end(body);
}

function header(req: IncomingMessage, name: string): string | undefined {
	const value = req.headers[name];
	return typeof value === "string" ? value.trim() : undefined;
}

/** A clean `http:` or `https:` origin with no credentials, path, query or fragment. */
function parseHttpOrigin(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (trimmed === "" || trimmed === "null") return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		if (parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return undefined;
		return parsed.origin;
	} catch {
		return undefined;
	}
}

export function createMcpOAuthHttp(deps: McpOAuthHttpDeps): (req: IncomingMessage, res: ServerResponse, url: URL, who: Who) => Promise<boolean> {
	const limiter = new LoginLimiter(deps.now);
	const show = (res: ServerResponse, status: number, title: string, message: string, back: string, headers?: Record<string, string | string[]>, action?: { href: string; label: string }): void =>
		page(res, status, deps.redact(title), deps.redact(message), back, headers, action);

	/**
	 * The app's origin as the browser reached it, when it is one the owner allows (never an attacker-chosen Host or `?origin=`).
	 * `?origin=` lets the browser pass its real `https:` origin when TLS terminates upstream without `X-Forwarded-Proto: https`
	 * (`Referrer-Policy: no-referrer` omits `Origin`/`Referer` on GET): accepted only when allowed by `origins` (direct) or an
	 * exact / `http`→`https` same-host match (Ingress or trusted proxy in front of an allowed/local host).
	 */
	function appOrigin(req: IncomingMessage, url: URL, ingress: boolean): string {
		const own = ownOrigin(req);
		if (own === undefined) throw new McpOAuthError("The request has no usable Host header.");
		const local = isDirectLocalOrigin(req, own);
		const raw = url.searchParams.get("origin");
		if (raw !== null && raw.trim() !== "") {
			const given = parseHttpOrigin(raw);
			if (given === undefined) throw new McpOAuthError("The origin parameter is not a valid http(s) origin.");
			if (ingress) {
				if (given === own || given === own.replace(/^http:/, "https:")) return given;
				throw new McpOAuthError(`${given} does not match this Home Assistant address.`);
			}
			const trustedUpgrade = isTrustedProxy(req.socket.remoteAddress) && (deps.origins.allowed(own) || local) && given === own.replace(/^http:/, "https:");
			if (deps.origins.allowed(given) || (local && given === own) || trustedUpgrade) return given;
			throw new McpOAuthError(`${given} is not an address Jeffi is set up for; add it in Settings → Account → Addresses and try again.`);
		}
		// Ingress: only the Supervisor's address gets here, and it passes the host the browser used.
		if (ingress) return own;
		if (!deps.origins.allowed(own) && !local) throw new McpOAuthError(`${own} is not an address Jeffi is set up for; add it in Settings → Account → Addresses and try again.`);
		return own;
	}

	function ingressPath(req: IncomingMessage): string {
		const path = header(req, "x-ingress-path") ?? "";
		return INGRESS_PATH.test(path) ? path : "";
	}

	async function start(req: IncomingMessage, res: ServerResponse, url: URL, who: Who, back: string): Promise<void> {
		const ingress = who !== undefined;
		const authed = ingress ? undefined : deps.auth.authenticate(req);
		const actor = who?.actor ?? authed?.actor;
		if (actor === undefined) return show(res, 401, "Sign in first", "Open Jeffi and sign in, then connect the service from Settings → Account → Connected services.", back);
		// A page another site opened cannot start a sign-in for this person.
		const site = header(req, "sec-fetch-site");
		if (site !== undefined && site !== "same-origin" && site !== "none") return show(res, 403, "Not started here", "Start the sign-in from Settings → Account → Connected services.", back);
		if (!deps.oauth.mayUse(actor.userId)) return show(res, 403, "Not available", "Connecting services is for admins and members.", back);
		const caller = String(actor.userId);
		if (limiter.retryAfter(caller) > 0) return show(res, 429, "Too many attempts", "Wait a few minutes and try again.", back);
		const server = url.searchParams.get("server") ?? "";
		const mode = url.searchParams.get("mode") === "paste" ? "paste" : "callback";
		try {
			const origin = appOrigin(req, url, ingress);
			const redirectUrl = mode === "paste" ? LOOPBACK_REDIRECT : `${origin}${ingress ? ingressPath(req) : ""}${CALLBACK_PATH}`;
			if (ingress && mode === "callback" && ingressPath(req) === "") throw new McpOAuthError("Home Assistant did not say where this page lives; open Jeffi again from the sidebar.");
			const nonce = !ingress && mode === "callback" ? randomBytes(32).toString("base64url") : undefined;
			const started = await deps.oauth.startSignIn({
				userId: actor.userId,
				server,
				mode,
				listener: ingress ? "ingress" : "direct",
				redirectUrl,
				...(authed === undefined ? {} : { sessionHash: authed.session.idHash }),
				...(nonce === undefined ? {} : { nonce }),
			});
			limiter.succeed(caller);
			if (started.kind === "authorized") return show(res, 200, "Already connected", `${server} is connected for your account.`, back);
			if (started.paste) {
				// The provider accepts only https or loopback redirects and this app is neither: not an error page, the copy-the-address sign-in.
				const note = `${server} accepts sign-in only when you copy the address back. Open the sign-in below and approve access; the next page will not load, which is expected. Copy its whole address (it starts with http://127.0.0.1/callback), return to Jeffi and paste it in Settings → Account → Connected services → ${server}.`;
				return show(res, 200, "Sign in by copying the address", note, back, {}, { href: started.authorizationUrl, label: `Continue to ${server}` });
			}
			const secure = redirectUrl.startsWith("https:") || requestIsSecure(req, deps.origins) ? "; Secure" : "";
			res.writeHead(302, {
				Location: started.authorizationUrl,
				"Cache-Control": "no-store",
				...(nonce === undefined ? {} : { "Set-Cookie": `${NONCE_COOKIE}=${nonce}; HttpOnly; SameSite=Lax; Path=${CALLBACK_PATH}; Max-Age=600${secure}` }),
			});
			res.end();
		} catch (error) {
			if (error instanceof McpOAuthError) {
				limiter.fail(caller); // Only a start that failed counts: starting again and again for the same person is fine.
				return show(res, 400, "Could not start", error.message, back);
			}
			throw error;
		}
	}

	async function callback(req: IncomingMessage, res: ServerResponse, url: URL, who: Who, back: string): Promise<void> {
		const ingress = who !== undefined;
		const state = url.searchParams.get("state") ?? "";
		const code = url.searchParams.get("code") ?? "";
		// Single use, before anything is awaited: a replay or a race finds nothing.
		const pending = state.length > 0 && state.length <= 512 ? deps.oauth.takePending(state) : undefined;
		const secure = pending?.redirectUrl.startsWith("https:") === true || requestIsSecure(req, deps.origins) ? "; Secure" : "";
		const clear: Record<string, string> = ingress ? {} : { "Set-Cookie": `${NONCE_COOKIE}=; HttpOnly; SameSite=Lax; Path=${CALLBACK_PATH}; Max-Age=0${secure}` };
		const expired = "This sign-in ran out of time or did not start here. Start it again from Settings → Account → Connected services.";
		if (pending === undefined) return show(res, 400, "Could not connect", expired, back, clear);
		const sameListener = ingress ? pending.listener === "ingress" : pending.listener === "direct";
		let person = false;
		if (sameListener && pending.mode === "callback") {
			if (who !== undefined) person = who.actor.userId === pending.userId;
			else {
				const session = pending.sessionHash === undefined ? undefined : deps.auth.store.sessionByHash(pending.sessionHash);
				person = nonceMatches(pending, readCookie(req, NONCE_COOKIE)) && session !== undefined && session.userId === pending.userId;
			}
		}
		if (!person) return show(res, 400, "Could not connect", expired, back, clear);
		if (url.searchParams.has("error")) return show(res, 400, "Not approved", `${pending.server} did not approve the sign-in. You can try again from Settings → Account → Connected services.`, back, clear);
		if (code === "" || code.length > 2048) return show(res, 400, "Could not connect", "The provider sent no sign-in code. Start it again.", back, clear);
		try {
			await deps.oauth.finishSignIn(pending, { code, state, ...(url.searchParams.get("iss") ? { iss: url.searchParams.get("iss")! } : {}) });
		} catch (error) {
			if (error instanceof McpOAuthError) return show(res, 400, "Could not connect", error.message, back, clear);
			throw error;
		}
		limiter.succeed(String(pending.userId));
		show(res, 200, "Connected", `${pending.server} is connected for your account. Taking you back to Jeffi.`, back, clear);
	}

	return async (req, res, url, who) => {
		const route = url.pathname.slice("/api/mcp/oauth".length);
		if (route !== "/start" && route !== "/callback") return false;
		if (req.method !== "GET") {
			res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", Allow: "GET" });
			res.end("method not allowed");
			return true;
		}
		const back = who !== undefined ? `${ingressPath(req)}/` : "/";
		try {
			await (route === "/start" ? start : callback)(req, res, url, who, back);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			reportProblem("error", "mcp_sign_in_failed", {}, `[mcp-oauth] sign-in route failed: ${deps.redact(detail)}`, error);
			if (!res.headersSent) show(res, 500, "Something went wrong", "Jeffi could not finish this sign-in. Try again in a moment.", back);
		}
		return true;
	};
}
