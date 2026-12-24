/**
 * OAuth sign-in to remote MCP servers, one sign-in per person (Settings → MCP servers → OAuth: each person signs in).
 *
 * Built on pi-mcp's OAuth client (discovery, dynamic client registration, PKCE, refresh). This module adds what an app that
 * serves several people needs:
 *
 * - State per (server, person) in `McpOAuthStore`, including the registered client: nobody shares a client registration
 *   or a token. A pre-registered client id/secret from the server's settings is the same for everyone.
 * - `clientFor(server, userId)`: one pooled `McpClient` per (server, person), connected on first use (concurrent callers
 *   share the connection), closed after 10 idle minutes. A person who has not signed in, or whose sign-in lapsed, gets
 *   `McpOAuthSignInRequired`; there is no fallback to anyone else's tokens.
 * - Admins and members only (`mayUse`): `restricted` accounts can neither sign in nor use the tools.
 * - Sign-in in two halves, coordinated through `PendingSignIns`: `startSignIn` (the provider's address) and `finishSignIn`
 *   (the code). `src/mcp/oauth-http.ts` carries them over the app's own callback route; `signIn` here is the frame that
 *   hands out the start route or completes a pasted loopback address.
 */
import type { McpConnectedService, McpSignInResult, UserRole } from "@jeffi/shared/protocol";
import { McpAuthRequiredError, McpClient, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import {
	completeMcpSignIn,
	createMcpAuthProvider,
	McpOAuthAuthorizationRequiredError,
	McpRefreshLockBusyError,
	type McpAuthProvider,
	type McpOAuthServerStore,
	type McpOAuthSettings,
	type McpOAuthState,
	type OAuthChallenge,
	OAuthRegistrationError,
	responseFromRedirectUrl,
	startMcpSignIn,
} from "@earendil-works/pi-mcp/oauth";
import type { McpOAuthStore } from "../store/mcp-oauth.ts";
import { firstLine } from "../first-line.ts";
import { hashNonce, type PendingSignIn, PendingSignIns } from "./oauth-pending.ts";

const CLIENT_NAME = "Jeffi";
/** The redirect of the paste flow: providers that accept only loopback redirects accept this (any port, RFC 8252). */
export const LOOPBACK_REDIRECT = "http://127.0.0.1/callback";
const IDLE_MS = 600_000;
const REFRESH_LOCK_MS = 20_000;

/** A remote MCP server whose people sign in themselves, as the owner configured it. */
export interface McpOAuthServer {
	name: string;
	url: string;
	timeoutMs?: number;
	enabled?: boolean;
	oauth?: { clientId?: string; clientSecret?: string; scope?: string; authServerMetadataUrl?: string };
}

/** What `McpManager` needs from this module (shared contract 1). */
export interface McpOAuthClients {
	/** A connected client for (server, user), created lazily and pooled; throws McpOAuthSignInRequired when the person must sign in. */
	clientFor(server: { name: string; url: string; timeoutMs?: number }, userId: number, signal?: AbortSignal): Promise<McpClient>;
	/** The person may use this server's tools (admin or member, not restricted, enabled account). */
	mayUse(userId: number): boolean;
	/** Drop pooled clients (and with purge: stored sign-ins) of a server: removed, renamed, URL or auth mode changed. */
	forget(server: string, options?: { purge?: boolean }): Promise<void>;
}

/** The person must sign in to the server (never signed in, signed out, or the sign-in lapsed and cannot be renewed). */
export class McpOAuthSignInRequired extends Error {
	override name = "McpOAuthSignInRequired";
	readonly server: string;
	readonly userId: number;
	constructor(server: string, userId: number) {
		super(`Sign in to ${server} first: Settings → Account → Connected services.`);
		this.server = server;
		this.userId = userId;
	}
}

/** A sign-in the person can read about and retry: shown as is (after redaction) by the frame handlers and the callback page. */
export class McpOAuthError extends Error {
	override name = "McpOAuthError";
}

export interface McpOAuthOptions {
	store: McpOAuthStore;
	/** The servers set to OAuth right now (read at every use, so a change in Settings applies at once). */
	servers: () => readonly McpOAuthServer[];
	/** The live account behind a user id (undefined: no such account). */
	account: (userId: number) => { role: UserRole; disabled?: boolean } | undefined;
	/** A person signed in or signed out here; background token refreshes fire `McpOAuthStore.onChange` instead (subscribe to both for `mcp_oauth`). */
	onChange?: (server: string, userId: number) => void;
	version?: string;
	now?: () => number;
	idleMs?: number;
	lockTimeoutMs?: number;
}

interface PoolEntry {
	server: string;
	userId: number;
	url: string;
	client?: McpClient;
	connecting?: Promise<McpClient>;
	auth?: McpAuthProvider;
	idle?: ReturnType<typeof setTimeout>;
}

/** A mutex per key that does not nest. A wait of `timeoutMs` throws `McpRefreshLockBusyError` (pi-mcp then asks the person to sign in). */
class RefreshLocks {
	readonly #tails = new Map<string, Promise<void>>();

	async run<T>(key: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
		const previous = this.#tails.get(key) ?? Promise.resolve();
		let release!: () => void;
		const mine = new Promise<void>((resolve) => (release = resolve));
		const tail = previous.then(() => mine);
		this.#tails.set(key, tail);
		const done = () => {
			release();
			if (this.#tails.get(key) === tail) this.#tails.delete(key);
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				previous,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new McpRefreshLockBusyError()), timeoutMs);
					timer.unref();
				}),
			]);
		} catch (error) {
			done();
			throw error;
		} finally {
			clearTimeout(timer);
		}
		try {
			return await fn();
		} finally {
			done();
		}
	}
}

const poolKey = (server: string, userId: number): string => `${server}\u0000${userId}`;

/** Normalize server URLs the same way pi-mcp's `McpOAuthProvider` does (`String(new URL(u))`), so bare origins match stored state. */
function canonicalUrl(url: string): string {
	try {
		return String(new URL(url));
	} catch {
		return url;
	}
}

/** The route that starts a sign-in (same origin as the app; the browser resolves it against the app's base). */
export const startPath = (server: string, mode: "callback" | "paste"): string => `/api/mcp/oauth/start?server=${encodeURIComponent(server)}${mode === "paste" ? "&mode=paste" : ""}`;

export class McpOAuth implements McpOAuthClients {
	readonly #o: McpOAuthOptions;
	readonly #pool = new Map<string, PoolEntry>();
	readonly #locks = new RefreshLocks();
	readonly #pending: PendingSignIns;
	/** (server, person) pairs whose provider refused this app's callback address: their next sign-in uses the paste flow. */
	readonly #pasteOnly = new Set<string>();
	/** Last `WWW-Authenticate` challenge per (server, person), so `insufficient_scope` step-up forces a browser redirect with the wider scope. */
	readonly #challenges = new Map<string, OAuthChallenge>();

	constructor(options: McpOAuthOptions) {
		this.#o = options;
		this.#pending = new PendingSignIns(options.now);
	}

	mayUse(userId: number): boolean {
		const account = this.#o.account(userId);
		return account !== undefined && account.disabled !== true && (account.role === "admin" || account.role === "member");
	}

	/** The server by name, when it is set to OAuth and enabled. */
	#server(name: string): McpOAuthServer | undefined {
		return this.#o.servers().find((s) => s.name === name && s.enabled !== false);
	}

	#requireServer(name: string): McpOAuthServer {
		const server = this.#server(name);
		if (server === undefined) throw new McpOAuthError(`There is no OAuth server called ${name}.`);
		return server;
	}

	#requirePerson(userId: number): void {
		if (!this.mayUse(userId)) throw new McpOAuthError("Signing in to MCP servers is for admins and members; this account can't.");
	}

	/** The state store of one (server, person): their rows only, with the refresh lock of that pair. */
	#storeFor(server: string, userId: number): McpOAuthServerStore {
		const store = this.#o.store;
		return {
			load: () => store.get(server, userId),
			save: (state: McpOAuthState) => store.save(server, userId, state),
			withRefreshLock: (fn) => this.#locks.run(poolKey(server, userId), this.#o.lockTimeoutMs ?? REFRESH_LOCK_MS, fn),
		};
	}

	#settings(server: McpOAuthServer): McpOAuthSettings {
		const { clientId, clientSecret, scope, authServerMetadataUrl } = server.oauth ?? {};
		let metadata: URL | undefined;
		if (authServerMetadataUrl !== undefined && authServerMetadataUrl !== "") {
			try {
				metadata = new URL(authServerMetadataUrl);
			} catch {
				throw new McpOAuthError(`${server.name}: the authorization server metadata address in its settings is not a valid URL.`);
			}
		}
		return {
			...(clientId ? { clientId } : {}),
			...(clientSecret ? { clientSecret } : {}),
			...(scope ? { scope } : {}),
			...(metadata === undefined ? {} : { authServerMetadataUrl: metadata }),
		};
	}

	#signedIn(server: McpOAuthServer, userId: number): boolean {
		const state = this.#o.store.get(server.name, userId);
		if (state === undefined || canonicalUrl(state.serverUrl) !== canonicalUrl(server.url) || typeof state.tokens?.access_token !== "string") return false;
		return !(state.tokensExpireAt !== undefined && state.tokensExpireAt <= (this.#o.now ?? Date.now)() && state.tokens.refresh_token === undefined);
	}

	// ------------------------------------------------------------------ connections

	async clientFor(server: { name: string; url: string; timeoutMs?: number }, userId: number, signal?: AbortSignal): Promise<McpClient> {
		const spec = this.#server(server.name) ?? { ...server };
		const key = poolKey(spec.name, userId);
		const url = canonicalUrl(server.url);
		if (!this.mayUse(userId)) {
			await this.#drop(key);
			throw new McpOAuthError(`${spec.name}: this account can't use OAuth MCP servers.`);
		}
		if (!this.#signedIn({ ...spec, url }, userId)) {
			await this.#drop(key);
			throw new McpOAuthSignInRequired(spec.name, userId);
		}
		let entry = this.#pool.get(key);
		if (entry !== undefined && entry.url !== url) {
			await this.#drop(key, entry);
			entry = undefined;
		}
		if (entry === undefined) {
			entry = { server: spec.name, userId, url };
			this.#pool.set(key, entry);
		}
		const pooled = entry;
		this.#touch(key, pooled);
		if (pooled.client !== undefined) return pooled.client;
		pooled.connecting ??= this.#connect(pooled, { ...spec, ...server }).then(
			(client) => {
				pooled.client = client;
				pooled.connecting = undefined;
				return client;
			},
			(error: unknown) => {
				pooled.connecting = undefined;
				if (this.#pool.get(key) === pooled) this.#pool.delete(key);
				throw error;
			},
		);
		return untilAborted(signal, pooled.connecting);
	}

	async #connect(entry: PoolEntry, server: McpOAuthServer): Promise<McpClient> {
		const key = poolKey(entry.server, entry.userId);
		const inner = createMcpAuthProvider({
			serverUrl: server.url,
			store: this.#storeFor(server.name, entry.userId),
			settings: () => this.#settings(server),
			clientName: CLIENT_NAME,
			onChallenge: (challenge) => void this.#challenges.set(key, challenge),
		});
		// Errors that mean "sign in again" leave here as ours, so every caller above (connect, list, call) sees one error.
		const auth: McpAuthProvider = {
			token: () => inner.token(),
			settled: () => inner.settled(),
			onUnauthorized: async (context) => {
				try {
					await inner.onUnauthorized!(context);
				} catch (error) {
					if (error instanceof McpOAuthAuthorizationRequiredError) {
						// After this call has failed with our error: closing now would fail it with "connection closed" instead.
						setTimeout(() => void this.#drop(key, entry), 0).unref();
						throw new McpOAuthSignInRequired(entry.server, entry.userId);
					}
					throw error;
				}
			},
		};
		entry.auth = auth;
		const client = new McpClient({ name: "jeffi", version: this.#o.version ?? "0.1.0", requestTimeoutMs: server.timeoutMs ?? 30_000, connectTimeoutMs: 15_000 });
		client.onClose(() => void this.#drop(key, entry));
		try {
			await client.connect(new StreamableHttpTransport({ url: server.url, authProvider: auth }));
		} catch (error) {
			await auth.settled();
			await client.close().catch(() => undefined); // the failed connect is the error to report
			if (error instanceof McpAuthRequiredError) throw new McpOAuthSignInRequired(entry.server, entry.userId);
			throw error;
		}
		return client;
	}

	#touch(key: string, entry: PoolEntry): void {
		clearTimeout(entry.idle);
		entry.idle = setTimeout(() => void this.#drop(key, entry), this.#o.idleMs ?? IDLE_MS);
		entry.idle.unref();
	}

	/** Remove a pooled client and close it once its token refreshes have saved what they got. */
	async #drop(key: string, expected?: PoolEntry): Promise<void> {
		const entry = this.#pool.get(key);
		if (entry === undefined || (expected !== undefined && entry !== expected)) return;
		this.#pool.delete(key);
		clearTimeout(entry.idle);
		const client = entry.client ?? (await entry.connecting?.catch(() => undefined));
		await entry.auth?.settled();
		await client?.close().catch(() => undefined); // already closed or dropped by the server: nothing left to release
	}

	async forget(server: string, options: { purge?: boolean } = {}): Promise<void> {
		this.#pending.forgetServer(server);
		for (const entry of [...this.#pool.values()]) if (entry.server === server) await this.#drop(poolKey(server, entry.userId), entry);
		if (options.purge === true) this.#o.store.deleteServer(server);
		const prefix = `${server}\u0000`;
		for (const key of [...this.#pasteOnly]) if (key.startsWith(prefix)) this.#pasteOnly.delete(key);
		for (const key of [...this.#challenges.keys()]) if (key.startsWith(prefix)) this.#challenges.delete(key);
	}

	/** Close every pooled client and drop waiting sign-ins of a person (account disabled or demoted: `auth.onUserRevoked`). */
	async forgetUser(userId: number): Promise<void> {
		this.#pending.forgetUser(userId);
		for (const entry of [...this.#pool.values()]) if (entry.userId === userId) await this.#drop(poolKey(entry.server, userId), entry);
		const suffix = `\u0000${userId}`;
		for (const key of [...this.#challenges.keys()]) if (key.endsWith(suffix)) this.#challenges.delete(key);
		for (const key of [...this.#pasteOnly]) if (key.endsWith(suffix)) this.#pasteOnly.delete(key);
	}

	/** Close every pooled client (shutdown). */
	async close(): Promise<void> {
		for (const key of [...this.#pool.keys()]) await this.#drop(key);
	}

	// ------------------------------------------------------------------ the person's own list

	/** How many eligible people currently have a valid sign-in stored for `serverName` at its current address. */
	signedInCount(serverName: string): number {
		const server = this.#o.servers().find((s) => s.name === serverName);
		if (server === undefined) return 0;
		return this.#o.store.listServerUsers(serverName).filter((uid) => this.mayUse(uid) && this.#signedIn(server, uid)).length;
	}

	/** The OAuth servers as this person sees them (nothing for an account that may not use them). */
	connectedServicesFor(userId: number): McpConnectedService[] {
		if (!this.mayUse(userId)) return [];
		return this.#o
			.servers()
			.filter((s) => s.enabled !== false)
			.map((server) => {
				const state = this.#o.store.get(server.name, userId);
				const mine = state !== undefined && canonicalUrl(state.serverUrl) === canonicalUrl(server.url) && state.tokens !== undefined;
				const lapsed = mine && state.tokensExpireAt !== undefined && state.tokensExpireAt <= (this.#o.now ?? Date.now)() && state.tokens?.refresh_token === undefined;
				return {
					server: server.name,
					url: server.url,
					status: !mine ? "needs_sign_in" : lapsed ? "expired" : "signed_in",
					...(mine && state.tokensExpireAt !== undefined ? { expiresAt: state.tokensExpireAt } : {}),
					signIn: this.#pasteOnly.has(poolKey(server.name, userId)) ? "paste" : "callback",
				} satisfies McpConnectedService;
			});
	}

	// ------------------------------------------------------------------ sign-in

	#signInOptions(server: McpOAuthServer, userId: number, redirectUrl: string, challenge?: OAuthChallenge) {
		return {
			serverUrl: server.url,
			store: this.#storeFor(server.name, userId),
			settings: this.#settings(server),
			clientName: CLIENT_NAME,
			redirectUrl,
			...(challenge === undefined ? {} : { challenge }),
		};
	}

	/**
	 * First half of a sign-in for a person. `authorized`: their stored sign-in renewed itself, nothing more to do. `redirect`: send
	 * the browser to `authorizationUrl`; the answer comes back through `takePending(state)` and `finishSignIn`.
	 */
	async startSignIn(input: {
		userId: number;
		server: string;
		mode: "callback" | "paste";
		listener: "direct" | "ingress";
		redirectUrl: string;
		sessionHash?: string;
		nonce?: string;
	}): Promise<{ kind: "authorized" } | { kind: "redirect"; authorizationUrl: string; /** The provider refused the app's callback address, so this sign-in is the copy-the-address one. */ paste: boolean }> {
		this.#requirePerson(input.userId);
		const server = this.#requireServer(input.server);
		const key = poolKey(server.name, input.userId);
		const challenge = this.#challenges.get(key);
		let mode = input.mode;
		let redirectUrl = input.redirectUrl;
		let start;
		try {
			start = await startMcpSignIn(this.#signInOptions(server, input.userId, redirectUrl, challenge));
		} catch (error) {
			if (mode !== "callback" || !(error instanceof OAuthRegistrationError)) throw this.#readable(server, error);
			// Providers that accept only https or loopback redirects refuse this app's address (often plain http on a LAN):
			// go on at once with the loopback redirect, so the first click already leads to a working sign-in. Remembered only
			// when the loopback registration worked: a provider that is down for a moment must not be switched to paste.
			mode = "paste";
			redirectUrl = LOOPBACK_REDIRECT;
			try {
				start = await startMcpSignIn(this.#signInOptions(server, input.userId, redirectUrl, challenge));
			} catch (retry) {
				throw this.#readable(server, retry);
			}
			this.#pasteOnly.add(key);
			this.#o.onChange?.(server.name, input.userId);
		}
		if (start.kind === "authorized") {
			this.#challenges.delete(key);
			this.#o.onChange?.(server.name, input.userId);
			return { kind: "authorized" };
		}
		const paste = mode !== input.mode;
		this.#pending.add({
			state: start.state,
			server: server.name,
			userId: input.userId,
			mode,
			listener: input.listener,
			...(input.sessionHash === undefined ? {} : { sessionHash: input.sessionHash }),
			...(input.nonce === undefined || paste ? {} : { nonceHash: hashNonce(input.nonce) }),
			redirectUrl,
			serverUrl: canonicalUrl(server.url),
			...(challenge === undefined ? {} : { challenge }),
			authorization: start,
		});
		return { kind: "redirect", authorizationUrl: start.authorizationUrl, paste };
	}

	/** Use up the sign-in waiting for `state` (once). Do this before anything else on a callback. */
	takePending(state: string): PendingSignIn | undefined {
		return this.#pending.consume(state);
	}

	/** Second half: trade the code, save the person's tokens, tell the owner of the list. Throws McpOAuthError with a message to show. */
	async finishSignIn(pending: PendingSignIn, response: { code: string; state: string; iss?: string }): Promise<void> {
		this.#requirePerson(pending.userId);
		const server = this.#requireServer(pending.server);
		if (canonicalUrl(server.url) !== canonicalUrl(pending.serverUrl)) throw new McpOAuthError(`${server.name} has a new address since this sign-in started; start again.`);
		try {
			await completeMcpSignIn({ ...this.#signInOptions(server, pending.userId, pending.redirectUrl, pending.challenge), authorization: pending.authorization, response });
		} catch (error) {
			throw this.#readable(server, error);
		}
		const key = poolKey(server.name, pending.userId);
		// Only a sign-in through the app's own callback proves the callback works again; a paste sign-in keeps paste-only.
		if (pending.mode === "callback") this.#pasteOnly.delete(key);
		this.#challenges.delete(key);
		await this.#drop(key);
		this.#o.onChange?.(server.name, pending.userId);
	}

	#readable(server: McpOAuthServer, error: unknown): McpOAuthError {
		if (error instanceof McpOAuthError) return error;
		if (error instanceof OAuthRegistrationError) return new McpOAuthError(`${server.name} refused to register Jeffi for sign-in (HTTP ${error.status}). ${registrationDetail(error.body)}`.trim());
		const message = firstLine((error as Error)?.message ?? String(error));
		return new McpOAuthError(`Signing in to ${server.name} failed: ${message}`);
	}

	/**
	 * `mcp_signin` for the person who sent it. No address: the start route (the paste flow's when the provider refused this app's
	 * callback address). An empty address (`""`): the start route of the paste flow. Any non-empty address must be the full
	 * loopback redirect URL the provider returned to (with `state`); a malformed or state-less address fails with `McpOAuthError`.
	 */
	async signIn(actor: { userId: number }, frame: { server: string; redirectUrl?: string; paste?: boolean }): Promise<McpSignInResult> {
		this.#requirePerson(actor.userId);
		const server = this.#requireServer(String(frame.server));
		if (frame.redirectUrl === undefined) {
			const mode = frame.paste === true || this.#pasteOnly.has(poolKey(server.name, actor.userId)) ? "paste" : "callback";
			return { signedIn: false, startPath: startPath(server.name, mode) };
		}
		if (typeof frame.redirectUrl !== "string") throw new McpOAuthError("Check the address you pasted and try again.");
		if (frame.redirectUrl.trim() === "") return { signedIn: false, startPath: startPath(server.name, "paste") };
		const state = stateOf(frame.redirectUrl);
		if (state === undefined) throw new McpOAuthError("That does not look like the full sign-in address (it has no state). Copy the whole address you landed on and try again.");
		const waiting = this.#pending.peek(state);
		const refused = new McpOAuthError("This sign-in was not started here or it ran out of time. Start it again.");
		if (waiting === undefined || waiting.mode !== "paste" || waiting.server !== server.name || waiting.userId !== actor.userId) throw refused;
		let response;
		try {
			response = responseFromRedirectUrl(frame.redirectUrl, waiting.authorization);
		} catch (error) {
			// A mistake in what was pasted keeps the sign-in: the person pastes the right address.
			throw new McpOAuthError(`${firstLine((error as Error).message)}. Check the address you pasted and try again.`);
		}
		if (this.#pending.consume(state) !== waiting) throw refused;
		await this.finishSignIn(waiting, response);
		return { signedIn: true };
	}

	/** `mcp_signout`: the person's own sign-in to the server, and their open connection. */
	async signOut(actor: { userId: number }, frame: { server: string }): Promise<void> {
		const name = String(frame.server);
		const key = poolKey(name, actor.userId);
		this.#o.store.deleteUserServer(name, actor.userId);
		this.#pasteOnly.delete(key);
		this.#challenges.delete(key);
		await this.#drop(key);
		this.#o.onChange?.(name, actor.userId);
	}
}

/** The provider's own words for a refused registration, short: its `error_description` when the body is JSON, else the first line. */
function registrationDetail(body: string): string {
	let detail = body;
	try {
		const parsed = JSON.parse(body) as { error_description?: unknown; error?: unknown };
		if (typeof parsed.error_description === "string") detail = parsed.error_description;
		else if (typeof parsed.error === "string") detail = parsed.error;
	} catch {
		// not JSON: use the text
	}
	const line = firstLine(detail);
	return line === "" ? "" : `It said: ${line.slice(0, 200)}`;
}

/** The `state` of a pasted address (undefined when it is not an address or has none). */
function stateOf(address: string): string | undefined {
	try {
		return new URL(address.trim()).searchParams.get("state") ?? undefined;
	} catch {
		return undefined;
	}
}

/** `promise`, or the signal's reason once it aborts (the connection itself carries on for the callers that still wait). */
function untilAborted<T>(signal: AbortSignal | undefined, promise: Promise<T>): Promise<T> {
	if (signal === undefined) return promise;
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}
