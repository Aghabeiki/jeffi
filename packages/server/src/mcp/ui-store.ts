/**
 * MCP servers the owner manages in Settings → MCP servers. Stored in the settings database (src/store/settings.ts):
 *
 * - section `mcp`: name, transport, url / command + args, enabled, and the NAMES of headers and env variables; for an
 *   http server its `auth` mode, OAuth client settings and the tools it last offered (`cachedTools`); for a server
 *   installed from a package source, the `source`, what was `installed` and the env variables it may want.
 * - secrets `mcp/<server>/header/<name>`, `mcp/<server>/env/<name>` and `mcp/<server>/oauth/client_secret`: the VALUES.
 *   They are never sent to the browser, logged or put in a prompt; they are scrubbed from every sink like model keys.
 *   (OAuth tokens are not here: they are per person, in src/store/mcp-oauth.ts.)
 * - Tool classes are NOT kept here: the policy's tools table (Settings → Policy, src/config/policy.ts) is the one place
 *   a tool's class is set. Removing or renaming a server drops its rows there (a later server of the same name must not
 *   inherit them).
 */
import type { CommandClass, McpHttpAuthMode, McpInstalledInfo, McpServerDraft, McpSourceSpec, McpTrustMode } from "@jeffi/shared/protocol";
import { mcpNamespace, type Tool as McpTool, validateMcpServerConfig } from "@earendil-works/pi-mcp";
import { POLICY_SECTION } from "../config/policy.ts";
import { REDACTED } from "../guard/redact.ts";
import { MASK } from "../vault/mask.ts";
import { defineSection, SettingsError, SettingsStore } from "../store/settings.ts";
import type { McpServerSpec } from "./config.ts";
import type { McpInstallOutcome } from "./installer.ts";
import { parseMcpSource } from "./source.ts";

const NAME = /^[A-Za-z0-9_-]{1,40}$/;
const FIELD = /^[A-Za-z0-9_-]{1,100}$/;
const BIN = /^[A-Za-z0-9._-]{1,100}$/;

function binOf(value: unknown, where?: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	const prefix = where === undefined ? "" : `${where}: `;
	if (typeof value !== "string") throw new McpUiError(`${prefix}bin must be a string`);
	const trimmed = value.trim();
	if (trimmed === "") return undefined;
	if (!BIN.test(trimmed) || trimmed === "." || trimmed === "..") {
		throw new McpUiError(`${prefix}bin "${trimmed.slice(0, 40)}": letters, digits, ., _ and - only (at most 100)`);
	}
	return trimmed;
}

export interface StoredMcpServer {
	name: string;
	transport: "http" | "stdio";
	url?: string;
	command?: string;
	args?: string[];
	headerNames: string[];
	envNames: string[];
	enabled: boolean;
	/** "Available in household chats"; absent: off. Never set on an `oauth` server, where each person signs in. */
	household?: boolean;
	trust?: McpTrustMode;
	/** http: how it authenticates (absent: `headers` when headers are stored, else `none`). */
	auth?: McpHttpAuthMode;
	/** auth `oauth`: the client settings (the client secret is the secret `oauth/client_secret`). */
	oauth?: { clientId?: string; scope?: string; authServerMetadataUrl?: string };
	/** stdio: installed on the daemon from this source; `command`/`args` start what the install left. */
	source?: McpSourceSpec;
	installed?: McpInstalledInfo;
	/** Environment variables the installed package seems to read (names only). */
	suggestedEnv?: string[];
	/** auth `oauth`: the tools it offered when someone last signed in. */
	cachedTools?: McpTool[];
}

const TRUST_MODES: readonly string[] = ["ask", "readonly-hints", "readonly-all"];

function trustOf(value: unknown, what: string): McpTrustMode | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !TRUST_MODES.includes(value)) throw new McpUiError(`${what}: trust must be ask, readonly-hints or readonly-all`);
	return value as McpTrustMode;
}

type McpSettings = { servers: StoredMcpServer[] };
type Values = { headers: Record<string, string>; env: Record<string, string>; oauthSecret?: string };

const OAUTH_SECRET = "oauth/client_secret";
const AUTH_MODES: readonly string[] = ["none", "headers", "oauth"];
const MAX_CACHED_TOOLS = 200;
const MAX_CACHED_BYTES = 512 * 1024;

/** Keep what a saved tool list needs to register the tools; anything else (or too much) is dropped. */
function cleanTools(raw: unknown): McpTool[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const tools = raw.slice(0, MAX_CACHED_TOOLS).flatMap((t): McpTool[] => {
		const r = (t ?? {}) as Record<string, unknown>;
		if (typeof r.name !== "string" || r.name === "" || r.name.length > 200) return [];
		const schema = typeof r.inputSchema === "object" && r.inputSchema !== null && !Array.isArray(r.inputSchema) ? r.inputSchema : { type: "object" };
		return [{ name: r.name, ...(typeof r.title === "string" ? { title: r.title } : {}), ...(typeof r.description === "string" ? { description: r.description } : {}), inputSchema: schema, ...(typeof r.annotations === "object" && r.annotations !== null ? { annotations: r.annotations } : {}) } as McpTool];
	});
	return tools.length === 0 || JSON.stringify(tools).length > MAX_CACHED_BYTES ? undefined : tools;
}

const text = (value: unknown, what: string, max: number): string | undefined => {
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value !== "string" || value.length > max || /\s/.test(value)) throw new McpUiError(`${what}: at most ${max} characters, no spaces`);
	return value;
};

function oauthOf(value: { clientId?: unknown; scope?: unknown; authServerMetadataUrl?: unknown } | undefined, name: string): StoredMcpServer["oauth"] {
	const out: NonNullable<StoredMcpServer["oauth"]> = {};
	const clientId = text(value?.clientId, `${name}: OAuth client ID`, 300);
	const metadata = text(value?.authServerMetadataUrl, `${name}: authorization server metadata URL`, 500);
	const scope = typeof value?.scope === "string" && value.scope.trim() !== "" ? value.scope.trim() : undefined;
	if (scope !== undefined && (scope.length > 500 || /[^\x20-\x7e]/.test(scope))) throw new McpUiError(`${name}: OAuth scope is at most 500 printable characters`);
	if (clientId !== undefined) out.clientId = clientId;
	if (scope !== undefined) out.scope = scope;
	if (metadata !== undefined) out.authServerMetadataUrl = metadata;
	return out;
}

/** A source and the record of what is installed, as an imported `mcp` section may carry them. */
function sourceOf(raw: Partial<StoredMcpServer>, name: string): Pick<StoredMcpServer, "source" | "installed" | "suggestedEnv"> {
	if (raw.source === undefined) return {};
	const source = raw.source as Partial<McpSourceSpec>;
	let parsed;
	try {
		parsed = parseMcpSource(String(source.source ?? ""));
	} catch (error) {
		throw new McpUiError(`${name}: ${(error as Error).message}`);
	}
	const bin = binOf(source.bin, name);
	const installed = raw.installed as Partial<McpInstalledInfo> | undefined;
	return {
		source: { source: parsed.source, ...(bin === undefined ? {} : { bin }), ...(source.allowBuild === true ? { allowBuild: true } : {}) },
		...(installed === undefined || typeof installed.source !== "string" ? {} : { installed: { source: installed.source.slice(0, 500), ...(typeof installed.version === "string" ? { version: installed.version.slice(0, 100) } : {}), ...(typeof installed.bin === "string" ? { bin: installed.bin.slice(0, 100) } : {}), installedAt: typeof installed.installedAt === "number" ? installed.installedAt : 0 } }),
		...(Array.isArray(raw.suggestedEnv) ? { suggestedEnv: raw.suggestedEnv.filter((n): n is string => typeof n === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(n)).slice(0, 25) } : {}),
	};
}

export const MCP_SECTION = defineSection<McpSettings>({
	id: "mcp",
	defaults: () => ({ servers: [] }),
	parse(raw) {
		const r = (raw ?? {}) as Partial<McpSettings>;
		if (r.servers !== undefined && !Array.isArray(r.servers)) throw new SettingsError("mcp: servers must be a list");
		return { servers: (r.servers ?? []).filter((s) => NAME.test(s?.name ?? "")) };
	},
});

/** Drop the policy tools-table rows of a server (exact names and patterns under `mcp__<server>__`), inside a transaction. */
function dropPolicyRows(store: SettingsStore, server: string): void {
	const prefix = `mcp__${server}__`;
	const policy = store.get(POLICY_SECTION);
	// Unreadable rules may hold rows of this server: `update` refuses, and with it the whole change.
	if (policy.unreadable === undefined && !Object.keys(policy.value.tools).some((t) => t.startsWith(prefix))) return;
	store.update(POLICY_SECTION, (p) => {
		p.tools = Object.fromEntries(Object.entries(p.tools).filter(([tool]) => !tool.startsWith(prefix)));
	});
}

export const MCP_SECRET_PREFIX = "mcp/";

/** A server's name: its characters, and not one a fixed or built-in server holds. */
function checkName(name: string, reserved: readonly string[]): void {
	if (!NAME.test(name)) throw new McpUiError(`name "${name.slice(0, 40)}": letters, digits, _ and - only (at most 40)`);
	if (isReserved(name, reserved)) throw new McpUiError(`"${name}" is a fixed server; pick another name`);
}

function checkUrl(name: string, url: string): string {
	if (!/^https?:\/\/[^\s]+$/.test(url)) throw new McpUiError(`${name}: url must start with http:// or https://`);
	return url;
}

/** The MCP library's own check of the config a server would run with (header and env values may be stand-ins). */
function checkConfig(name: string, raw: Parameters<typeof validateMcpServerConfig>[1]): void {
	const check = validateMcpServerConfig(name, raw);
	if (check.kind === "invalid") throw new McpUiError(`${name}: ${check.error}`);
}

/**
 * Check one server of an imported `mcp` section with the rules a save in Settings → MCP servers applies (name, address or
 * command, field names, and the MCP library's own check). Header and env VALUES are not part of it.
 */
export function validateStoredServer(raw: unknown, reserved: readonly string[]): StoredMcpServer {
	const s = (raw ?? {}) as Partial<StoredMcpServer>;
	const name = String(s.name ?? "");
	checkName(name, reserved);
	if (s.transport !== "http" && s.transport !== "stdio") throw new McpUiError(`${name}: transport must be http or stdio`);
	const names = (list: unknown, what: string): string[] => {
		if (list === undefined) return [];
		if (!Array.isArray(list) || list.length > 100) throw new McpUiError(`${name}: ${what} must be a list of at most 100 names`);
		return list.map((n) => {
			if (typeof n !== "string" || !FIELD.test(n)) throw new McpUiError(`${name}: ${what} name ${JSON.stringify(n)}: letters, digits, _ and - only`);
			return n;
		});
	};
	const auth = s.auth === undefined ? undefined : AUTH_MODES.includes(String(s.auth)) ? s.auth : undefined;
	if (s.auth !== undefined && auth === undefined) throw new McpUiError(`${name}: auth must be none, headers or oauth`);
	const headerNames = s.transport === "http" && auth !== "oauth" && auth !== "none" ? names(s.headerNames, "header") : [];
	const envNames = s.transport === "stdio" ? names(s.envNames, "env") : [];
	const server: StoredMcpServer = { name, transport: s.transport, headerNames, envNames, enabled: s.enabled !== false };
	const trust = trustOf(s.trust, name);
	if (trust !== undefined) server.trust = trust;
	if (s.household === true && auth !== "oauth") server.household = true;
	const placeholders = (fields: string[]) => Object.fromEntries(fields.map((f) => [f, "x"]));
	if (s.transport === "http") {
		server.url = checkUrl(name, String(s.url ?? "").trim());
		if (auth !== undefined) server.auth = auth;
		if (auth === "oauth") {
			server.oauth = oauthOf(s.oauth, name) ?? {};
			const cached = cleanTools(s.cachedTools);
			if (cached !== undefined) server.cachedTools = cached;
		}
	} else {
		const extras = sourceOf(s, name);
		const command = String(s.command ?? "").trim();
		if (command === "" && extras.source === undefined) throw new McpUiError(`${name}: command is required for a stdio server`);
		server.command = command === "" ? "node" : command;
		server.args = (Array.isArray(s.args) ? s.args : []).map(String).slice(0, 100);
		Object.assign(server, extras);
	}
	checkConfig(
		name,
		server.transport === "http"
			? { url: server.url, ...(headerNames.length ? { headers: placeholders(headerNames) } : {}), ...(server.oauth ? { oauth: server.oauth } : {}) }
			: { command: server.command, args: server.args ?? [], ...(envNames.length ? { env: placeholders(envNames) } : {}) },
	);
	return server;
}

/** The name is taken by a fixed or built-in server, or shares its tool namespace (`a-b` and `a_b` register the same `mcp__a_b__`). */
function isReserved(name: string, reserved: readonly string[]): boolean {
	return reserved.some((r) => r === name || mcpNamespace(r) === mcpNamespace(name));
}

export class McpUiError extends Error {
	override name = "McpUiError";
}

export class McpUiStore {
	readonly #store: SettingsStore;
	/** True when this store opened its own handle (a string dataDir); an injected SettingsStore is closed by its owner. */
	readonly #ownsStore: boolean;

	constructor(source: string | SettingsStore) {
		if (typeof source === "string") {
			this.#store = SettingsStore.open(source);
			this.#ownsStore = true;
		} else {
			this.#store = source;
			this.#ownsStore = false;
		}
	}

	get #settings(): McpSettings {
		return this.#store.value(MCP_SECTION);
	}

	servers(): readonly StoredMcpServer[] {
		return this.#settings.servers;
	}

	get(name: string): StoredMcpServer | undefined {
		return this.#settings.servers.find((s) => s.name === name);
	}

	/**
	 * The draft with the stored `source` put back when a client sent a sourced server's command back without it (an edit of
	 * its trust or env, say): the command and arguments are the ones its install left, so it is still that server.
	 */
	withSource(draft: McpServerDraft): McpServerDraft {
		const stored = this.get(draft.previousName ?? String(draft.name ?? "").trim());
		if (draft.source !== undefined || draft.transport !== "stdio" || stored?.source === undefined) return draft;
		const same = String(draft.command ?? stored.command).trim() === stored.command && JSON.stringify((draft.args ?? stored.args ?? []).map(String)) === JSON.stringify(stored.args ?? []);
		return same ? { ...draft, source: stored.source } : draft;
	}

	/** An OAuth client secret is stored for the server (never read back out of the daemon). */
	hasOAuthSecret(name: string): boolean {
		return this.#store.secrets.get(`${MCP_SECRET_PREFIX}${name}/${OAUTH_SECRET}`) !== undefined;
	}

	/** The stored header and env values (and OAuth client secret) of a server. */
	#values(name: string): Values {
		const out: Values = { headers: {}, env: {} };
		const prefix = `${MCP_SECRET_PREFIX}${name}/`;
		for (const secret of this.#store.secrets.names(prefix)) {
			const rest = secret.slice(prefix.length);
			const value = this.#store.secrets.get(secret);
			if (value === undefined) continue;
			if (rest === OAUTH_SECRET) out.oauthSecret = value;
			else if (rest.startsWith("header/")) out.headers[rest.slice("header/".length)] = value;
			else if (rest.startsWith("env/")) out.env[rest.slice("env/".length)] = value;
		}
		return out;
	}

	/**
	 * Validate a draft against what is stored (values merged); returns the server and the values it would have. A draft with a
	 * `source` starts what `install` left; without one (checking a draft before installing) it is checked with a stand-in command.
	 */
	resolve(draft: McpServerDraft, reserved: readonly string[], install?: McpInstallOutcome): { server: StoredMcpServer; headers: Record<string, string>; env: Record<string, string>; oauthSecret?: string } {
		const name = String(draft.name ?? "").trim();
		checkName(name, reserved);
		const editing = draft.previousName;
		if (editing !== undefined && this.get(editing) === undefined) throw new McpUiError(`no server "${editing}" added in the UI`);
		if (editing !== name && this.get(name) !== undefined) throw new McpUiError(`a server named "${name}" already exists`);
		if (this.servers().some((s) => s.name !== (editing ?? name) && mcpNamespace(s.name) === mcpNamespace(name))) throw new McpUiError(`"${name}" would share its tool names with another server (names that differ only in - and _ do)`);
		const previous = editing ?? name;
		const stored = this.get(previous);
		const old = this.#values(previous);
		const merge = (base: Record<string, string>, change: Record<string, string | null> | undefined, what: string) => {
			const out = { ...base };
			for (const [key, value] of Object.entries(change ?? {})) {
				if (!FIELD.test(key)) throw new McpUiError(`${what} name "${key}": letters, digits, _ and - only`);
				if (value === null) delete out[key];
				else if (typeof value === "string" && value !== "") out[key] = value;
			}
			return out;
		};
		const transport = draft.transport === "stdio" ? "stdio" : "http";
		// What the view hid must not come back as the value: the redactor's mark, or the mask of a value Jeffi already holds.
		const written = [draft.url, draft.command, ...(draft.args ?? [])].map((v) => String(v ?? ""));
		const hidden = [REDACTED, MASK].find((mark) => written.some((v) => v.includes(mark)));
		if (hidden !== undefined) throw new McpUiError(`${name}: replace ${hidden} with the real value, or leave the field as it was`);
		const env = transport === "stdio" ? merge(old.env, draft.env, "env") : {};
		const merged = transport === "http" ? merge(old.headers, draft.headers, "header") : {};
		if (draft.auth !== undefined && !AUTH_MODES.includes(draft.auth)) throw new McpUiError("auth must be none, headers or oauth");
		const auth: McpHttpAuthMode | undefined = transport === "http" ? (draft.auth ?? (Object.keys(merged).length > 0 ? "headers" : (stored?.auth ?? "none"))) : undefined;
		const headers = auth === "headers" ? merged : {};
		const server: StoredMcpServer = {
			name,
			transport,
			headerNames: Object.keys(headers),
			envNames: Object.keys(env),
			enabled: draft.enabled !== false,
			trust: trustOf(draft.trust, name) ?? stored?.trust ?? "ask",
		};
		if (stored?.household === true && auth !== "oauth") server.household = true;
		let oauthSecret: string | undefined;
		if (transport === "http") {
			const url = checkUrl(name, String(draft.url ?? stored?.url ?? "").trim());
			server.url = url;
			server.auth = auth!;
			if (auth === "oauth") {
				const settings = { ...stored?.oauth };
				for (const key of ["clientId", "scope", "authServerMetadataUrl"] as const) {
					const change = draft.oauth?.[key];
					if (change === null) delete settings[key];
					else if (change !== undefined) settings[key] = change;
				}
				server.oauth = oauthOf(settings, name) ?? {};
				const secretChange = draft.oauth?.clientSecret;
				oauthSecret = secretChange === null ? undefined : typeof secretChange === "string" && secretChange !== "" ? secretChange : old.oauthSecret;
				if (oauthSecret !== undefined && server.oauth?.clientId === undefined) throw new McpUiError("an OAuth client secret needs the client ID");
				const same =
					stored?.url === url &&
					stored.auth === "oauth" &&
					stored.oauth?.clientId === server.oauth?.clientId &&
					stored.oauth?.authServerMetadataUrl === server.oauth?.authServerMetadataUrl;
				if (same && stored?.cachedTools !== undefined) server.cachedTools = stored.cachedTools;
			}
		} else if (draft.source !== undefined) {
			const parsed = parseMcpSource(String(draft.source.source ?? ""));
			const bin = binOf(draft.source.bin, name);
			server.source = { source: parsed.source, ...(bin === undefined ? {} : { bin }), ...(draft.source.allowBuild === true ? { allowBuild: true } : {}) };
			server.command = install?.command ?? "node";
			server.args = install?.args ?? [];
			if (install !== undefined) {
				server.installed = install.installed;
				server.suggestedEnv = install.suggestedEnv;
			}
		} else {
			const command = String(draft.command ?? stored?.command ?? "").trim();
			if (command === "") throw new McpUiError("command is required for a stdio server");
			server.command = command;
			server.args = (draft.args ?? stored?.args ?? []).map(String).slice(0, 100);
		}
		checkConfig(name, this.#raw(server, headers, env));
		return { server, headers, env, ...(oauthSecret === undefined ? {} : { oauthSecret }) };
	}

	/** Save a server (create, edit, rename): settings and values in one transaction. */
	save(draft: McpServerDraft, reserved: readonly string[], install?: McpInstallOutcome): StoredMcpServer {
		const { server, headers, env, oauthSecret } = this.resolve(draft, reserved, install);
		const previous = draft.previousName !== undefined && draft.previousName !== server.name ? draft.previousName : undefined;
		this.#store.transaction(() => {
			// `save`, not `update`: this is the page's own save, so it may replace a list that cannot be read.
			const others = this.#store.value(MCP_SECTION).servers.filter((x) => x.name !== server.name && x.name !== previous);
			this.#store.save(MCP_SECTION, { servers: [...others, server].sort((a, b) => a.name.localeCompare(b.name)) });
			// A renamed server's tool classes do not carry over (a later server of the old name must not inherit them).
			if (previous !== undefined) dropPolicyRows(this.#store, previous);
			if (previous !== undefined) this.#store.secrets.deletePrefix(`${MCP_SECRET_PREFIX}${previous}/`);
			this.#writeValues(server.name, { headers, env, ...(oauthSecret === undefined ? {} : { oauthSecret }) });
		});
		return server;
	}

	/** Remember the tools an OAuth server offered (a cold boot registers them before anybody has signed in). */
	setCachedTools(name: string, tools: readonly McpTool[]): void {
		const cached = cleanTools(tools);
		const current = this.get(name);
		if (current === undefined || current.auth !== "oauth" || JSON.stringify(current.cachedTools) === JSON.stringify(cached)) return;
		this.#store.update(MCP_SECTION, (s) => {
			const server = s.servers.find((x) => x.name === name);
			if (server === undefined) return;
			if (cached === undefined) delete server.cachedTools;
			else server.cachedTools = cached;
		});
	}

	setEnabled(name: string, enabled: boolean): StoredMcpServer {
		if (this.get(name) === undefined) throw new McpUiError(`no server "${name}" added in the UI`);
		this.#store.update(MCP_SECTION, (s) => {
			const server = s.servers.find((x) => x.name === name);
			if (server) server.enabled = enabled;
		});
		return this.get(name)!;
	}

	setTrust(name: string, trust: unknown): StoredMcpServer {
		if (this.get(name) === undefined) throw new McpUiError(`no server "${name}" added in the UI`);
		const next = trustOf(trust, name);
		if (next === undefined) throw new McpUiError(`${name}: trust is missing`);
		this.#store.update(MCP_SECTION, (s) => {
			const server = s.servers.find((x) => x.name === name);
			if (server) server.trust = next;
		});
		return this.get(name)!;
	}

	setHousehold(name: string, household: boolean): StoredMcpServer {
		const current = this.get(name);
		if (current === undefined) throw new McpUiError(`no server "${name}" added in the UI`);
		if (current.auth === "oauth") throw new McpUiError(`${name}: each person signs in to this server, so it has no household switch`);
		this.#store.update(MCP_SECTION, (s) => {
			const server = s.servers.find((x) => x.name === name);
			if (server === undefined) return;
			if (household) server.household = true;
			else delete server.household;
		});
		return this.get(name)!;
	}

	remove(name: string): void {
		if (this.get(name) === undefined) throw new McpUiError(`no server "${name}" added in the UI`);
		this.#store.transaction(() => {
			this.#store.update(MCP_SECTION, (s) => {
				s.servers = s.servers.filter((x) => x.name !== name);
			});
			dropPolicyRows(this.#store, name);
			this.#store.secrets.deletePrefix(`${MCP_SECRET_PREFIX}${name}/`);
		});
	}

	/** Replace a server's stored values with exactly these. */
	#writeValues(name: string, values: Values): void {
		const secrets = this.#store.secrets;
		const prefix = `${MCP_SECRET_PREFIX}${name}/`;
		const wanted = new Map<string, string>();
		for (const [k, v] of Object.entries(values.headers)) wanted.set(`${prefix}header/${k}`, v);
		for (const [k, v] of Object.entries(values.env)) wanted.set(`${prefix}env/${k}`, v);
		if (values.oauthSecret !== undefined) wanted.set(`${prefix}${OAUTH_SECRET}`, values.oauthSecret);
		for (const existing of secrets.names(prefix)) if (!wanted.has(existing)) secrets.delete(existing);
		for (const [secret, value] of wanted) if (secrets.get(secret) !== value) secrets.set(secret, value);
	}

	/** The manager's spec for a stored server, with its values. */
	spec(server: StoredMcpServer): McpServerSpec {
		const values = this.#values(server.name);
		return specFrom(server, values.headers, values.env, values.oauthSecret);
	}

	#raw(server: StoredMcpServer, headers: Record<string, string>, env: Record<string, string>): Record<string, unknown> {
		return server.transport === "http"
			? { url: server.url, ...(Object.keys(headers).length ? { headers } : {}), ...(server.oauth ? { oauth: server.oauth } : {}) }
			: { command: server.command, args: server.args ?? [], ...(Object.keys(env).length ? { env } : {}) };
	}

	close(): void {
		if (this.#ownsStore) this.#store.close();
	}
}

/** Build a manager spec (also for testing an unsaved draft). */
export function specFrom(server: StoredMcpServer, headers: Record<string, string>, env: Record<string, string>, oauthSecret?: string): McpServerSpec {
	const trust = server.trust === undefined ? {} : { trust: server.trust };
	const household = server.household === true ? { household: true } : {};
	const pick = (values: Record<string, string>, names: readonly string[]): Record<string, string> => {
		const out: Record<string, string> = {};
		for (const name of names) if (Object.hasOwn(values, name)) out[name] = values[name]!;
		return out;
	};
	if (server.transport === "http") {
		const auth: McpHttpAuthMode = server.auth ?? (server.headerNames.length > 0 ? "headers" : "none");
		const keptHeaders = auth === "headers" ? pick(headers, server.headerNames) : {};
		const oauth = auth === "oauth" ? { oauth: { ...server.oauth, ...(oauthSecret === undefined ? {} : { clientSecret: oauthSecret }) }, ...(server.cachedTools === undefined ? {} : { cachedTools: server.cachedTools }) } : {};
		return { name: server.name, kind: "http", enabled: server.enabled, auth, ...trust, ...household, ...oauth, config: { url: server.url!, ...(Object.keys(keptHeaders).length ? { headers: keptHeaders } : {}) } as never };
	}
	const keptEnv = pick(env, server.envNames);
	return { name: server.name, kind: "stdio", enabled: server.enabled, ...trust, ...household, ...(server.source === undefined ? {} : { source: server.source }), config: { command: server.command!, args: server.args ?? [], ...(Object.keys(keptEnv).length ? { env: keptEnv } : {}) } as never };
}

/** readOnlyHint ⇒ read, destructiveHint ⇒ destructive, else write. */
export function suggestedClass(annotations: { readOnlyHint?: unknown; destructiveHint?: unknown } | undefined): CommandClass {
	if (annotations?.destructiveHint === true) return "destructive"; // also when it says read-only too: the stricter hint wins
	if (annotations?.readOnlyHint === true) return "read";
	return "write";
}
