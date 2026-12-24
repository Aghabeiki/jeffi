/**
 * Owner-facing text for MCP connection failures (Settings → MCP servers' Test and the server row).
 *
 * A 401/403 means the credentials were missing or rejected. It is reported as needing OAuth sign-in (switch the server's
 * authentication to OAuth) only on a real OAuth signal: a `resource_metadata=` parameter in the `WWW-Authenticate` challenge, or a
 * protected-resource metadata document at `/.well-known/oauth-protected-resource` on the server's origin (RFC 9728).
 * A bare `WWW-Authenticate: Bearer` is what plain token servers send too (RFC 6750), so it alone is not OAuth.
 */

import { firstLine } from "../first-line.ts";
export const CREDENTIALS_REJECTED = "The server rejected the credentials — check the token";
export const OAUTH_REQUIRED = "This server uses OAuth sign-in — switch its authentication to OAuth";

export type McpAuthError = "credentials" | "oauth";

interface HttpLike {
	status?: unknown;
	wwwAuthenticate?: unknown;
	cause?: unknown;
}

/** The HTTP status and challenge of an MCP transport error (walks `cause`). */
function httpFailure(error: unknown): { status: number; wwwAuthenticate: string } | undefined {
	let e: unknown = error;
	for (let depth = 0; depth < 5 && e !== null && typeof e === "object"; depth++) {
		const h = e as HttpLike;
		if (typeof h.status === "number") return { status: h.status, wwwAuthenticate: typeof h.wwwAuthenticate === "string" ? h.wwwAuthenticate : "" };
		e = h.cause;
	}
	return undefined;
}

/** Synchronous classification (no network): used for the server row's last error. */
export function describeMcpError(error: unknown): { message: string; authError?: McpAuthError } {
	const http = httpFailure(error);
	if (http !== undefined && (http.status === 401 || http.status === 403)) {
		if (/resource_metadata\s*=/i.test(http.wwwAuthenticate)) return { message: OAUTH_REQUIRED, authError: "oauth" };
		return { message: CREDENTIALS_REJECTED, authError: "credentials" };
	}
	return { message: firstLine((error as Error)?.message ?? String(error)) };
}

/** As describeMcpError, and for a 401/403 also looks for protected-resource metadata on the server's origin. */
export async function classifyMcpError(error: unknown, url: string | undefined, fetcher: typeof fetch = fetch): Promise<{ message: string; authError?: McpAuthError }> {
	const described = describeMcpError(error);
	if (described.authError !== "credentials" || url === undefined) return described;
	if (await hasOAuthMetadata(url, fetcher)) return { message: OAUTH_REQUIRED, authError: "oauth" };
	return described;
}

async function hasOAuthMetadata(url: string, fetcher: typeof fetch): Promise<boolean> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	const path = parsed.pathname.replace(/\/+$/, "");
	const candidates = [...new Set([`${parsed.origin}/.well-known/oauth-protected-resource${path}`, `${parsed.origin}/.well-known/oauth-protected-resource`])];
	for (const candidate of candidates) {
		try {
			const response = await fetcher(candidate, { method: "GET", redirect: "manual", headers: { accept: "application/json" }, signal: AbortSignal.timeout(4_000) });
			if (!response.ok) continue;
			const body = (await response.json().catch(() => undefined)) as { resource?: unknown; authorization_servers?: unknown } | undefined;
			if (body && (Array.isArray(body.authorization_servers) || typeof body.resource === "string")) return true;
		} catch {
			// unreachable or not JSON: no OAuth signal
		}
	}
	return false;
}

