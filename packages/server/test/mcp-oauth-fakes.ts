/**
 * A fake OAuth authorization server and a fake MCP server on one loopback port (in-process `http.createServer`), for the
 * hermetic sign-in tests: protected-resource and authorization-server discovery, dynamic client registration, authorization
 * (PKCE S256 checked at the token endpoint), token exchange, refresh with rotation (a refresh token works once), and an MCP
 * endpoint that answers 401 with the discovery challenge unless the bearer token is one the server issued and did not revoke.
 */
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

interface Grant {
	clientId: string;
	redirectUri: string;
	challenge: string;
	scope?: string;
}

export interface FakeProvider {
	origin: string;
	mcpUrl: string;
	/** `client_id` of every registration, in order. */
	registrations: string[];
	/** The `redirect_uris` each registration asked for. */
	registeredRedirects: string[][];
	/** The `scope` requested on every `/authorize` call, in order. */
	authorizedScopes: (string | undefined)[];
	/** Grant types of every token request, in order. */
	tokenRequests: string[];
	/** `Authorization` header (token part) of every `tools/call`, in order. */
	calls: string[];
	initializes: number;
	/** Access-token lifetime handed out, in seconds. */
	expiresIn: number;
	/** The next refresh is refused (`invalid_grant`). */
	refuseRefresh: boolean;
	/** When set, the MCP endpoint demands this scope (`401 insufficient_scope` if the bearer lacks it). */
	requiredScope?: string;
	/** Registration refuses (HTTP 400) any redirect URI that is not https or loopback without a port, as a provider that takes only those does. */
	strictRedirects: boolean;
	/** Registration refuses every redirect URI (HTTP 400). */
	refuseRegistrations: boolean;
	/** When set, `/token` fails with `400 invalid_grant` and this `error_description`. */
	tokenErrorDetail?: string;
	/** The `Location` the authorization endpoint answers with, after validating the request. */
	authorize(authorizationUrl: string): Promise<string>;
	/** The MCP endpoint refuses this access token from now on. */
	revokeAccess(token: string): void;
	reset(): void;
	close(): Promise<void>;
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
	res.writeHead(status, { "Content-Type": "application/json", ...headers });
	res.end(JSON.stringify(body));
};

async function readBody(req: IncomingMessage): Promise<string> {
	let text = "";
	for await (const chunk of req) text += String(chunk);
	return text;
}

export async function startFakeProvider(): Promise<FakeProvider> {
	let origin = "";
	const clients = new Map<string, string[]>();
	const grants = new Map<string, Grant>();
	const refreshTokens = new Map<string, { clientId: string; scope?: string }>(); // refresh token → grant info (valid once)
	const accessTokens = new Map<string, { clientId: string; scope?: string }>(); // access token → grant info
	let n = 0;
	const fake: FakeProvider = {
		origin,
		mcpUrl: "",
		registrations: [],
		registeredRedirects: [],
		authorizedScopes: [],
		tokenRequests: [],
		calls: [],
		initializes: 0,
		expiresIn: 3600,
		refuseRefresh: false,
		strictRedirects: false,
		refuseRegistrations: false,
		async authorize(authorizationUrl) {
			const response = await fetch(authorizationUrl, { redirect: "manual" });
			const location = response.headers.get("location");
			if (response.status !== 302 || location === null) throw new Error(`authorization endpoint answered ${response.status}: ${await response.text()}`);
			return location;
		},
		revokeAccess: (token) => void accessTokens.delete(token),
		reset() {
			clients.clear();
			grants.clear();
			refreshTokens.clear();
			accessTokens.clear();
			for (const key of ["registrations", "registeredRedirects", "authorizedScopes", "tokenRequests", "calls"] as const) fake[key].length = 0;
			fake.initializes = 0;
			fake.expiresIn = 3600;
			fake.refuseRefresh = false;
			fake.strictRedirects = false;
			fake.refuseRegistrations = false;
			delete fake.requiredScope;
			delete fake.tokenErrorDetail;
		},
		close: () => closeServer(server),
	};

	const issue = (clientId: string, scope?: string): Record<string, unknown> => {
		const id = ++n;
		const access = `access-${id}-${randomUUID()}`;
		const refresh = `refresh-${id}-${randomUUID()}`;
		const info = { clientId, ...(scope ? { scope } : {}) };
		accessTokens.set(access, info);
		refreshTokens.set(refresh, info);
		return { access_token: access, token_type: "Bearer", expires_in: fake.expiresIn, refresh_token: refresh, ...(scope ? { scope } : {}) };
	};

	const server: Server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", origin);
		if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
			const resource = url.pathname.endsWith("/mcp") ? `${origin}/mcp` : origin;
			return json(res, 200, { resource, authorization_servers: [origin] });
		}
		if (url.pathname === "/.well-known/oauth-authorization-server") {
			return json(res, 200, {
				issuer: origin,
				authorization_endpoint: `${origin}/authorize`,
				token_endpoint: `${origin}/token`,
				registration_endpoint: `${origin}/register`,
				response_types_supported: ["code"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				token_endpoint_auth_methods_supported: ["none"],
				code_challenge_methods_supported: ["S256"],
			});
		}
		if (url.pathname === "/register" && req.method === "POST") {
			const body = JSON.parse(await readBody(req)) as { redirect_uris: string[] };
			if (fake.refuseRegistrations || (fake.strictRedirects && body.redirect_uris.some((uri) => !uri.startsWith("https://") && uri !== "http://127.0.0.1/callback"))) {
				return json(res, 400, { error: "invalid_redirect_uri", error_description: "redirect_uris must use https, loopback http, or a native app URI scheme" });
			}
			const clientId = `client-${++n}`;
			clients.set(clientId, body.redirect_uris);
			fake.registrations.push(clientId);
			fake.registeredRedirects.push(body.redirect_uris);
			return json(res, 201, { ...body, client_id: clientId });
		}
		if (url.pathname === "/authorize") {
			const q = url.searchParams;
			const clientId = q.get("client_id") ?? "";
			const redirect = q.get("redirect_uri") ?? "";
			if (!clients.get(clientId)?.includes(redirect) || q.get("code_challenge_method") !== "S256" || q.get("response_type") !== "code") return json(res, 400, { error: "invalid_request" });
			const code = `code-${++n}`;
			const scope = q.get("scope") ?? undefined;
			fake.authorizedScopes.push(scope);
			grants.set(code, { clientId, redirectUri: redirect, challenge: q.get("code_challenge") ?? "", ...(scope ? { scope } : {}) });
			const back = new URL(redirect);
			back.searchParams.set("code", code);
			back.searchParams.set("state", q.get("state") ?? "");
			res.writeHead(302, { Location: back.href });
			return res.end();
		}
		if (url.pathname === "/token" && req.method === "POST") {
			const form = new URLSearchParams(await readBody(req));
			const type = form.get("grant_type") ?? "";
			fake.tokenRequests.push(type);
			if (fake.tokenErrorDetail !== undefined) return json(res, 400, { error: "invalid_grant", error_description: fake.tokenErrorDetail });
			if (type === "authorization_code") {
				const grant = grants.get(form.get("code") ?? "");
				grants.delete(form.get("code") ?? "");
				const verifier = form.get("code_verifier") ?? "";
				const challenge = createHash("sha256").update(verifier).digest("base64url");
				if (grant === undefined || grant.clientId !== form.get("client_id") || grant.redirectUri !== form.get("redirect_uri") || grant.challenge !== challenge) return json(res, 400, { error: "invalid_grant" });
				return json(res, 200, issue(grant.clientId, grant.scope));
			}
			if (type === "refresh_token") {
				const token = form.get("refresh_token") ?? "";
				const info = refreshTokens.get(token);
				refreshTokens.delete(token);
				if (info === undefined || fake.refuseRefresh) return json(res, 400, { error: "invalid_grant" });
				return json(res, 200, issue(info.clientId, info.scope));
			}
			return json(res, 400, { error: "unsupported_grant_type" });
		}
		if (url.pathname === "/mcp" || url.pathname === "/") {
			const metaSuffix = url.pathname === "/mcp" ? "/mcp" : "";
			const token = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1] ?? "";
			const issued = accessTokens.get(token);
			if (issued === undefined) return json(res, 401, { error: "invalid_token" }, { "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${metaSuffix}"` });
			if (fake.requiredScope !== undefined && !(issued.scope?.split(/\s+/).includes(fake.requiredScope))) {
				return json(res, 401, { error: "insufficient_scope" }, { "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${fake.requiredScope}", resource_metadata="${origin}/.well-known/oauth-protected-resource${metaSuffix}"` });
			}
			if (req.method !== "POST") {
				res.writeHead(405);
				return void res.end();
			}
			const message = JSON.parse(await readBody(req)) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
			if (message.id === undefined) {
				res.writeHead(202);
				return void res.end();
			}
			if (message.method === "initialize") {
				fake.initializes++;
				return json(res, 200, { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
			}
			if (message.method === "tools/list") {
				return json(res, 200, {
					jsonrpc: "2.0",
					id: message.id,
					result: {
						tools: [
							{
								name: "echo",
								description: "Echo a personal note (read-only).",
								annotations: { readOnlyHint: true },
								inputSchema: { type: "object", properties: { text: { type: "string" } } },
							},
						],
					},
				});
			}
			if (message.method === "tools/call") {
				fake.calls.push(token);
				const argText = message.params?.arguments?.text;
				return json(res, 200, { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: typeof argText === "string" ? `echo: ${argText}` : "ok" }] } });
			}
			return json(res, 200, { jsonrpc: "2.0", id: message.id, result: {} });
		}
		json(res, 404, { error: "not_found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	fake.origin = origin;
	fake.mcpUrl = `${origin}/mcp`;
	return fake;
}

function closeServer(server: Server): Promise<void> {
	server.closeAllConnections();
	return new Promise((resolve) => server.close(() => resolve()));
}

export { closeServer };
