/**
 * Mock Settings → MCP servers and Connected services for `dev:mock`: servers added in the UI (a command, a URL, a package
 * source that installs through its phases, or OAuth), a test that explains itself, and the signed-in person's own OAuth
 * list. Signing in leaves the page and comes back to the app root with `mcp_signed_in=<server>` (the mock lives in the page,
 * so the marker is how the next load knows the sign-in worked); a pasted `http://127.0.0.1/callback?code=…` completes it too.
 */
import type {
	ClientFrame,
	Json,
	McpClientFrame,
	McpConnectedService,
	McpInstallPhase,
	McpOAuthConfigView,
	McpSecretField,
	McpServerDraft,
	McpServerFrame,
	McpServerInfo,
	McpServerView,
	McpToolView,
	McpTrustMode,
	McpView,
	ServerFrame,
} from "@jeffi/shared/protocol";
import { MCP_FRAME_TYPES } from "@jeffi/shared/protocol";

const TOOLS: readonly McpToolView[] = [
	{ name: "search", registered: "mcp__cmdb__search", description: "Find devices", readOnlyHint: true, suggested: "read" },
	{ name: "get_device", registered: "mcp__cmdb__get_device", description: "One device", readOnlyHint: true, suggested: "read" },
	{ name: "update_device", registered: "mcp__cmdb__update_device", description: "Change a device", suggested: "write" },
	{ name: "delete_device", registered: "mcp__cmdb__delete_device", description: "Remove a device", destructiveHint: true, suggested: "destructive" },
];

const tool = (server: string, name: string, description: string, readOnly = true): McpToolView => ({ name, registered: `mcp__${server}__${name}`, description, ...(readOnly ? { readOnlyHint: true } : {}), suggested: readOnly ? "read" : "write" });
const toolsOf = (server: McpServerView): McpToolView[] => {
	if (server.status !== "connected") return [];
	if (server.name === "notion") return [tool("notion", "search", "Search pages"), tool("notion", "create_page", "Create a page", false)];
	if (server.name === "weather") return [tool("weather", "forecast", "Forecast for a place")];
	return [...TOOLS];
};

/** The class the server's trust gives a tool when no Policy row does (mirrors the real server: hints, or all but destructive). */
function viaTrust(trust: McpTrustMode, t: McpToolView): McpToolView {
	const read = trust === "readonly-all" ? t.destructiveHint !== true : trust === "readonly-hints" && t.readOnlyHint === true;
	return read ? { ...t, policyClass: "read", policySource: "server" } : t;
}

const PHASES: readonly McpInstallPhase[] = ["queued", "downloading", "installing", "verifying"];
const base = (name: string): McpServerView => ({ name, origin: "ui", transport: "http", headers: [], env: [], enabled: true, trust: "ask", status: "connected", tools: [], instructions: false });
/** Fields the server may add that the shared types do not name yet (the editor reads them defensively). */
const EXTRAS = { suggestedEnv: ["WEATHER_API_KEY", "WEATHER_UNITS", "HTTP_PROXY"] };

/** The three OAuth servers the mock starts with: one to sign in to, one signed in, one whose sign-in lapsed and completes by pasting. */
const SEED: McpServerView[] = [
	{ ...base("cmdb"), url: "https://cmdb.example/mcp" },
	{ ...base("linear"), url: "https://mcp.linear.example/mcp", auth: "oauth", oauth: { clientSecretSet: false }, status: "needs_auth" },
	{ ...base("notion"), url: "https://mcp.notion.example/mcp", auth: "oauth", oauth: { clientId: "notion-client", clientSecretSet: true, scope: "read write" } },
	{ ...base("sentry"), url: "https://mcp.sentry.example/mcp", auth: "oauth", oauth: { clientSecretSet: false }, status: "needs_auth" },
	{
		...base("weather"),
		transport: "stdio",
		command: "/data/mcp/installed/weather/node_modules/.bin/weather-mcp",
		args: [],
		env: [{ name: "WEATHER_API_KEY", set: true }],
		source: { source: "npm:@acme/weather-mcp@1.2.0", bin: "weather-mcp" },
		installed: { source: "npm:@acme/weather-mcp@1.2.0", version: "1.2.0", bin: "weather-mcp", installedAt: Date.now() - 86_400_000, ...EXTRAS },
	},
];

const SIGN_IN: Record<string, McpConnectedService["signIn"]> = { sentry: "paste" };

/** A record of new values (string sets, null removes) applied to the stored names; values themselves are never kept. */
function mergeNames(old: readonly McpSecretField[], record: Record<string, string | null> | undefined): McpSecretField[] {
	const out = new Map(old.map((f) => [f.name, f.set]));
	for (const [name, value] of Object.entries(record ?? {})) {
		if (value === null) out.delete(name);
		else if (value !== "") out.set(name, true);
	}
	return [...out].map(([name, set]) => ({ name, set }));
}

export class MockMcp {
	#servers: McpServerView[] = SEED.map((s) => ({ ...s }));
	/** The servers this person is signed in to; `expired` ones lapsed. */
	#signedIn = new Set<string>(["notion"]);
	readonly #expired = new Set<string>(["sentry"]);
	readonly #phaseMs: number;

	constructor(options: { phaseMs?: number; signedIn?: readonly string[] } = {}) {
		this.#phaseMs = options.phaseMs ?? 1800;
		// Landing back from a sign-in: the page was reloaded with the marker.
		const marker = typeof location === "undefined" ? [] : new URLSearchParams(location.search).getAll("mcp_signed_in");
		for (const server of [...marker, ...(options.signedIn ?? [])]) this.#grant(server);
		if (marker.length > 0 && typeof history !== "undefined") {
			const params = new URLSearchParams(location.search);
			params.delete("mcp_signed_in");
			history.replaceState(null, "", `${location.pathname}${params.size > 0 ? `?${params}` : ""}${location.hash}`);
		}
	}

	static handles(frame: ClientFrame): boolean {
		return MCP_FRAME_TYPES.has(frame.type);
	}

	/** Frames sent after `hello`: the server list the sidebar and nav show, and this person's connected services. */
	helloFrames(): ServerFrame[] {
		return [{ type: "mcp", servers: this.summary() }, this.#oauthFrame()];
	}

	summary(): McpServerInfo[] {
		return this.view().servers.map((s) => ({
			name: s.name,
			transport: s.transport,
			status: s.status,
			tools: s.tools.length,
			...(s.lastError ? { lastError: s.lastError } : {}),
		}));
	}

	view(): McpView {
		return { servers: this.#servers.map((s) => ({ ...s, status: this.#status(s), tools: toolsOf({ ...s, status: this.#status(s) }).map((t) => viaTrust(s.trust ?? "ask", t)) })) };
	}

	#status(s: McpServerView): McpServerView["status"] {
		if (!s.enabled) return "disabled";
		if (s.auth === "oauth") return this.#signedIn.has(s.name) && !this.#expired.has(s.name) ? "connected" : "needs_auth";
		return s.status === "needs_auth" ? "connected" : s.status;
	}

	#oauthFrame(): McpServerFrame {
		const services = this.#servers
			.filter((s) => s.enabled && s.auth === "oauth")
			.map((s): McpConnectedService => {
				const lapsed = this.#expired.has(s.name);
				const on = this.#signedIn.has(s.name);
				return { server: s.name, url: s.url ?? "", status: lapsed ? "expired" : on ? "signed_in" : "needs_sign_in", signIn: SIGN_IN[s.name] ?? "callback", ...(on && !lapsed ? { expiresAt: Date.now() + 3_600_000 } : {}) };
			});
		return { type: "mcp_oauth", services };
	}

	#grant(server: string): void {
		this.#signedIn.add(server);
		this.#expired.delete(server);
	}

	#publish(broadcast: (f: ServerFrame) => void): void {
		broadcast({ type: "mcp", servers: this.summary() });
		broadcast({ type: "mcp_view", view: this.view() });
		broadcast(this.#oauthFrame());
	}

	/** Install a package source: the phases show in `mcp_view`, then the server is saved (or the install fails). */
	#install(draft: McpServerDraft, old: McpServerView | undefined, broadcast: (f: ServerFrame) => void, ack: () => void, nack: (error: string) => void): void {
		const source = draft.source!.source;
		const put = (server: McpServerView) => {
			const at = old?.name ?? server.name;
			this.#servers = this.#servers.some((s) => s.name === at) ? this.#servers.map((s) => (s.name === at ? server : s)) : [...this.#servers, server];
		};
		const next = (phase: McpInstallPhase | undefined, extra: Partial<McpServerView> = {}) => {
			put({ ...this.#fromDraft(draft, old), status: "connecting", ...(phase ? { installPhase: phase } : {}), ...extra });
			this.#publish(broadcast);
		};
		const step = (i: number) => {
			if (i < PHASES.length) {
				next(PHASES[i]);
				return void setTimeout(() => step(i + 1), this.#phaseMs);
			}
			if (/fail/.test(source)) {
				this.#servers = old ? this.#servers.map((s) => (s.name === old.name ? old : s)) : this.#servers.filter((s) => s.name !== draft.name);
				this.#publish(broadcast);
				return void nack(`Could not install ${source}: npm error 404 Not Found`);
			}
			const version = /@(\d[^@]*)$/.exec(source)?.[1] ?? "1.0.0";
			const bin = draft.source?.bin ?? draft.command ?? draft.name;
			put({ ...this.#fromDraft(draft, old), status: "connected", command: `/data/mcp/installed/${draft.name}/bin/${bin}`, args: [], installed: { source, version, bin, installedAt: Date.now(), ...EXTRAS } });
			this.#publish(broadcast);
			ack();
		};
		step(0);
	}

	#fromDraft(d: McpServerDraft, old: McpServerView | undefined): McpServerView {
		const oauth: McpOAuthConfigView | undefined =
			d.auth === "oauth"
				? {
						...(d.oauth?.clientId === null ? {} : d.oauth?.clientId !== undefined ? { clientId: d.oauth.clientId } : old?.oauth?.clientId ? { clientId: old.oauth.clientId } : {}),
						clientSecretSet: d.oauth?.clientSecret === null ? false : typeof d.oauth?.clientSecret === "string" ? true : old?.oauth?.clientSecretSet === true,
						...(d.oauth?.scope === null ? {} : d.oauth?.scope !== undefined ? { scope: d.oauth.scope } : old?.oauth?.scope ? { scope: old.oauth.scope } : {}),
						...(d.oauth?.authServerMetadataUrl === null ? {} : d.oauth?.authServerMetadataUrl !== undefined ? { authServerMetadataUrl: d.oauth.authServerMetadataUrl } : old?.oauth?.authServerMetadataUrl ? { authServerMetadataUrl: old.oauth.authServerMetadataUrl } : {}),
					}
				: undefined;
		return {
			...base(d.name),
			transport: d.transport,
			...((d.url ?? old?.url) !== undefined ? { url: d.url ?? old?.url } : {}),
			...((d.command ?? old?.command) !== undefined ? { command: d.command ?? old?.command } : {}),
			...((d.args ?? old?.args) !== undefined ? { args: d.args ?? old?.args } : {}),
			headers: mergeNames(old?.headers ?? [], d.headers),
			env: mergeNames(old?.env ?? [], d.env),
			enabled: d.enabled ?? true,
			trust: d.trust ?? old?.trust ?? "ask",
			...(d.auth !== undefined ? { auth: d.auth } : old?.auth ? { auth: old.auth } : {}),
			...(oauth ? { oauth } : {}),
			...(d.source ? { source: d.source } : old?.source ? { source: old.source } : {}),
			...(old?.installed ? { installed: old.installed } : {}),
			...(old?.household && d.auth !== "oauth" ? { household: true } : {}),
		};
	}

	#test(f: Extract<McpClientFrame, { type: "mcp_test" }>): Json {
		const draft = f.draft;
		const server = f.name === undefined ? undefined : this.#servers.find((s) => s.name === f.name);
		const url = draft?.url ?? server?.url ?? "";
		const auth = draft?.auth ?? server?.auth;
		if (auth === "oauth" && !(server && this.#signedIn.has(server.name))) return { ok: false, error: "Nobody has signed in to this server yet.", tools: [] };
		if (/oauth/.test(url) && auth !== "oauth") return { ok: false, error: "401 Unauthorized: this server wants OAuth sign-in.", authError: "oauth", tools: [] };
		if (/locked/.test(url)) return { ok: false, error: "401 Unauthorized: the token was rejected.", authError: "credentials", tools: [] };
		return { ok: true, serverName: draft?.name ?? server?.name ?? "mock", instructions: "Search devices before changing one.", tools: TOOLS.map((t) => viaTrust("ask", t)) } as unknown as Json;
	}

	receive(frame: ClientFrame, ack: (data?: Json) => void, nack: (error: string) => void, broadcast: (frame: ServerFrame) => void): void {
		const f = frame as McpClientFrame;
		if (f.type === "mcp_save") {
			const d = f.draft;
			const old = this.#servers.find((s) => s.name === (d.previousName ?? d.name));
			if (!old && this.#servers.some((s) => s.name === d.name)) return void nack(`There is already an MCP server named ${d.name}`);
			if (d.source && (!old?.installed || d.reinstall || old.source?.source !== d.source.source)) return this.#install(d, old, broadcast, () => ack(), nack);
			const next = this.#fromDraft(d, old);
			this.#servers = old ? this.#servers.map((s) => (s === old ? next : s)) : [...this.#servers, next];
			if (old && old.name !== next.name) this.#signedIn.delete(old.name);
			return this.#done(broadcast, ack);
		}
		if (f.type === "mcp_remove") {
			this.#servers = this.#servers.filter((s) => s.name !== f.name);
			this.#signedIn.delete(f.name);
		} else if (f.type === "mcp_enable") this.#servers = this.#servers.map((s) => (s.name === f.name ? { ...s, [f.for ?? "enabled"]: f.enabled } : s));
		else if (f.type === "mcp_trust") this.#servers = this.#servers.map((s) => (s.name === f.name ? { ...s, trust: f.trust } : s));
		else if (f.type === "mcp_test") return void ack(this.#test(f));
		else if (f.type === "mcp_signin") {
			const server = this.#servers.find((s) => s.name === f.server && s.auth === "oauth");
			if (!server) return void nack(`${f.server} does not use OAuth`);
			if (f.redirectUrl === undefined) {
				const params = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
				params.set("mcp_signed_in", server.name);
				return void ack({ signedIn: false, startPath: `/?${params}` });
			}
			if (!/^http:\/\/127\.0\.0\.1(:\d+)?\/callback\?(?=.*\bcode=)/.test(f.redirectUrl.trim())) return void nack("That is not the address the sign-in ended on (it starts with http://127.0.0.1/callback and has code=…)");
			this.#grant(server.name);
			this.#publish(broadcast);
			return void ack({ signedIn: true });
		} else if (f.type === "mcp_signout") {
			this.#signedIn.delete(f.server);
			this.#expired.delete(f.server);
		}
		this.#done(broadcast, ack);
	}

	#done(broadcast: (frame: ServerFrame) => void, ack: (data?: Json) => void): void {
		this.#publish(broadcast);
		ack();
	}
}
