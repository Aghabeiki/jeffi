/**
 * HTTP + WebSocket API (packages/shared/src/protocol.ts). A person's session cookie (src/auth) guards the WebSocket
 * and every `/api/*` route except GET /api/health and the login endpoints (`/api/auth/*`); the upgrade may instead
 * carry a one-time ticket in its subprotocols (src/auth/ws-tickets.ts), and every upgrade requires an `Origin` equal
 * to the server's own. `/ws/browser-vnc` is the live view's RFB socket, `/ws/terminal` the admin runtime shell.
 * A second listener (`ingressPort`, src/auth/ingress.ts) serves Home Assistant Ingress: identity from the Supervisor's
 * `X-Remote-User-*` headers per request, never a cookie.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { join } from "node:path";
import {
	CLOSE_UNAUTHORIZED,
	type ClientFrame,
	HEARTBEAT_INTERVAL_MS,
	type Json,
	type UserRole,
	BROWSER_VNC_PATH,
	TERMINAL_WS_PATH,
	mayChangeChatModel,
	missingModelText,
} from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { type WebSocket, WebSocketServer } from "ws";
import { REPO_ROOT } from "../config/index.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import type { NotifyService } from "../notify/index.ts";
import { getSettingsView } from "./settings-sections.ts";
import { broadcastMcpView } from "../mcp/api.ts";
import { createMcpOAuthHttp } from "../mcp/oauth-http.ts";
import {
	approvalsFor,
	ClientError,
	conversationsFor,
	dispatchClientFrame,
	frameFor,
	grantsFor,
	helloFrames,
	homeConversationId,
	MEMBER_FRAMES,
} from "./frames.ts";
import { canAccessConversation, ConversationMetaDoc } from "../harness/docs.ts";
import { VncHub } from "../browser/vnc.ts";
import { TerminalHub } from "../terminal/ws.ts";
import { Broadcaster, type Client } from "./broadcast.ts";
import { ConversationHub } from "./hub.ts";
import { watchApplets } from "../applets/api.ts";
import { SPOKEN } from "../ha/voice.ts";
import { WyomingServer } from "../ha/wyoming.ts";
import { createHttpHandler } from "./http.ts";
import { AttachmentStaging } from "./attachments.ts";
import type { Actor } from "../auth/store.ts";
import { cookieIdentity, ingressIdentity } from "./upgrade-identity.ts";
import { json } from "./static.ts";
import { HaOAuthHandler } from "../auth/ha-oauth.ts";
import { HOUSEHOLD_SECTION } from "../auth/household.ts";
import { AuthHttp, originAllowed, sessionCookie, requestIsSecure } from "../auth/http.ts";
import { IngressAuth, ingressUserId } from "../auth/ingress.ts";
import { OriginPolicy, readDeploymentOrigins } from "../auth/origins.ts";
import { WS_PROTOCOL } from "@jeffi/shared/protocol";
import { offeredTicket } from "../auth/ws-tickets.ts";
import { DataExport } from "../store/data-export.ts";
import { DataImport } from "../store/data-import.ts";
import { restartServer } from "./data-import-file.ts";
import { reportProblem } from "../diagnostics/problem.ts";

export const VERSION = "2.4.0";
const MAX_FRAME_BYTES = 1024 * 1024;
/** Quiet time after the last terminal session ends before the packages are reloaded. */
const TERMINAL_REFRESH_DEBOUNCE_MS = 500;

export interface ApiOptions {
	runtime: AgentRuntime;
	/** Directory with the built web UI; default <repo>/packages/web/dist. */
	webDist?: string;
	/** Heartbeat frame + ws ping interval (tests shorten it). */
	heartbeatMs?: number;
	/** Notifications and Web Push (src/notify): the `push_*` frames and the Notifications settings view. */
	notify?: NotifyService;
	/** The JEFFI_ORIGINS value (default: the process env). */
	originsEnv?: string;
	/** The Home Assistant Ingress listener: its port (0 = any), bind address (default: the main one) and the Supervisor's address. */
	ingressPort?: number;
	ingressBind?: string;
	ingressPeer?: string;
	/** The Wyoming listener for voice: its port (0 = any; absent: none) and the one address it answers. */
	voicePort?: number;
	voicePeer: string;
	/** After an import: restart the server (tests pass their own). */
	restart?: () => void;
}

const upgradeAuth = new WeakMap<IncomingMessage, { sessionHash: string; cookie: string; secure: boolean }>();

/** Frames answered at once, in their own async path, never behind a slow frame of the same socket: the owner's answer to a card, Stop, and unlocking the vault. */
const UNQUEUED_FRAMES: readonly string[] = ["approve", "abort", "vault_unlock"];

function isUnqueuedFrame(text: string): boolean {
	if (!UNQUEUED_FRAMES.some((type) => text.includes(`"${type}"`))) return false;
	try {
		return UNQUEUED_FRAMES.includes((JSON.parse(text) as { type?: string }).type ?? "");
	} catch {
		return false;
	}
}

export class ApiServer {
	readonly #runtime: AgentRuntime;
	readonly #auth: AuthHttp;
	readonly #webDist: string;
	readonly #http: Server;
	readonly #ingressHttp: Server | undefined;
	readonly #ingress: IngressAuth;
	readonly #ingressOptions: { port: number; bind: string | undefined };
	readonly #wyoming: WyomingServer | undefined;
	readonly #voicePort: number;
	#voiceAddress: AddressInfo | undefined;
	readonly #wss: WebSocketServer;
	readonly #vnc: VncHub;
	readonly #terminal: TerminalHub;
	readonly #clients = new Set<Client>();
	readonly #out: Broadcaster;
	readonly #origins: OriginPolicy;
	readonly #hubs = new Map<string, Promise<ConversationHub>>();
	readonly #unsubscribe: (() => void)[] = [];
	readonly #startedAt = Date.now();
	readonly #homes = new Map<number, Promise<string>>();
	readonly #attachments = new AttachmentStaging();
	#terminalRefresh: ReturnType<typeof setTimeout> | undefined;
	#modelReady = false;
	readonly #heartbeat: ReturnType<typeof setInterval>;
	readonly #notify: NotifyService | undefined;

	constructor(options: ApiOptions) {
		this.#runtime = options.runtime;
		this.#notify = options.notify;
		this.#out = new Broadcaster({ runtime: this.#runtime, clients: this.#clients, actorFor: (client) => this.#actorFor(client) });
		this.#origins = new OriginPolicy(this.#runtime.settings, readDeploymentOrigins(options.originsEnv ?? process.env.JEFFI_ORIGINS, this.#runtime.config.dataDir));
		const defaultMemberAreas = () => this.#runtime.settings.value(HOUSEHOLD_SECTION).defaultMemberAreas;
		const haOAuth = new HaOAuthHandler({ store: this.#runtime.auth, ha: this.#runtime.ha, settings: this.#runtime.settings, origins: this.#origins, supervisorToken: this.#runtime.config.supervisorToken, defaultMemberAreas });
		this.#ingress = new IngressAuth({ store: this.#runtime.auth, listHaUsers: () => this.#runtime.ha.listHaUsers(), defaultMemberAreas, haAuthAvailable: () => haOAuth.haAuthAvailable(), ...(options.ingressPeer === undefined ? {} : { peer: options.ingressPeer }) });
		this.#unsubscribe.push(this.#runtime.auth.onUserRevoked((userId) => this.#closeUser(userId)), this.#runtime.auth.onUserChanged((userId) => void this.#userChanged(userId).catch((error) => console.error("user change failed:", error))));
		this.#auth = new AuthHttp(this.#runtime.auth, {
			onSessionsEnded: () => this.#checkSessions(),
			haAuthAvailable: () => haOAuth.haAuthAvailable(),
			origins: this.#origins,
			audit: (note) => this.#runtime.guard.audit({ kind: "approval", at: Date.now(), callId: "", conversationId: "", decision: "allow_once", note }),
		});
		this.#webDist = options.webDist ?? join(REPO_ROOT, "packages", "web", "dist");
		const mcpOAuth = createMcpOAuthHttp({
			oauth: this.#runtime.mcpOAuth,
			auth: this.#auth,
			origins: this.#origins,
			redact: (text) => this.#runtime.guard.redact(text),
		});
		const handle = createHttpHandler({
			runtime: this.#runtime,
			attachments: this.#attachments,
			mayOpen: (actor, id) => this.#mayOpen(actor, id),
			notify: this.#notify,
			auth: this.#auth,
			haOAuth,
			mcpOAuth,
			origins: this.#origins,
			webDist: this.#webDist,
			version: VERSION,
			dataExport: new DataExport({ dataDir: this.#runtime.config.dataDir, appVersion: VERSION }),
			dataImport: new DataImport({ dataDir: this.#runtime.config.dataDir }),
			restart: options.restart ?? (() => void restartServer(this.#runtime.supervisor)),
			startedAt: this.#startedAt,
			broadcast: (frame) => this.#out.toAdmins(frame),
			modelReady: async () => (this.#modelReady = (await this.#runtime.modelReady()).ready),
		});
		const serve = (ingress?: IngressAuth) => createServer((req, res) => {
			handle(req, res, ingress).catch((error) => {
				console.error("http handler failed:", error);
				if (!res.headersSent) json(res, 500, { error: "internal error" });
				else res.end();
			});
		});
		this.#http = serve();
		this.#ingressHttp = options.ingressPort === undefined ? undefined : serve(this.#ingress);
		this.#ingressOptions = { port: options.ingressPort ?? 0, bind: options.ingressBind };
		const { voice } = this.#runtime;
		this.#wyoming = options.voicePort === undefined ? undefined : new WyomingServer({ peer: options.voicePeer, version: VERSION, turn: (request) => voice.turn(request), restarting: SPOKEN.restarting });
		this.#voicePort = options.voicePort ?? 0;
		// The selected subprotocol: always `jeffi.v1` (never the ticket); also when refused (the client sees 4401).
		this.#wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false) });
		this.#vnc = new VncHub({ target: (conversationId) => this.#runtime.browser.vnc(conversationId) });
		this.#terminal = new TerminalHub({ dataDir: this.#runtime.config.dataDir, onSessionEnd: () => this.#refreshAfterTerminal() });
		this.#http.on("upgrade", (req, socket, head) => this.#onUpgrade(req, socket, head, false));
		this.#ingressHttp?.on("upgrade", (req, socket, head) => this.#onUpgrade(req, socket, head, true));
		const renew = (headers: string[], req: IncomingMessage) => {
			const auth = upgradeAuth.get(req);
			if (auth !== undefined) headers.push(`Set-Cookie: ${sessionCookie(auth.cookie, auth.secure)}`);
		};
		this.#wss.on("headers", renew);
		this.#vnc.onHeaders(renew);
		this.#terminal.onHeaders(renew);
		this.#unsubscribe.push(
			this.#runtime.approvals.onChange(() => {
				const approvals = this.#runtime.approvals.list();
				const grants = this.#runtime.approvals.grants();
				this.#out.toEach((actor) => ({ type: "approvals", approvals: approvalsFor(approvals, actor) }));
				this.#out.toEach((actor) => ({ type: "grants", grants: grantsFor(grants, actor) }));
				for (const hub of this.#hubs.values()) void hub.then((h) => h.refresh()).catch((error) => console.error("conversation hub refresh failed:", error));
				this.#out.scheduleConversations();
			}),
			this.#runtime.hosts.onChange(() => this.#out.toAdmins({ type: "hosts", hosts: this.#runtime.hosts.list() })),
			watchApplets(this.#runtime.applets, (frame) => this.#out.toEach(() => frame)),
			this.#runtime.brain.quarantine.onChange(() => this.#out.toAdmins({ type: "memory_review", items: this.#runtime.brain.quarantine.list() })),
			this.#runtime.brain.memory.onChange(() => this.#out.toAdmins({ type: "memory_changed", revision: this.#runtime.brain.memory.revision(), counts: this.#runtime.brain.memory.counts() })),
			this.#runtime.brain.mcp.onChange(() => {
				this.#out.toAdmins({ type: "mcp", servers: this.#runtime.brain.mcp.list() });
				broadcastMcpView(this.#runtime, (frame) => this.#out.toAdmins(frame));
				this.#out.mcpOAuth();
				void getSettingsView({ runtime: this.#runtime, notify: this.#notify }, "search")
					.then((view) => this.#out.toAdmins({ type: "settings_view", view }))
					.catch((error) => console.error("settings view refresh failed:", error));
			}),
			this.#runtime.onMcpOAuthChange((userId) => {
				this.#out.mcpOAuth(userId);
				broadcastMcpView(this.#runtime, (frame) => this.#out.toAdmins(frame));
			}),
			this.#runtime.appletsMqtt.onStateChange(() => {
				void getSettingsView({ runtime: this.#runtime, notify: this.#notify }, "mqtt")
					.then((view) => this.#out.toAdmins({ type: "settings_view", view }))
					.catch((error) => console.error("settings view refresh failed:", error));
			}),
			this.#runtime.vaultRuntime.onChange(() => this.#out.toAdmins({ type: "vault", vault: this.#runtime.vaultRuntime.status() })),
			this.#runtime.vaultRuntime.onSettingsChange(() => {
				void getSettingsView({ runtime: this.#runtime, notify: this.#notify }, "vault")
					.then((view) => this.#out.toAdmins({ type: "settings_view", view }))
					.catch((error) => console.error("settings view refresh failed:", error));
			}),
			// A runbook the agent saved: open Settings pages see it as after a save there.
			this.#runtime.brain.skills.onSave(() => {
				void getSettingsView({ runtime: this.#runtime, notify: this.#notify }, "runbooks")
					.then((view) => this.#out.toAdmins({ type: "settings_view", view }))
					.catch((error) => console.error("settings view refresh failed:", error));
			}),
			this.#runtime.browser.onChange(() => this.#out.toAdmins({ type: "browser", browser: this.#runtime.browser.status() })),
			// The `general` view lists the settings that cannot be read.
			this.#runtime.settings.onUnreadable(() => {
				void getSettingsView({ runtime: this.#runtime, notify: this.#notify }, "general")
					.then((view) => this.#out.toAdmins({ type: "settings_view", view }))
					.catch((error) => console.error("settings view refresh failed:", error));
			}),
			this.#runtime.modelSetup.onChange(() => {
				void this.#runtime.modelSetup.chatModels()
					.then((chatModels) => this.#out.toEach(() => ({ type: "chat_models", chatModels })))
					.catch((error) => console.error("chat models refresh failed:", error));
			}),
		);
		const observation = this.#runtime.harness.observeCommits({
			advance: (publication) => {
				if (publication.changes.length > 0) this.#out.scheduleConversations();
			},
			end: () => undefined,
		});
		this.#unsubscribe.push(() => observation.detach());
		this.#heartbeat = setInterval(() => this.#beat(), options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS);
		this.#heartbeat.unref();
	}

	/**
	 * A WebSocket upgrade on `/ws`, `/ws/browser-vnc` or `/ws/terminal`. On :7420 the person is the session cookie's or a
	 * ticket's; on the Ingress listener the Supervisor's identity headers (or an Ingress ticket) - never a cookie.
	 */
	async #onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, ingress: boolean): Promise<void> {
		const url = new URL(req.url ?? "/", "http://localhost");
		const vnc = url.pathname === BROWSER_VNC_PATH;
		const terminal = url.pathname === TERMINAL_WS_PATH;
		const refuse = (line: string) => {
			socket.write(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`);
			socket.destroy();
		};
		if (url.pathname !== "/ws" && !vnc && !terminal) return refuse("404 Not Found");
		const wss = vnc ? this.#vnc.wss : this.#wss;
		// Another site's page must never drive the agent with the person's identity: Origin must be the server's own.
		const originOk = ingress ? this.#ingress.peerAllowed(req) && this.#ingress.originAllowed(req, false) : originAllowed(req, false, this.#origins);
		if (!originOk) return refuse("403 Forbidden");
		const ticket = offeredTicket(req.headers["sec-websocket-protocol"]);
		const found = ingress ? await ingressIdentity(this.#ingress, req, ticket) : cookieIdentity(this.#auth, req, ticket);
		if (found === "refused") return refuse("403 Forbidden");
		if (found === undefined) {
			// Browsers cannot see a 401 on a failed upgrade (only 1006): upgrade, send nothing, close with a code the client acts on.
			wss.handleUpgrade(req, socket, head, (ws) => {
				ws.on("error", () => undefined);
				ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
			});
			return;
		}
		const { sessionHash, actor } = found;
		// The runtime shell and the live browser are admin tools: a member's login never opens them.
		if ((terminal || vnc) && actor.role !== "admin") return wss.handleUpgrade(req, socket, head, (ws) => {
			ws.on("error", () => undefined);
			ws.close(CLOSE_UNAUTHORIZED, "admin access required");
		});
		if (found.cookie !== undefined) upgradeAuth.set(req, { sessionHash, cookie: found.cookie, secure: requestIsSecure(req, this.#origins) });
		if (terminal) this.#terminal.handleUpgrade(req, socket, head, sessionHash, url);
		else if (vnc) this.#vnc.handleUpgrade(req, socket, head, sessionHash, actor.userId, url);
		else wss.handleUpgrade(req, socket, head, (ws) => this.#onConnection(ws, sessionHash, actor.userId));
	}

	/** Whether the login behind a socket still stands: a session cookie's hash, or an Ingress person who is still enabled. */
	#sessionLive(sessionHash: string): boolean {
		const ingressUser = ingressUserId(sessionHash);
		return ingressUser === undefined ? this.#auth.store.sessionByHash(sessionHash) !== undefined : this.#auth.store.actor(ingressUser) !== undefined;
	}

	/** A person was disabled or demoted: close every socket they hold (cookie or Ingress). */
	#closeUser(userId: number): void {
		for (const client of [...this.#clients, ...this.#vnc.clients]) if (client.userId === userId) client.socket.close(CLOSE_UNAUTHORIZED, "session ended");
		this.#auth.tickets.dropEnded((hash) => this.#auth.store.sessionByHash(hash) !== undefined);
		this.#terminal.dropInvalidSessions((hash) => ingressUserId(hash) !== userId && this.#terminalSessionLive(hash));
	}

	/** A person's role or areas changed: their sockets drop the chats they may no longer open (a shared chat once their areas narrow) and get the conversations they may now see. */
	async #userChanged(userId: number): Promise<void> {
		const clients = [...this.#clients].filter((c) => c.userId === userId);
		const list = await this.#runtime.listConversations();
		for (const client of clients) {
			const actor = this.#actorFor(client);
			if (actor === undefined) continue;
			for (const id of [...client.subscriptions]) {
				if (await this.#mayOpen(actor, Number(id))) continue;
				client.subscriptions.delete(id);
				await this.#leave(client, id);
			}
			client.send({ type: "conversations", conversations: conversationsFor(list, actor) });
			// What this person sees of the applets follows their role and rooms.
			client.send({ type: "applets_changed" });
		}
	}

	/** A terminal's login stands only while its person is still an enabled admin (an Ingress person's role is read live). */
	#terminalSessionLive(sessionHash: string): boolean {
		const ingressUser = ingressUserId(sessionHash);
		return ingressUser === undefined ? this.#sessionLive(sessionHash) : this.#auth.store.actor(ingressUser)?.role === "admin";
	}

	/** Close (CLOSE_UNAUTHORIZED) every socket whose session ended: logout, expiry, password change, reset-admin. */
	#checkSessions(): void {
		this.#terminal.dropInvalidSessions((hash) => this.#terminalSessionLive(hash));
		for (const client of [...this.#clients, ...this.#vnc.clients]) {
			if (!this.#sessionLive(client.sessionHash)) client.socket.close(CLOSE_UNAUTHORIZED, "session ended");
		}
	}

	/** One heartbeat: drop sockets that did not answer the last ping or whose session ended, ping the rest, and send the server clock. */
	#beat(): void {
		const serverTime = Date.now();
		this.#checkSessions();
		this.#terminal.ping();
		for (const client of [...this.#clients, ...this.#vnc.clients]) {
			if (!client.alive) {
				client.socket.terminate();
				continue;
			}
			client.alive = false;
			try {
				client.socket.ping();
			} catch {
				/* close follows */
			}
			if ("send" in client) client.send({ type: "heartbeat", serverTime });
		}
	}

	async listen(port: number, host: string): Promise<AddressInfo> {
		this.#modelReady = (await this.#runtime.modelReady()).ready;
		await this.#out.primeConversations();
		await listenOnce(this.#http, port, host);
		if (this.#ingressHttp !== undefined) await listenOnce(this.#ingressHttp, this.#ingressOptions.port, this.#ingressOptions.bind ?? host);
		if (this.#wyoming !== undefined) {
			this.#voiceAddress = await this.#wyoming.listen(this.#voicePort, host);
			this.#unsubscribe.push(this.#runtime.voice.announce(this.#voiceAddress.port));
		}
		return this.#http.address() as AddressInfo;
	}

	/** The Ingress listener's address (undefined without one). */
	ingressAddress(): AddressInfo | undefined {
		return this.#ingressHttp?.address() as AddressInfo | undefined;
	}

	/** The voice listener's address (undefined without one). */
	voiceAddress(): AddressInfo | undefined {
		return this.#voiceAddress;
	}

	async close(): Promise<void> {
		await this.#wyoming?.close();
		clearInterval(this.#heartbeat);
		for (const off of this.#unsubscribe) off();
		this.#out.stop();
		clearTimeout(this.#terminalRefresh);
		for (const client of [...this.#clients, ...this.#vnc.clients]) client.socket.close(1001, "server shutting down");
		this.#clients.clear();
		for (const hub of this.#hubs.values()) await hub.then((h) => h.stop()).catch((error) => console.error("conversation hub stop failed:", error));
		this.#hubs.clear();
		await this.#terminal.close();
		const force = setTimeout(() => { for (const ws of [...this.#wss.clients, ...this.#vnc.sockets()]) ws.terminate(); }, 300);
		force.unref();
		await Promise.all([new Promise<void>((d) => this.#wss.close(() => d())), this.#vnc.close()]);
		clearTimeout(force);
		for (const server of [this.#http, this.#ingressHttp]) {
			if (server === undefined) continue;
			await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
		}
		this.#origins.close();
	}

	/**
	 * A terminal session ended: an `npm i` or a CLI login in the shell may have changed the installed packages or the
	 * model setup, so reload them and refresh the views that show them. Trailing-edge debounced (a burst of closes is one
	 * reload, started a moment after the last), and the reload itself is async: a close never blocks the event loop.
	 * Errors leave the views on their last content.
	 */
	#refreshAfterTerminal(): void {
		clearTimeout(this.#terminalRefresh);
		this.#terminalRefresh = setTimeout(() => {
			this.#terminalRefresh = undefined;
			void this.#runtime.packages.reload().then(async () => {
				this.#out.toAdmins({ type: "settings_view", view: await getSettingsView({ runtime: this.#runtime, notify: this.#notify }, "packages") });
				this.#out.toAdmins({ type: "models", models: await this.#runtime.modelSetup.view() });
			}).catch((error) => console.error("refresh after terminal failed:", error));
		}, TERMINAL_REFRESH_DEBOUNCE_MS);
		this.#terminalRefresh.unref();
	}

	// ------------------------------------------------------------------ WebSocket

	#onConnection(socket: WebSocket, sessionHash: string, userId: number): void {
		const client: Client = {
			socket,
			userId,
			subscriptions: new Set(),
			alive: true,
			sessionHash,
			send: (frame) => {
				if (socket.readyState !== socket.OPEN) return;
				if (frame.type !== "snapshot" && frame.type !== "live") return void socket.send(JSON.stringify(frame));
				// Per person; an account that ended meanwhile gets nothing of a (possibly shared) conversation.
				const actor = this.#actorFor(client);
				if (actor !== undefined) socket.send(JSON.stringify(frameFor(frame, actor)));
			},
		};
		this.#clients.add(client);
		socket.on("pong", () => {
			client.alive = true;
		});
		socket.on("close", () => {
			this.#clients.delete(client);
			for (const id of client.subscriptions) void this.#leave(client, id);
		});
		socket.on("error", () => undefined);
		let queue = Promise.resolve();
		socket.on("message", (data, isBinary) => {
			client.alive = true;
			if (isBinary) return;
			const text = data.toString();
			// An answer, a Stop or an unlock never waits behind other frames of its socket (a slow frame must not hold it back).
			if (isUnqueuedFrame(text)) return void this.#onFrame(client, text).catch((error) => console.error("frame handler failed:", error));
			queue = queue.then(() => this.#onFrame(client, text)).catch((error) => console.error("frame handler failed:", error));
		});
		void this.#hello(client).catch((error) => console.error("hello failed:", error));
	}

	async #hello(client: Client): Promise<void> {
		const actor = this.#actorFor(client);
		if (actor === undefined) return;
		const model = await this.#runtime.modelReady();
		this.#modelReady = model.ready;
		const rootConversationId = await homeConversationId(this.#runtime, actor, this.#homes);
		if (actor.role !== "admin") this.#out.scheduleConversations(0);
		for (const frame of await helloFrames(this.#runtime, actor, { rootConversationId, modelReady: model.ready, version: VERSION })) client.send(frame);
		client.send({ type: "chat_models", chatModels: await this.#runtime.modelSetup.chatModels() });
	}

	/** The live account behind a socket (undefined once disabled or deleted). */
	#actorFor(client: Client): Actor | undefined {
		return this.#auth.store.actor(client.userId);
	}

	#approvalActor(client: Client): { userId: number; role: UserRole } {
		return { userId: client.userId, role: this.#actorFor(client)?.role ?? "restricted" };
	}

	async #onFrame(client: Client, text: string): Promise<void> {
		let frame: ClientFrame;
		try {
			frame = JSON.parse(text) as ClientFrame;
		} catch {
			return;
		}
		if (frame === null || typeof frame !== "object" || typeof frame.type !== "string") return;
		const actor = this.#actorFor(client);
		if (actor === undefined) return void client.socket.close(CLOSE_UNAUTHORIZED, "session ended");
		const reqId = typeof frame.reqId === "string" ? frame.reqId : undefined;
		const ack = (result: { ok: true; data?: Json } | { ok: false; error: string }) => {
			if (reqId === undefined) {
				if (!result.ok) reportProblem("warn", "frame_failed", { name: frame.type }, `frame ${frame.type} failed: ${result.error}`);
				return;
			}
			client.send(result.ok ? { type: "ack", reqId, ok: true, ...(result.data === undefined ? {} : { data: result.data }) } : { type: "ack", reqId, ok: false, error: result.error });
		};
		try {
			if (actor.role !== "admin" && !MEMBER_FRAMES.has(frame.type)) throw new ClientError("admin access required");
			const data = await this.#dispatch(client, frame);
			ack({ ok: true, ...(data === undefined ? {} : { data }) });
		} catch (error) {
			ack({ ok: false, error: error instanceof ClientError ? error.message : `${(error as Error).name}: ${(error as Error).message}` });
		}
	}

	async #dispatch(client: Client, frame: ClientFrame): Promise<Json | undefined> {
		if (frame.type === "subscribe") {
			const id = String((await this.#conversation(client, frame.conversationId)).id);
			if (client.subscriptions.has(id)) {
				const hub = await this.#hub(id);
				client.send(hub.snapshot());
				return undefined;
			}
			client.subscriptions.add(id);
			const hub = await this.#hub(id);
			hub.add(client);
			return undefined;
		}
		if (frame.type === "unsubscribe") {
			const id = String(frame.conversationId);
			client.subscriptions.delete(id);
			await this.#leave(client, id);
			return undefined;
		}
		return dispatchClientFrame(
			{
				runtime: this.#runtime,
				notify: this.#notify,
				broadcast: (f) => this.#out.toAdmins(f),
				send: (f) => client.send(f),
				refreshModelReady: async () => {
					this.#modelReady = (await this.#runtime.modelReady()).ready;
				},
				actor: () => this.#actorFor(client),
				attachments: this.#attachments,
				approvalActor: () => this.#approvalActor(client),
				ensureModelReady: (conversation) => this.#ensureModelReady(client, conversation.id as number),
				conversation: (id) => this.#conversation(client, id),
				callsFor: async (id) => (this.#hubs.has(id) ? (await this.#hub(id)).calls : undefined),
				scheduleConversations: (delay) => this.#out.scheduleConversations(delay),
				releaseDeleted: async (ids) => {
					for (const id of ids) {
						const pending = this.#hubs.get(id);
						this.#hubs.delete(id);
						await (await pending?.catch(() => undefined))?.stop();
						for (const c of this.#clients) c.subscriptions.delete(id);
					}
				},
				evictUnauthorized: (id) => this.#evictUnauthorized(id),
			},
			frame,
		);
	}

	// ------------------------------------------------------------------ helpers

	/** A chat with its own model needs that one; the others need the default. */
	async #ensureModelReady(client: Client, id: number): Promise<void> {
		const meta = await this.#runtime.harness.snapshot(ConversationMetaDoc, id as ConversationId, BACKGROUND_CONTEXT);
		if (meta?.ownModel !== undefined) {
			if (await this.#runtime.modelSetup.available(meta.ownModel)) return;
			throw new ClientError(`no_model: ${missingModelText(meta.ownModel.name, mayChangeChatModel(meta, this.#approvalActor(client)))}`);
		}
		if (!this.#modelReady && !(this.#modelReady = (await this.#runtime.modelReady()).ready)) throw new ClientError("no_model");
	}

	/** The conversation a socket names, or "unknown conversation" when its person may not open it (never revealing it exists). */
	async #conversation(client: Client, id: unknown) {
		const actor = this.#actorFor(client);
		const conversation = actor === undefined ? undefined : await this.#runtime.conversation(String(id));
		if (conversation === undefined || !(await this.#mayOpen(actor!, conversation.id as number))) throw new ClientError(`unknown conversation ${String(id)}`);
		return conversation;
	}

	async #mayOpen(actor: Actor, id: number): Promise<boolean> {
		if (actor.role === "admin") return true;
		return canAccessConversation(await this.#runtime.harness.snapshot(ConversationMetaDoc, id as ConversationId, BACKGROUND_CONTEXT), actor);
	}

	/** After a chat went from household to private (or its owner changed): drop every subscriber who may no longer open it. */
	async #evictUnauthorized(id: string): Promise<void> {
		for (const client of this.#clients) {
			const actor = this.#actorFor(client);
			if (!client.subscriptions.has(id) || (actor !== undefined && (await this.#mayOpen(actor, Number(id))))) continue;
			client.subscriptions.delete(id);
			await this.#leave(client, id);
		}
	}

	#hub(id: string): Promise<ConversationHub> {
		let hub = this.#hubs.get(id);
		if (hub === undefined) {
			hub = (async () => {
				const conversation = await this.#runtime.conversation(id);
				if (conversation === undefined) throw new ClientError(`unknown conversation ${id}`);
				const created = new ConversationHub(this.#runtime, conversation);
				await created.start();
				return created;
			})();
			this.#hubs.set(id, hub);
			hub.catch(() => this.#hubs.delete(id));
		}
		return hub;
	}

	async #leave(client: Client, id: string): Promise<void> {
		const pending = this.#hubs.get(id);
		if (pending === undefined) return;
		const hub = await pending.catch(() => undefined);
		if (hub === undefined) return;
		hub.remove(client);
		if (hub.size === 0 && this.#hubs.get(id) === pending) {
			this.#hubs.delete(id);
			await hub.stop();
		}
	}
}

function listenOnce(server: Server, port: number, host: string): Promise<void> {
	return new Promise((resolveListen, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			resolveListen();
		});
	});
}
