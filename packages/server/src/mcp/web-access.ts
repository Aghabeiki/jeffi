/**
 * Web access: web search and page fetching through the official `pi-web-access` MCP server, installed in the image
 * (`/opt/pi-web-access`) and run by `McpManager` as a built-in server (`web_access`, hidden from Settings → MCP servers).
 * Settings → Web search is its only configuration:
 *
 * - section `search`: the provider (off until the owner picks one), the SearXNG address, two fetch options.
 * - secrets `search/<provider>`: that provider's API key (write-only). A key reaches the server only as an environment
 *   variable (`BRAVE_API_KEY`, ...); it is never written to `web-search.json`, whose `*ApiKey` values pi-web-access would run
 *   as shell commands or read from the environment.
 * - `web-search.json` in the server's config directory (`PI_CODING_AGENT_DIR`): everything non-secret, written atomically 0600.
 *   pi-web-access reads it once at start, so the manager restarts the server after every rewrite.
 *
 * "Off" is not "auto": with no provider pi-web-access falls back to keyless Exa, so off (and a keyed provider whose key is
 * missing, Exa included) switches the search tools off in the config instead. `web_search`, `source_check` and
 * `get_search_content` are then neither listed by the server nor registered here; `fetch_content` stays.
 */
import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import type { McpServerStatus, SearchMeta, SearchProviderId, SearchStatus, SearchValues } from "@jeffi/shared/protocol";
import { canonicalIp, isPublicAddress } from "../net/ssrf.ts";
import { defineSection, SettingsError } from "../store/settings.ts";
import { mcpCacheDir } from "./child-env.ts";
import { type McpServerSpec, WEB_ACCESS_SERVER } from "./config.ts";

export const SEARCH_PROVIDERS: readonly SearchProviderId[] = ["off", "exa-keyless", "searxng", "brave", "exa", "tavily", "perplexity", "gemini", "kagi", "jina"];
/** pi-web-access' API key variable of each provider that takes a key. */
const KEY_ENV = { exa: "EXA_API_KEY", brave: "BRAVE_API_KEY", tavily: "TAVILY_API_KEY", perplexity: "PERPLEXITY_API_KEY", gemini: "GEMINI_API_KEY", kagi: "KAGI_API_KEY", jina: "JINA_API_KEY" } as const;
export type KeyedSearchProvider = keyof typeof KEY_ENV;
export const KEYED_SEARCH_PROVIDERS = ["brave", "exa", "tavily", "perplexity", "gemini", "kagi", "jina"] as const satisfies readonly KeyedSearchProvider[];
export const KEYED_SEARCH_LABELS: Record<KeyedSearchProvider, string> = { exa: "Exa", brave: "Brave", tavily: "Tavily", perplexity: "Perplexity", gemini: "Gemini", kagi: "Kagi", jina: "Jina" };
/** The tools that search; the fetch tool is the only one left while search is off. */
const SEARCH_TOOLS = ["web_search", "source_check", "get_search_content"];
export const WEB_SEARCH_FILE = "web-search.json";
const DEFAULT_BIN = "/opt/pi-web-access/node_modules/.bin/pi-web-access-mcp";

export function isKeyedSearchProvider(provider: string): provider is KeyedSearchProvider {
	return (KEYED_SEARCH_PROVIDERS as readonly string[]).includes(provider);
}

/** The secret that holds a provider's API key (`search/brave` keeps its old name). */
export const searchSecret = (provider: KeyedSearchProvider): string => `search/${provider}`;

export const SEARCH_SECTION = defineSection<SearchValues>({
	id: "search",
	defaults: () => ({ provider: "off" }),
	parse(raw) {
		const r = (raw ?? {}) as Partial<SearchValues>;
		const provider = r.provider ?? "off";
		if (!SEARCH_PROVIDERS.includes(provider)) throw new SettingsError(`search provider: ${SEARCH_PROVIDERS.join(", ")}`);
		const out: SearchValues = { provider };
		if (provider === "searxng") out.url = searxngUrl(r.url);
		if (r.fetchTimeoutSeconds !== undefined) {
			if (typeof r.fetchTimeoutSeconds !== "number" || !Number.isFinite(r.fetchTimeoutSeconds) || r.fetchTimeoutSeconds <= 0 || r.fetchTimeoutSeconds > 600) throw new SettingsError("page fetch timeout: 1 to 600 seconds");
			out.fetchTimeoutSeconds = r.fetchTimeoutSeconds;
		}
		if (r.maxInlineChars !== undefined) {
			if (typeof r.maxInlineChars !== "number" || !Number.isInteger(r.maxInlineChars) || r.maxInlineChars < 1000 || r.maxInlineChars > 200_000) throw new SettingsError("characters of a page returned inline: 1000 to 200000");
			out.maxInlineChars = r.maxInlineChars;
		}
		return out;
	},
});

function searxngUrl(value: unknown): string {
	if (typeof value !== "string" || !/^https?:\/\/[^\s/?#][^\s]*$/.test(value.trim())) throw new SettingsError("SearXNG needs its URL (http:// or https://)");
	const url = value.trim();
	if (url.length > 500) throw new SettingsError("the SearXNG URL is too long");
	try {
		const u = new URL(url);
		if (u.username !== "" || u.password !== "") throw new SettingsError("the SearXNG URL must not contain credentials");
	} catch (error) {
		if (error instanceof SettingsError) throw error;
		throw new SettingsError("the SearXNG URL is not a valid URL");
	}
	return url;
}

/** Where the stored API keys are read from (the settings store's secrets). */
export interface SearchSecrets {
	get(name: string): string | undefined;
}

/** What the settings amount to: whether search is on, why not, which provider, and the environment the server needs. */
export interface SearchPlan {
	active: boolean;
	/** Why a chosen provider is not active (a keyed provider without its key). */
	problem?: string;
	/** pi-web-access' name of the chosen provider (absent: off). */
	provider?: string;
	/** API key variables for the server (only a keyed provider's own). */
	env: Record<string, string>;
}

export function searchPlan(values: SearchValues, secrets: SearchSecrets): SearchPlan {
	const { provider } = values;
	if (provider === "off") return { active: false, env: {} };
	if (provider === "exa-keyless") return { active: true, provider: "exa", env: {} };
	if (provider === "searxng") return { active: true, provider: "searxng", env: {} };
	const key = secrets.get(searchSecret(provider));
	if (key === undefined || key === "") return { active: false, provider, problem: `${KEYED_SEARCH_LABELS[provider]} needs an API key`, env: {} };
	return { active: true, provider, env: { [KEY_ENV[provider]]: key } };
}

/** View metadata (`SearchMeta`) for Settings → Web search from the saved values, stored secrets, and live `web_access` server state. */
export function searchMetaFrom(
	values: SearchValues,
	secrets: SearchSecrets,
	server: { status: McpServerStatus; lastError?: string; tools?: readonly unknown[] } | undefined,
	redact: (text: string) => string = (t) => t,
): SearchMeta {
	const plan = searchPlan(values, secrets);
	const keysSet: SearchProviderId[] = KEYED_SEARCH_PROVIDERS.filter((p) => {
		const v = secrets.get(searchSecret(p));
		return v !== undefined && v !== "";
	});
	const srvStatus = server?.status;
	const failed = srvStatus === "failed" || (srvStatus === "reconnecting" && (server?.tools?.length ?? 0) === 0 && server?.lastError !== undefined);
	const starting = !failed && (srvStatus === "connecting" || srvStatus === "reconnecting");
	const status: SearchStatus = failed ? "failed" : starting ? "starting" : plan.active && srvStatus === "connected" ? "ready" : "off";
	return {
		active: plan.active && status === "ready",
		...(plan.problem === undefined ? {} : { problem: plan.problem }),
		status,
		...(server?.lastError ? { lastError: redact(server.lastError) } : {}),
		keysSet,
	};
}

/** The server's binary: `JEFFI_WEB_ACCESS_BIN` (tests, development), else the one installed in the image. */
function webAccessBin(env: NodeJS.ProcessEnv): string {
	return env.JEFFI_WEB_ACCESS_BIN || DEFAULT_BIN;
}

/** The manager's definition of the built-in server for these settings. The API key (if any) is its only secret, and only in its environment. */
export function buildWebAccessSpec(values: SearchValues, secrets: SearchSecrets, paths: { bin?: string; env?: NodeJS.ProcessEnv } = {}): McpServerSpec {
	const plan = searchPlan(values, secrets);
	return {
		name: WEB_ACCESS_SERVER,
		kind: "stdio",
		enabled: true,
		eager: true,
		// Its tools only read the web: they run without asking, like a `read` tool (Settings → Policy still overrides).
		trust: "readonly-all",
		description: "Web search and page fetching",
		...(plan.active ? {} : { excludeTools: SEARCH_TOOLS }),
		config: { command: paths.bin ?? webAccessBin(paths.env ?? process.env), args: [], env: { ...plan.env, PI_WEB_ACCESS_CACHE_ROOT: mcpCacheDir(WEB_ACCESS_SERVER) } } as never,
	};
}

type Lookup = (host: string) => Promise<readonly string[]>;
const resolveAll: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);

/** pi-web-access refuses private addresses (SearXNG included) unless listed: the instance's own canonical private address(es), as host ranges. */
async function allowedRanges(url: string, lookup: Lookup): Promise<string[]> {
	const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
	let addresses: readonly string[];
	if (canonicalIp(host) !== undefined) addresses = [host];
	else {
		try {
			addresses = await lookup(host);
		} catch {
			return []; // unresolvable now: searching then fails with its own error until it resolves
		}
	}
	const ranges = new Set<string>();
	for (const raw of addresses) {
		const ip = canonicalIp(raw);
		if (ip === undefined || isPublicAddress(ip)) continue;
		ranges.add(`${ip}/${isIP(ip) === 6 ? 128 : 32}`);
	}
	return [...ranges];
}

/** The non-secret contents of `web-search.json` for these settings. */
export async function webAccessConfig(values: SearchValues, secrets: SearchSecrets, lookup: Lookup = resolveAll): Promise<Record<string, unknown>> {
	const plan = searchPlan(values, secrets);
	const config: Record<string, unknown> = {
		...(plan.provider === undefined ? {} : { provider: plan.provider }),
		webSearch: { enabled: plan.active, ...(plan.provider === undefined ? {} : { allowedProviders: [plan.provider] }) },
		...(plan.active ? {} : { tools: { getSearchContent: { enabled: false } } }),
		// Page addresses are never sent to a hosted reader service.
		fetchRouting: { allowRemoteHostedProviders: false },
		...(values.fetchTimeoutSeconds === undefined ? {} : { fetch: { timeout: values.fetchTimeoutSeconds } }),
		...(values.maxInlineChars === undefined ? {} : { maxInlineContentChars: values.maxInlineChars }),
	};
	if (plan.active && values.provider === "searxng" && values.url !== undefined) {
		config.searxngBaseUrl = values.url;
		const ranges = await allowedRanges(values.url, lookup);
		if (ranges.length > 0) config.ssrf = { allowRanges: ranges };
	}
	return config;
}

/** Write `<dir>/web-search.json` (atomically, 0600; no secret in it). The server must be restarted to read it. Returns what the settings amount to. */
export async function writeWebAccessConfig(dir: string, values: SearchValues, secrets: SearchSecrets, options: { lookup?: Lookup } = {}): Promise<SearchPlan> {
	const config = await webAccessConfig(values, secrets, options.lookup);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const target = join(dir, WEB_SEARCH_FILE);
	const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
	await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	await rename(temp, target);
	return searchPlan(values, secrets);
}
