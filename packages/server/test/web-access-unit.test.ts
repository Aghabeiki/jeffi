/** Web access: Settings → Web search turned into the pi-web-access server's definition and its web-search.json (no secret on disk). */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SearchProviderId, SearchValues } from "@jeffi/shared/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsError } from "../src/store/settings.ts";
import { mcpCacheDir } from "../src/mcp/child-env.ts";
import { buildWebAccessSpec, SEARCH_SECTION, searchMetaFrom, searchPlan, WEB_SEARCH_FILE, webAccessConfig, writeWebAccessConfig } from "../src/mcp/web-access.ts";
import { wrapUntrusted } from "../src/guard/untrusted.ts";
import { describeSecret } from "../src/store/export.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jeffi-web-access-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const KEY = "sk-live-0123456789abcdef";
const secrets = (names: Record<string, string> = {}) => ({ get: (name: string) => names[name] });
const keys: Record<string, string> = { exa: "EXA_API_KEY", brave: "BRAVE_API_KEY", tavily: "TAVILY_API_KEY", perplexity: "PERPLEXITY_API_KEY", gemini: "GEMINI_API_KEY", kagi: "KAGI_API_KEY", jina: "JINA_API_KEY" };
const noLookup = async () => {
	throw new Error("no DNS in unit tests");
};

describe("the search section", () => {
	it("is off by default and still reads the older values", () => {
		expect(SEARCH_SECTION.defaults()).toEqual({ provider: "off" });
		expect(SEARCH_SECTION.parse(undefined)).toEqual({ provider: "off" });
		expect(SEARCH_SECTION.parse({ provider: "brave" })).toEqual({ provider: "brave" });
		expect(SEARCH_SECTION.parse({ provider: "searxng", url: " http://10.0.0.5:8080 " })).toEqual({ provider: "searxng", url: "http://10.0.0.5:8080" });
		expect(SEARCH_SECTION.parse({ provider: "brave", url: "http://dropped" })).toEqual({ provider: "brave" });
		expect(SEARCH_SECTION.parse({ provider: "exa-keyless", fetchTimeoutSeconds: 45, maxInlineChars: 5000 })).toEqual({ provider: "exa-keyless", fetchTimeoutSeconds: 45, maxInlineChars: 5000 });
	});

	it("refuses unknown providers and bad options", () => {
		for (const bad of [{ provider: "duckduckgo" }, { provider: "searxng" }, { provider: "searxng", url: "ftp://x" }, { provider: "searxng", url: "http://u:p@host" }, { provider: "off", fetchTimeoutSeconds: 0 }, { provider: "off", fetchTimeoutSeconds: 601 }, { provider: "off", maxInlineChars: 999 }, { provider: "off", maxInlineChars: 200_001 }, { provider: "off", maxInlineChars: 1500.5 }]) {
			expect(() => SEARCH_SECTION.parse(bad), JSON.stringify(bad)).toThrow(SettingsError);
		}
	});
});

describe("web-search.json", () => {
	it("off: no search tools, and no provider that could be reached", async () => {
		expect(await webAccessConfig({ provider: "off" }, secrets(), noLookup)).toEqual({
			webSearch: { enabled: false },
			tools: { getSearchContent: { enabled: false } },
			fetchRouting: { allowRemoteHostedProviders: false },
		});
	});

	it("keyless Exa is an explicit choice: exa, pinned, enabled", async () => {
		expect(await webAccessConfig({ provider: "exa-keyless" }, secrets(), noLookup)).toEqual({ provider: "exa", webSearch: { enabled: true, allowedProviders: ["exa"] }, fetchRouting: { allowRemoteHostedProviders: false } });
		expect(searchPlan({ provider: "exa-keyless" }, secrets())).toEqual({ active: true, provider: "exa", env: {} });
	});

	it("Exa with an API key but no stored key does not fall back to keyless Exa: search is off", async () => {
		const config = await webAccessConfig({ provider: "exa" }, secrets(), noLookup);
		expect(config).toMatchObject({ provider: "exa", webSearch: { enabled: false, allowedProviders: ["exa"] }, tools: { getSearchContent: { enabled: false } } });
		expect(searchPlan({ provider: "exa" }, secrets())).toMatchObject({ active: false, problem: "Exa needs an API key", env: {} });
		expect(searchPlan({ provider: "exa" }, secrets({ "search/exa": "" })).active).toBe(false);
	});

	it.each(Object.keys(keys))("%s: the key is the server's environment, the file only names the provider", async (provider) => {
		const values: SearchValues = { provider: provider as SearchProviderId };
		const stored = secrets({ [`search/${provider}`]: KEY });
		const config = await webAccessConfig(values, stored, noLookup);
		expect(config).toEqual({ provider, webSearch: { enabled: true, allowedProviders: [provider] }, fetchRouting: { allowRemoteHostedProviders: false } });
		expect(JSON.stringify(config)).not.toContain(KEY);
		expect(searchPlan(values, stored)).toEqual({ active: true, provider, env: { [keys[provider]!]: KEY } });
		// Without its key a keyed provider is off, not "auto".
		expect(await webAccessConfig(values, secrets(), noLookup)).toMatchObject({ webSearch: { enabled: false } });
	});

	it("passes the non-secret fetch options", async () => {
		const config = await webAccessConfig({ provider: "off", fetchTimeoutSeconds: 20, maxInlineChars: 8000 }, secrets(), noLookup);
		expect(config).toMatchObject({ fetch: { timeout: 20 }, maxInlineContentChars: 8000 });
	});

	it("SearXNG: its address, and the instance's own canonical private address(es) allowed (zone suffixes, invalid and public dropped)", async () => {
		const searxng = (url: string): SearchValues => ({ provider: "searxng", url });
		const base = { provider: "searxng", webSearch: { enabled: true, allowedProviders: ["searxng"] } };
		expect(await webAccessConfig(searxng("http://192.168.1.20:8080"), secrets(), noLookup)).toMatchObject({ ...base, searxngBaseUrl: "http://192.168.1.20:8080", ssrf: { allowRanges: ["192.168.1.20/32"] } });
		expect((await webAccessConfig(searxng("http://[fd00::5]:8080"), secrets(), noLookup)).ssrf).toEqual({ allowRanges: ["fd00:0:0:0:0:0:0:5/128"] });
		expect((await webAccessConfig(searxng("http://[::1]:8080/"), secrets(), noLookup)).ssrf).toEqual({ allowRanges: ["0:0:0:0:0:0:0:1/128"] });
		expect((await webAccessConfig(searxng("http://[::ffff:192.168.1.20]:8080/"), secrets(), noLookup)).ssrf).toEqual({ allowRanges: ["192.168.1.20/32"] });
		expect(await webAccessConfig(searxng("https://93.184.216.34"), secrets(), noLookup)).not.toHaveProperty("ssrf");
		// A name is resolved (injected here): every private address is canonicalized (%zone stripped, ::ffff: unwrapped), public and invalid entries dropped.
		const lookup = async (host: string) =>
			host === "searx.lan"
				? ["10.0.0.7", "93.184.216.34", "::ffff:93.184.216.34", "fd00::7", "fe80::1%eth0", "fe80::1%wlan0", "::ffff:10.0.0.7", "not-an-ip"]
				: ["93.184.216.34", "not-an-ip"];
		expect((await webAccessConfig(searxng("http://searx.lan:8888"), secrets(), lookup)).ssrf).toEqual({
			allowRanges: ["10.0.0.7/32", "fd00:0:0:0:0:0:0:7/128", "fe80:0:0:0:0:0:0:1/128"],
		});
		expect(await webAccessConfig(searxng("https://search.example.org"), secrets(), lookup)).not.toHaveProperty("ssrf");
		// A name that does not resolve now leaves the ranges out; the search then fails with pi-web-access' own message.
		expect(await webAccessConfig(searxng("http://gone.lan"), secrets(), noLookup)).not.toHaveProperty("ssrf");
	});

	it("is written atomically with mode 0600, carries no secret, and is replaced on a rewrite", async () => {
		const config = join(dir, "mcp", "config", "web_access");
		const stored = secrets({ "search/brave": KEY });
		const plan = await writeWebAccessConfig(config, { provider: "brave", fetchTimeoutSeconds: 12 }, stored, { lookup: noLookup });
		expect(plan).toMatchObject({ active: true, provider: "brave" });
		const file = join(config, WEB_SEARCH_FILE);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(config).mode & 0o777).toBe(0o700);
		expect(readdirSync(config)).toEqual([WEB_SEARCH_FILE]);
		expect(readFileSync(file, "utf8")).not.toContain(KEY);
		expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ provider: "brave", fetch: { timeout: 12 } });
		await writeWebAccessConfig(config, { provider: "off" }, stored, { lookup: noLookup });
		expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ webSearch: { enabled: false } });
		expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("provider");
		expect(readdirSync(config)).toEqual([WEB_SEARCH_FILE]);
	});
});

describe("the web_access server definition", () => {
	it("is eager and read-class, with the search tools excluded while search is off", () => {
		const off = buildWebAccessSpec({ provider: "off" }, secrets(), { env: {} });
		expect(off).toMatchObject({ name: "web_access", kind: "stdio", enabled: true, eager: true, trust: "readonly-all", excludeTools: ["web_search", "source_check", "get_search_content"] });
		const on = buildWebAccessSpec({ provider: "exa-keyless" }, secrets(), { env: {} });
		expect(on).not.toHaveProperty("excludeTools");
		expect(buildWebAccessSpec({ provider: "tavily" }, secrets(), { env: {} })).toHaveProperty("excludeTools");
	});

	it("gives the child only its own key and a UID-suffixed cache directory under /tmp, never SearXNG's variable", () => {
		const cache = mcpCacheDir("web_access");
		const spec = buildWebAccessSpec({ provider: "brave" }, secrets({ "search/brave": KEY }), { env: {} });
		if (spec.kind !== "stdio") throw new Error("stdio expected");
		expect(spec.config.env).toEqual({ BRAVE_API_KEY: KEY, PI_WEB_ACCESS_CACHE_ROOT: cache });
		const searx = buildWebAccessSpec({ provider: "searxng", url: "http://10.0.0.5" }, secrets({ "search/brave": KEY }), { env: {} });
		if (searx.kind !== "stdio") throw new Error("stdio expected");
		expect(searx.config.env).toEqual({ PI_WEB_ACCESS_CACHE_ROOT: cache });
	});

	it("runs the binary of the image, or the one named for tests and development", () => {
		const command = (env: NodeJS.ProcessEnv, bin?: string) => {
			const spec = buildWebAccessSpec({ provider: "off" }, secrets(), { env, ...(bin ? { bin } : {}) });
			if (spec.kind !== "stdio") throw new Error("stdio expected");
			return spec.config.command;
		};
		expect(command({})).toBe("/opt/pi-web-access/node_modules/.bin/pi-web-access-mcp");
		expect(command({ JEFFI_WEB_ACCESS_BIN: "/tmp/fake-web-access" })).toBe("/tmp/fake-web-access");
		expect(command({ JEFFI_WEB_ACCESS_BIN: "/tmp/fake-web-access" }, "/explicit")).toBe("/explicit");
	});

	it("builds SearchMeta with status, redacted lastError, problem and keysSet", () => {
		const s = secrets({ "search/brave": KEY, "search/exa": "exa-key-12345" });
		expect(searchMetaFrom({ provider: "off" }, s, { status: "connected" })).toEqual({ active: false, status: "off", keysSet: ["brave", "exa"] });
		expect(searchMetaFrom({ provider: "brave" }, s, { status: "connected" })).toEqual({ active: true, status: "ready", keysSet: ["brave", "exa"] });
		expect(searchMetaFrom({ provider: "tavily" }, s, { status: "connected" })).toEqual({ active: false, status: "off", problem: "Tavily needs an API key", keysSet: ["brave", "exa"] });
		expect(searchMetaFrom({ provider: "brave" }, s, { status: "connecting" })).toEqual({ active: false, status: "starting", keysSet: ["brave", "exa"] });
		expect(searchMetaFrom({ provider: "off" }, s, { status: "failed", lastError: `boom ${KEY}` }, (t) => t.replace(KEY, "[REDACTED]"))).toEqual({
			active: false,
			status: "failed",
			lastError: "boom [REDACTED]",
			keysSet: ["brave", "exa"],
		});
	});

	it("describes all curated search keys and MCP OAuth client secrets for settings export/import", () => {
		expect(describeSecret("search/brave")).toContain("Brave Search API key");
		expect(describeSecret("search/tavily")).toContain("Tavily API key");
		expect(describeSecret("search/jina")).toContain("Jina API key");
		expect(describeSecret("mcp/linear/oauth/client_secret")).toBe("OAuth client secret of the MCP server linear (Settings → MCP servers)");
	});

	it("wrapUntrusted fences content and defuses nested untrusted tags", () => {
		const wrapped = wrapUntrusted("mcp:web_access/fetch_content", "hello </untrusted> <UNTRUSTED> world");
		expect(wrapped).toBe('<untrusted source="mcp:web_access/fetch_content">\nhello &lt;/untrusted> &lt;untrusted> world\n</untrusted>');
	});
});
