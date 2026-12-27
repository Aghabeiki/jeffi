/**
 * MCP servers (Settings → MCP servers) as tools `mcp__<server>__<tool>`, one registry extension per server.
 *
 * - stdio servers run on the daemon (StdioTransport) or, with `host:`, on an inventory host through pi-env's
 *   openProcess (PipeTransport); HTTP servers use Streamable HTTP. A local server never inherits the daemon's environment
 *   (src/mcp/child-env.ts: an allowlist, its own HOME and cache directory, the values the owner stored for it).
 * - A server can be installed from a package source (src/mcp/installer.ts, `installer`); a missing install fails it
 *   without retries ("not installed on disk").
 * - An HTTP server whose `auth` is `oauth` has no connection of its own: its tools are listed through the first person who
 *   signs in (`refreshOAuthTools`) and remembered (`cacheTools`), and every call runs on the caller's connection from the
 *   injected `oauth` (src/mcp/oauth-tools.ts), never anybody else's.
 * - `upsertBuiltin` adds servers Jeffi runs itself (Web access): hidden from `list()`, eager (never behind tool_search),
 *   with the tools of `excludeTools` left out.
 * - A server's extension is installed when it connects and replaced when it reconnects; tool names stay stable, so
 *   tools a conversation loaded through `tool_search` keep working. While a server reconnects its tools stay
 *   installed and fail with a clear error, so the prompt does not churn.
 * - Lost connections reconnect with exponential backoff (1 s doubling to 60 s). A configuration problem (a missing
 *   environment variable) fails the server without retrying.
 * - When the server's own tools plus all MCP tools exceed `toolSearchAbove`, MCP tools are `deferred` and the `tool_search`
 *   tool is installed, so the model loads the ones it needs.
 * - Results are untrusted data: their text is fenced (guard/untrusted.ts). Calls are not replay-safe (an MCP tool's
 *   effects are unknown): after a crash the model gets `interrupted`.
 * - The guard classes them by the policy's tools table (Settings → Policy → Tools); an unlabelled MCP tool is
 *   `unknown` and asks. A `read` label also lets the tool run unattended, and the server may send its arguments anywhere
 *   (src/tools/labels.ts). A tool its server marks destructive is never treated as milder (`floor`).
 */
import type { CommandClass, McpServerInfo } from "@jeffi/shared/protocol";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, type Extension, type Registry, type ToolRegistration } from "@earendil-works/pi-durable";
import { createMcpToolName, McpClient, type Tool as McpTool } from "@earendil-works/pi-mcp";
import type { HostManager } from "../hosts/manager.ts";
import type { Diagnostics } from "../diagnostics/index.ts";
import { removeMcpConfigDir, renameMcpConfigDir } from "./child-env.ts";
import { consistentHints, type McpConfig, McpConfigError, type McpOAuthClients, type McpServerSpec, WEB_ACCESS_SERVER } from "./config.ts";
import { describeMcpError } from "./errors.ts";
import type { CommandRunner } from "./fetch.ts";
import { McpInstaller } from "./installer.ts";
import { isSignInRequired, type OAuthTarget, oauthTarget } from "./oauth-tools.ts";
import { outputReadExtension, pruneMcpOutputs } from "./outputs.ts";
import { adaptTool } from "./tool-adapter.ts";
import { createTransport, type TransportDeps } from "./transport.ts";

export const MCP_EXTENSION_PREFIX = "mcp:";

type McpOrigin = "fixed" | "ui" | "builtin";

type ServerState = {
	spec: McpServerSpec;
	/** `fixed`: defined in code (tests); `ui`: Settings → MCP servers; `builtin`: managed by Jeffi itself (Web access), never shown in the list. */
	origin: McpOrigin;
	/** The extension last installed for it (uninstalled when it is removed or disabled). */
	extension?: Extension;
	status: McpServerInfo["status"];
	client?: McpClient;
	tools: McpTool[];
	/** The `instructions` the server sent in `initialize` (raw; redacted and capped where rendered). */
	instructions?: string;
	/** Tool registrations by MCP tool name → registered name, stable across reconnects. */
	names: Map<string, string>;
	attempt: number;
	timer?: ReturnType<typeof setTimeout>;
	lastError?: string;
	/** Settles after the first connection attempt. */
	first: Promise<void>;
	settleFirst: () => void;
};

export interface McpManagerOptions {
	config: McpConfig;
	registry: Registry;
	hosts?: HostManager;
	/** Servers saved in Settings → MCP servers (src/mcp/ui-store.ts); a fixed server of the same name wins. */
	uiServers?: McpServerSpec[];
	/** How many non-MCP tools the server offers (for the tool_search threshold). */
	baseToolCount: () => number;
	/** Backoff base and cap in ms (tests shorten them). */
	backoff?: { baseMs: number; maxMs: number };
	log?: (line: string) => void;
	/** Status changes and failed calls go to the diagnostic logs. */
	diagnostics?: Diagnostics;
	version?: string;
	/**
	 * Where results too long for the model are saved in full (`<data>/outputs/mcp`: readable by the agent through
	 * `mcp_output_read` only; the text is saved as `redact` left it). Absent (tests): such results are cut and nothing is saved.
	 */
	outputsDir?: string;
	/** The guard's redaction of secrets, applied to a result's text before it is cut or saved. */
	redact: (text: string) => string;
	/** The data directory: installed servers (`<data>/mcp/installed`) and each server's config directory (`<data>/mcp/config`). Absent (tests): no installs. */
	dataDir?: string;
	/** The environment local servers inherit from (allowlisted, see child-env.ts). Default: the daemon's. */
	env?: NodeJS.ProcessEnv;
	/** Per-person connections to OAuth servers (src/mcp/oauth.ts). Absent: an OAuth server's tools refuse. */
	oauth?: McpOAuthClients;
	/** Remember the tools an OAuth server offered (Settings → MCP servers keeps them for a cold boot). */
	cacheTools?: (server: string, tools: readonly McpTool[]) => void;
	/** Runs the installer's commands (tests stub it). */
	installRun?: CommandRunner;
	/** Tests only: map a git URL to a local repository for the installer. */
	installGitMirror?: (url: string) => string;
}

export class McpManager {
	readonly #options: McpManagerOptions;
	readonly #servers = new Map<string, ServerState>();
	readonly #listeners = new Set<() => void>();
	/** Installs servers from a package source (absent without a data directory). */
	readonly installer: McpInstaller | undefined;
	#deferred = false;
	#closed = false;
	#started = false;

	constructor(options: McpManagerOptions) {
		this.#options = options;
		this.installer = options.dataDir === undefined ? undefined : new McpInstaller({ dataDir: options.dataDir, ...(options.env ? { env: options.env } : {}), ...(options.installRun ? { run: options.installRun } : {}), ...(options.installGitMirror ? { gitMirror: options.installGitMirror } : {}), onChange: () => this.#emit() });
		for (const spec of options.config.servers) this.#servers.set(spec.name, this.#state(spec, "fixed"));
		for (const spec of options.uiServers ?? []) if (!this.#servers.has(spec.name)) this.#servers.set(spec.name, this.#state(spec, "ui"));
		if ([...this.#servers.values()].some((s) => s.spec.enabled && s.tools.length > 0)) this.#install();
	}

	#state(spec: McpServerSpec, origin: McpOrigin): ServerState {
		let settleFirst!: () => void;
		const first = new Promise<void>((resolve) => {
			settleFirst = resolve;
		});
		// An OAuth server has no anonymous connection: its tools are the ones remembered from the last sign-in, if any.
		const oauth = spec.kind === "http" && spec.auth === "oauth";
		const tools = oauth ? this.#accepted(spec, spec.cachedTools ?? []) : [];
		const status = !spec.enabled ? "disabled" : oauth ? (tools.length > 0 ? "connected" : "needs_auth") : "connecting";
		const state: ServerState = { spec, origin, status, tools, names: new Map(), attempt: 0, first, settleFirst };
		if (!spec.enabled) settleFirst();
		return state;
	}

	/** The tools a server registers: all it offers except the ones its spec excludes. */
	#accepted(spec: McpServerSpec, tools: readonly McpTool[]): McpTool[] {
		return tools.filter((t) => !spec.excludeTools?.includes(t.name)).map(consistentHints);
	}

	/** Names a UI server cannot take: the fixed servers in code and the built-in Web access (also reserved before it is started). */
	fixedNames(): string[] {
		return [...new Set([WEB_ACCESS_SERVER, ...[...this.#servers.values()].filter((s) => s.origin !== "ui").map((s) => s.spec.name)])];
	}

	/** One server's spec, origin and current tools (Settings → MCP servers). */
	server(name: string): { spec: McpServerSpec; origin: McpOrigin; tools: McpTool[]; names: ReadonlyMap<string, string>; status: McpServerInfo["status"]; lastError?: string; instructions?: string } | undefined {
		const s = this.#servers.get(name);
		if (s === undefined) return undefined;
		return { spec: s.spec, origin: s.origin, tools: s.tools, names: s.names, status: s.status, ...(s.lastError ? { lastError: s.lastError } : {}), ...(s.instructions ? { instructions: s.instructions } : {}) };
	}

	/** Every configured server with its state and registered tool names (`tool_search`; who may learn of one is the caller's rule). */
	searchServers(): { name: string; status: McpServerInfo["status"]; tools: string[]; oauth: boolean; household: boolean }[] {
		return [...this.#servers.values()].map((s) => ({ name: s.spec.name, status: s.status, tools: [...s.names.values()], oauth: s.spec.kind === "http" && s.spec.auth === "oauth", household: s.spec.household === true }));
	}

	/** Add or replace a UI server, live: the old connection and tools go, the new one connects when enabled. */
	async upsert(spec: McpServerSpec, previousName?: string): Promise<void> {
		if (this.#closed) return;
		// The household switch changes who may call the tools, not the server: its connection and tools stay.
		const current = this.#servers.get(spec.name);
		if (current?.origin === "ui" && (previousName ?? spec.name) === spec.name && current.spec.household !== spec.household && JSON.stringify({ ...current.spec, household: undefined }) === JSON.stringify({ ...spec, household: undefined })) {
			current.spec = spec;
			this.#emit();
			return;
		}
		for (const name of new Set([previousName ?? spec.name, spec.name])) {
			const old = this.#servers.get(name);
			if (old === undefined) continue;
			if (old.origin !== "ui") throw new McpConfigError(`"${name}" is a fixed server`);
			await this.#drop(old);
			await this.#released(old.spec, spec);
		}
		const state = this.#state(spec, "ui");
		this.#servers.set(spec.name, state);
		this.#install();
		this.#emit();
		if (spec.enabled) void this.#connect(state);
	}

	/**
	 * Add or replace a server Jeffi manages itself (Web access): hidden from the server list, not removable, connected
	 * eagerly. The old connection is closed and a new one made even when the spec is unchanged, because the server reads its
	 * config file only at start.
	 */
	async upsertBuiltin(spec: McpServerSpec): Promise<void> {
		if (this.#closed) return;
		const old = this.#servers.get(spec.name);
		if (old?.origin === "fixed") throw new McpConfigError(`"${spec.name}" is a fixed server`);
		if (old !== undefined) await this.#drop(old);
		const state = this.#state(spec, "builtin");
		this.#servers.set(spec.name, state);
		this.#install();
		this.#emit();
		if (spec.enabled && this.#started) void this.#connect(state);
	}

	/** Remove a UI server, live. */
	async remove(name: string): Promise<void> {
		const state = this.#servers.get(name);
		if (state === undefined) return;
		if (state.origin !== "ui") throw new McpConfigError(`"${name}" is a fixed server`);
		await this.#drop(state);
		await this.#released(state.spec, undefined);
		this.#install();
		this.#emit();
	}

	/**
	 * What an old definition leaves behind once `next` replaces it (or nothing does): the stored sign-ins of an OAuth server whose
	 * name, address, auth mode or client changed (pooled connections go on any change), the installed files of a renamed or
	 * source-less server, and the config directory of a removed or renamed one.
	 */
	async #released(old: McpServerSpec, next: McpServerSpec | undefined): Promise<void> {
		const oauth = this.#options.oauth;
		if (oauth !== undefined && old.kind === "http" && old.auth === "oauth") {
			const same =
				next?.kind === "http" &&
				next.name === old.name &&
				next.auth === "oauth" &&
				String(next.config.url) === String(old.config.url) &&
				next.oauth?.clientId === old.oauth?.clientId &&
				next.oauth?.authServerMetadataUrl === old.oauth?.authServerMetadataUrl;
			await oauth.forget(old.name, same ? {} : { purge: true });
		}
		const renamed = next !== undefined && next.name !== old.name;
		if (old.kind === "stdio" && old.source !== undefined && (next === undefined || renamed || next.kind !== "stdio" || next.source === undefined)) await this.installer?.discard(old.name);
		if (next === undefined) await removeMcpConfigDir(this.#options.dataDir, old.name);
		else if (renamed && old.kind === "stdio") await renameMcpConfigDir(this.#options.dataDir, old.name, next.name);
	}

	async #drop(state: ServerState): Promise<void> {
		this.#servers.delete(state.spec.name);
		if (state.timer) clearTimeout(state.timer);
		const client = state.client;
		state.client = undefined;
		state.tools = [];
		if (state.extension !== undefined) this.#options.registry.uninstall(state.extension);
		state.extension = undefined;
		state.settleFirst();
		await client?.close().catch(() => undefined);
	}

	/** Connect once to a spec without installing anything (the UI's Test button). */
	async probe(spec: McpServerSpec): Promise<{ serverName?: string; instructions?: string; tools: McpTool[] }> {
		if (spec.kind === "http" && spec.auth === "oauth") {
			// No anonymous connection exists: the tools shown are the ones remembered from someone's sign-in.
			if (spec.cachedTools === undefined || spec.cachedTools.length === 0) throw new McpConfigError(`"${spec.name}" signs in per person: sign in under Settings → Account → Connected services, then its tools show here`);
			return { tools: [...spec.cachedTools] };
		}
		const transport = await createTransport(spec, this.#transportDeps());
		const client = new McpClient({ name: "jeffi", version: this.#options.version ?? "0.1.0", requestTimeoutMs: spec.timeoutMs ?? 30_000, connectTimeoutMs: 15_000 });
		try {
			await client.connect(transport);
			const tools = await client.listTools();
			return { ...(client.serverInfo?.name ? { serverName: client.serverInfo.name } : {}), ...(client.instructions ? { instructions: client.instructions } : {}), tools: tools.map(consistentHints) };
		} finally {
			await client.close().catch(() => undefined);
		}
	}

	get deferred(): boolean {
		return this.#deferred;
	}

	/** Re-evaluate the deferral threshold now (the registry's tool_search is managed by the runtime). */
	recheckDeferral(): void {
		if (this.#options.config.toolSearchAbove === 0) return;
		const total = [...this.#servers.values()].reduce((n, s) => n + s.tools.length, 0);
		if (total === 0) return;
		const next = this.#options.baseToolCount() + total > this.#options.config.toolSearchAbove;
		if (next !== this.#deferred) this.#install();
	}

	/** Start connecting every enabled server (does not wait). */
	start(): void {
		this.#started = true;
		const outputsDir = this.#options.outputsDir;
		if (outputsDir !== undefined) {
			void pruneMcpOutputs(outputsDir).catch((error: unknown) => this.#options.log?.(`[mcp] pruning saved outputs failed: ${(error as Error).message}`));
			this.#options.registry.install(outputReadExtension(outputsDir));
		}
		void this.installer?.prune([...this.#servers.keys()]).catch((error: unknown) => this.#options.log?.(`[mcp] pruning installs failed: ${(error as Error).message}`));
		for (const state of this.#servers.values()) if (state.spec.enabled) void this.#connect(state);
	}

	/** Resolves once every enabled server finished its first attempt (connected or not), or after `timeoutMs`. */
	async ready(timeoutMs = 10_000): Promise<void> {
		await Promise.race([Promise.all([...this.#servers.values()].map((s) => s.first)), new Promise((r) => setTimeout(r, timeoutMs).unref())]);
	}

	/** Resolves once `name` finished its first connection attempt, or after `timeoutMs`. */
	async serverReady(name: string, timeoutMs = 2_500): Promise<void> {
		const s = this.#servers.get(name);
		if (s === undefined) return;
		await Promise.race([s.first, new Promise((r) => setTimeout(r, timeoutMs).unref())]);
	}

	/** Live specs of OAuth servers (excluding built-ins), for `McpOAuth`. */
	oauthServers(): { name: string; url: string; enabled: boolean; timeoutMs?: number; oauth?: { clientId?: string; clientSecret?: string; scope?: string; authServerMetadataUrl?: string } }[] {
		const out: { name: string; url: string; enabled: boolean; timeoutMs?: number; oauth?: { clientId?: string; clientSecret?: string; scope?: string; authServerMetadataUrl?: string } }[] = [];
		for (const s of this.#servers.values()) {
			if (s.origin === "builtin" || s.spec.kind !== "http" || s.spec.auth !== "oauth") continue;
			out.push({
				name: s.spec.name,
				url: String(s.spec.config.url),
				enabled: s.spec.enabled,
				...(s.spec.timeoutMs === undefined ? {} : { timeoutMs: s.spec.timeoutMs }),
				...(s.spec.oauth === undefined ? {} : { oauth: s.spec.oauth }),
			});
		}
		return out;
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** The servers of the server list (the built-in ones are not in it: their own settings screen shows them). */
	list(): McpServerInfo[] {
		return [...this.#servers.values()].filter((s) => s.origin !== "builtin").map((s) => ({
			name: s.spec.name,
			transport: s.spec.kind,
			status: s.status,
			tools: s.tools.length,
			...(s.spec.kind === "stdio" && s.spec.host ? { host: s.spec.host } : {}),
			...(s.lastError ? { lastError: s.lastError } : {}),
			...(s.status === "connected" && s.instructions !== undefined ? { instructions: true } : {}),
			...(s.origin === "ui" ? { origin: "ui" as const } : {}),
		}));
	}

	/** Instructions of every connected server that sent some (raw text; the prompt redacts and caps it). `oauth` marks per-person OAuth servers, `household` the ones opened to household chats. */
	instructions(): { server: string; text: string; oauth?: boolean; household?: boolean }[] {
		return [...this.#servers.values()]
			.filter((s) => s.status === "connected" && s.instructions !== undefined)
			.map((s) => ({ server: s.spec.name, text: s.instructions!, ...(s.origin !== "builtin" && s.spec.kind === "http" && s.spec.auth === "oauth" ? { oauth: true } : {}), ...(s.spec.household === true ? { household: true } : {}) }));
	}

	/**
	 * The mildest class the guard may give a registered tool: `destructive` when its server marks it destructive (an owner
	 * row or glob can raise it, never lower it). Undefined for tools without the hint and for names no server offers.
	 */
	floor(registered: string): CommandClass | undefined {
		if (!registered.startsWith("mcp__")) return undefined;
		for (const s of this.#servers.values()) {
			for (const tool of s.tools) {
				if (s.names.get(tool.name) === registered) return tool.annotations?.destructiveHint === true ? "destructive" : undefined;
			}
		}
		return undefined;
	}

	/**
	 * The class the owner's trust setting of the tool's server gives it when no Policy row labels it: never `read` for a
	 * tool marked destructive; `readonly-hints` trusts readOnlyHint tools, `readonly-all` trusts the rest of the server.
	 */
	defaultClass(registered: string): CommandClass | undefined {
		if (!registered.startsWith("mcp__")) return undefined;
		for (const s of this.#servers.values()) {
			const trust = s.spec.trust;
			if (trust === undefined || trust === "ask") continue;
			for (const tool of s.tools) {
				if (s.names.get(tool.name) !== registered) continue;
				if (tool.annotations?.destructiveHint === true) return undefined;
				return trust === "readonly-all" || tool.annotations?.readOnlyHint === true ? "read" : undefined;
			}
		}
		return undefined;
	}

	/** Every tool the connected servers offer right now, by registered name (Settings → Policy → Tools). */
	tools(): { name: string; server: string; tool: string; annotations?: McpTool["annotations"]; description?: string }[] {
		const out: { name: string; server: string; tool: string; annotations?: McpTool["annotations"]; description?: string }[] = [];
		for (const s of this.#servers.values()) {
			for (const tool of s.tools) {
				const name = s.names.get(tool.name);
				if (name !== undefined) out.push({ name, server: s.spec.name, tool: tool.name, ...(tool.annotations ? { annotations: tool.annotations } : {}), ...(tool.description ? { description: tool.description } : {}) });
			}
		}
		return out.sort((a, b) => a.name.localeCompare(b.name));
	}

	/** The tool belongs to an OAuth server: each person's own sign-in is used, so members may call it (src/guard/actor.ts). */
	isOAuthTool(registered: string): boolean {
		const spec = this.#specOf(registered);
		return spec?.kind === "http" && spec.auth === "oauth";
	}

	/** The tool belongs to an enabled server an admin opened to household chats (src/guard/actor.ts). */
	isHouseholdTool(registered: string): boolean {
		const spec = this.#specOf(registered);
		return spec?.enabled === true && spec.household === true;
	}

	/** Names of the servers opened to household chats that offer tools. */
	householdServers(): string[] {
		return [...this.#servers.values()].filter((s) => s.spec.enabled && s.spec.household === true && s.names.size > 0).map((s) => s.spec.name);
	}

	#specOf(registered: string): McpServerSpec | undefined {
		if (!registered.startsWith("mcp__")) return undefined;
		for (const s of this.#servers.values()) {
			for (const name of s.names.values()) if (name === registered) return s.spec;
		}
		return undefined;
	}

	/**
	 * A person signed in to an OAuth server (or an admin booted with stored sign-ins): list its tools through their connection,
	 * add them to what is known (a union by name: another person's narrower list never hides a tool), register them and hand
	 * the list to `cacheTools`. Failures leave what was known.
	 */
	async refreshOAuthTools(server: string, userId: number): Promise<void> {
		const state = this.#servers.get(server);
		const spec = state?.spec;
		if (state === undefined || spec?.kind !== "http" || spec.auth !== "oauth" || !spec.enabled || this.#closed) return;
		const target = await oauthTarget(this.#options.oauth, { name: server, url: String(spec.config.url), ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}) }, userId).catch((error): OAuthTarget => ({ refusal: describeMcpError(error).message }));
		if ("refusal" in target) {
			if (!target.authRequired) this.#set(state, state.status, target.refusal);
			return;
		}
		try {
			const listed = await target.client.listTools();
			const known = new Map(state.tools.map((t) => [t.name, t]));
			for (const tool of this.#accepted(spec, listed)) {
				const before = known.get(tool.name);
				const destructive = before?.annotations?.destructiveHint === true || tool.annotations?.destructiveHint === true;
				known.set(tool.name, destructive ? ({ ...tool, annotations: { ...tool.annotations, destructiveHint: true, readOnlyHint: false } } as McpTool) : tool);
			}
			if (this.#closed || this.#servers.get(server) !== state) return;
			state.tools = [...known.values()];
			const instructions = target.client.instructions;
			if (typeof instructions === "string" && instructions.trim() !== "") state.instructions = instructions;
			this.#install();
			this.#set(state, "connected");
			this.#options.cacheTools?.(server, state.tools);
			this.#options.log?.(`[mcp] ${server}: ${state.tools.length} tool(s) listed through a signed-in person`);
		} catch (error) {
			if (isSignInRequired(error)) return;
			this.#options.log?.(`[mcp] ${server}: could not list tools: ${describeMcpError(error).message}`);
		}
	}

	/** Registered tool names of a server (tests, UI). */
	toolNames(server: string): string[] {
		return [...(this.#servers.get(server)?.names.values() ?? [])];
	}

	async close(): Promise<void> {
		this.#closed = true;
		for (const state of this.#servers.values()) {
			if (state.timer) clearTimeout(state.timer);
			const client = state.client;
			state.client = undefined;
			await client?.close().catch(() => undefined);
			state.settleFirst();
		}
		this.#listeners.clear();
	}

	#emit(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				console.error("mcp listener failed:", error);
			}
		}
	}

	#set(state: ServerState, status: McpServerInfo["status"], error?: string, cause?: unknown): void {
		if (state.status !== status) this.#options.diagnostics?.connection({ kind: "mcp", name: state.spec.name, from: state.status, to: status, error: cause });
		state.status = status;
		if (error === undefined) delete state.lastError;
		else state.lastError = error;
		this.#emit();
	}

	#transportDeps(): TransportDeps {
		return { hosts: this.#options.hosts, installer: this.installer, dataDir: this.#options.dataDir, env: this.#options.env };
	}

	async #connect(state: ServerState): Promise<void> {
		if (this.#closed || this.#servers.get(state.spec.name) !== state) return;
		const { spec } = state;
		if (spec.kind === "http" && spec.auth === "oauth") {
			// No anonymous connection: tools are known from a sign-in (cached or listed since), else the server waits for one.
			if (state.tools.length > 0) this.#install();
			this.#set(state, state.tools.length > 0 ? "connected" : "needs_auth", state.lastError);
			state.settleFirst();
			return;
		}
		this.#set(state, state.attempt === 0 && state.tools.length === 0 ? "connecting" : "reconnecting", state.lastError);
		let client: McpClient | undefined;
		try {
			const transport = await createTransport(spec, this.#transportDeps());
			client = new McpClient({ name: "jeffi", version: this.#options.version ?? "0.1.0", requestTimeoutMs: spec.timeoutMs ?? 60_000, connectTimeoutMs: 20_000 });
			await client.connect(transport);
			const tools = await client.listTools();
			if (this.#closed || this.#servers.get(spec.name) !== state) {
				await client.close().catch(() => undefined);
				return;
			}
			state.client = client;
			state.tools = this.#accepted(spec, tools);
			const instructions = client.instructions;
			if (typeof instructions === "string" && instructions.trim() !== "") state.instructions = instructions;
			else delete state.instructions;
			state.attempt = 0;
			const connected = client;
			connected.onClose(() => {
				if (this.#closed || state.client !== connected) return;
				state.client = undefined;
				this.#options.log?.(`[mcp] ${spec.name}: connection closed; reconnecting`);
				this.#schedule(state, "connection closed");
			});
			this.#install();
			this.#set(state, "connected");
			this.#options.log?.(`[mcp] ${spec.name}: connected, ${tools.length} tool(s)`);
		} catch (error) {
			await client?.close().catch(() => undefined);
			const message = describeMcpError(error).message;
			if (error instanceof McpConfigError) {
				this.#set(state, "failed", message, error);
				this.#options.log?.(`[mcp] ${spec.name}: ${message}`);
			} else {
				this.#options.log?.(`[mcp] ${spec.name}: connect failed: ${message}`);
				this.#schedule(state, message, error);
			}
		} finally {
			state.settleFirst();
		}
	}

	#schedule(state: ServerState, error: string, cause?: unknown): void {
		if (this.#closed || this.#servers.get(state.spec.name) !== state) return;
		const { baseMs, maxMs } = this.#options.backoff ?? { baseMs: 1_000, maxMs: 60_000 };
		const delay = Math.min(maxMs, baseMs * 2 ** state.attempt);
		state.attempt++;
		this.#set(state, "reconnecting", error, cause);
		if (state.timer) clearTimeout(state.timer);
		state.timer = setTimeout(() => {
			state.timer = undefined;
			void this.#connect(state);
		}, delay);
		state.timer.unref?.();
	}

	/** (Re)install every server's extension with the current tool lists and deferral. */
	#install(): void {
		const registry = this.#options.registry;
		const total = [...this.#servers.values()].reduce((n, s) => n + s.tools.length, 0);
		const deferred = this.#options.config.toolSearchAbove === 0 ? true : this.#options.baseToolCount() + total > this.#options.config.toolSearchAbove;
		this.#deferred = deferred;
		const taken = new Set<string>();
		for (const state of this.#servers.values()) {
			if (!state.spec.enabled || state.tools.length === 0) {
				if (state.extension !== undefined) registry.uninstall(state.extension); // nothing to offer any more: the old tools go
				state.extension = undefined;
				continue;
			}
			const registrations: ToolRegistration[] = [];
			const oauth = state.spec.kind === "http" && state.spec.auth === "oauth";
			for (const tool of state.tools) {
				let name = state.names.get(tool.name);
				if (name === undefined) {
					name = createMcpToolName(state.spec.name, tool.name, (candidate) => taken.has(candidate));
					state.names.set(tool.name, name);
				}
				taken.add(name);
				registrations.push(adaptTool({ server: state.spec.name, outputsDir: this.#options.outputsDir, redact: this.#options.redact, report: this.#options.diagnostics?.mcpFailure, connection: (userId, context) => this.#connection(state, userId, context) }, tool, name, (deferred || oauth) && state.spec.eager !== true));
			}
			state.extension = defineExtension({ name: `${MCP_EXTENSION_PREFIX}${state.spec.name}`, tools: registrations });
			registry.install(state.extension);
		}
	}

	/** The connection a call runs on: the server's own, or for an OAuth server the caller's (never anybody else's). */
	async #connection(state: ServerState, userId: number | undefined, context: Context): Promise<OAuthTarget> {
		const { spec } = state;
		if (spec.kind === "http" && spec.auth === "oauth") {
			return oauthTarget(this.#options.oauth, { name: spec.name, url: String(spec.config.url), ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}) }, userId, context.abortSignal);
		}
		if (state.client === undefined) throw new Error(`MCP server "${spec.name}" is not connected (${state.status}${state.lastError ? `: ${state.lastError}` : ""}). Try again later or tell the owner.`);
		return { client: state.client };
	}

}
