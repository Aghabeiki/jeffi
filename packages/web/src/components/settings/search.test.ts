import type { SearchMeta, SearchProviderId, SearchValues, SettingsView } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { MockSearch } from "../../mock/search.ts";
import { keyStatus, needsKey, SEARCH_PROVIDERS, searchDirty, searchDraft, searchProblems, searchProviderOption, searchSecrets, searchStatusLine, searchSummary, searchValues } from "./search-lib.ts";

const view = (values: SearchValues, meta: SearchMeta = { active: false }, secrets?: SettingsView["secrets"]): SettingsView<SearchValues> => ({ section: "search", revision: 0, values, meta: meta as never, ...(secrets ? { secrets } : {}) });
const off = searchDraft({ provider: "off" });

describe("Web search providers", () => {
	it("offers the curated list, off first, and only the keyed ones take a key", () => {
		expect(SEARCH_PROVIDERS.map((p) => p.id)).toEqual(["off", "exa-keyless", "searxng", "brave", "exa", "tavily", "perplexity", "gemini", "kagi", "jina"]);
		expect(SEARCH_PROVIDERS.filter((p) => p.keyed).map((p) => p.id)).toEqual(["brave", "exa", "tavily", "perplexity", "gemini", "kagi", "jina"]);
		expect(searchProviderOption("exa-keyless").hint).toBe("Sends your searches to Exa. No API key.");
	});

	it("maps the draft to values: SearXNG keeps its URL, the key never travels in values, optional numbers only when typed", () => {
		expect(searchValues({ ...off, provider: "searxng", url: " http://s:8080 " })).toEqual({ provider: "searxng", url: "http://s:8080" });
		expect(searchValues({ ...off, provider: "brave", apiKey: " brave-key-0123456789 ", url: "http://ignored" })).toEqual({ provider: "brave" });
		expect(searchValues({ ...off, provider: "exa-keyless", fetchTimeout: "45", maxInline: "50000" })).toEqual({ provider: "exa-keyless", fetchTimeoutSeconds: 45, maxInlineChars: 50000 });
		expect(searchDraft({ provider: "tavily", fetchTimeoutSeconds: 20 })).toMatchObject({ fetchTimeout: "20", maxInline: "" });
	});

	it("checks the URL, the key's shape and the two advanced ranges", () => {
		expect(searchProblems(off)).toEqual({});
		expect(searchProblems({ ...off, provider: "searxng" }).url).toMatch(/needs its URL/);
		expect(searchProblems({ ...off, provider: "searxng", url: "ftp://x" }).url).toMatch(/http/);
		expect(searchProblems({ ...off, provider: "brave", apiKey: "short" }).apiKey).toMatch(/does not look/);
		expect(searchProblems({ ...off, provider: "exa", apiKey: "exa-key-0123456789" })).toEqual({});
		expect(searchProblems({ ...off, fetchTimeout: "0" }).fetchTimeout).toMatch(/1 to 600/);
		expect(searchProblems({ ...off, maxInline: "999" }).maxInline).toMatch(/1000 to 200000/);
		expect(searchProblems({ ...off, fetchTimeout: "30", maxInline: "30000" })).toEqual({});
	});

	it("a keyed provider without a key is allowed but flagged: search stays off", () => {
		const exa = { ...off, provider: "exa" as const };
		expect(searchProblems(exa)).toEqual({});
		expect(needsKey(exa, false)).toBe(true);
		expect(needsKey(exa, true)).toBe(false);
		expect(needsKey({ ...exa, clearKey: true }, true)).toBe(true);
		expect(needsKey({ ...exa, apiKey: "exa-key-0123456789" }, false)).toBe(false);
		expect(needsKey({ ...off, provider: "exa-keyless" }, false)).toBe(false);
	});

	it("saves a key under the provider's field, removes it with null, keeps it by sending nothing", () => {
		expect(searchSecrets({ ...off, provider: "brave", apiKey: " brave-key-0123456789 " })).toEqual({ brave: "brave-key-0123456789" });
		expect(searchSecrets({ ...off, provider: "jina", clearKey: true })).toEqual({ jina: null });
		expect(searchSecrets({ ...off, provider: "kagi" })).toBeUndefined();
		expect(searchSecrets({ ...off, provider: "searxng", apiKey: "ignored-0123456789" })).toBeUndefined();
	});

	it("is dirty for a provider, URL, key or optional field change, and not for an untouched saved view", () => {
		const saved: SearchValues = { provider: "brave", fetchTimeoutSeconds: 30 };
		expect(searchDirty(saved, searchDraft(saved))).toBe(false);
		expect(searchDirty(saved, { ...searchDraft(saved), provider: "off" })).toBe(true);
		expect(searchDirty(saved, { ...searchDraft(saved), apiKey: "x" })).toBe(true);
		expect(searchDirty(saved, { ...searchDraft(saved), fetchTimeout: "" })).toBe(true);
		expect(searchDirty({ provider: "off" }, { ...off, provider: "searxng" })).toBe(true);
	});
});

describe("Web search status", () => {
	it("reads which keys are set from meta.keysSet, with last4 from the secrets", () => {
		const v = view({ provider: "brave" }, { active: true, keysSet: ["brave"] }, { brave: { set: true, last4: "6789" } });
		expect(keyStatus(v, "brave")).toEqual({ set: true, last4: "6789" });
		expect(keyStatus(v, "exa")).toEqual({ set: false });
		expect(keyStatus(view({ provider: "exa" }, { active: false, keysSet: [] }, { exa: { set: true, last4: "1111" } }), "exa")).toEqual({ set: false });
		expect(keyStatus(view({ provider: "exa" }, { active: false }, { exa: { set: true, last4: "1111" } }), "exa")).toEqual({ set: true, last4: "1111" });
	});

	it("says in one calm line what search is doing, surfacing a failed web-access server even when search is off", () => {
		const line = (provider: SearchProviderId, meta: SearchMeta | undefined, keySet = false) => searchStatusLine({ provider }, meta, keySet);
		expect(line("off", { active: false })).toMatchObject({ text: "Reading web pages works; search is off.", tone: "dim" });
		expect(line("off", { active: false, status: "failed", lastError: "spawn ENOENT" })).toMatchObject({ tone: "warn", detail: "spawn ENOENT" });
		expect(line("exa", { active: false, status: "failed", lastError: "spawn ENOENT" }, false)).toMatchObject({ tone: "warn", detail: "spawn ENOENT" });
		expect(line("exa", { active: false }).text).toBe("Exa (API key) needs a key; search stays off.");
		expect(line("exa", { active: true, status: "ready" }, true)).toMatchObject({ text: "Search is on, through Exa (API key).", tone: "ok" });
		expect(line("exa-keyless", { active: true, status: "ready" }).text).toBe("Search is on, through Exa (no key).");
		expect(line("brave", { active: false, status: "starting" }, true).text).toBe("Starting the web access server…");
		expect(line("brave", { active: false, status: "failed", lastError: "spawn ENOENT" }, true)).toMatchObject({ tone: "warn", detail: "spawn ENOENT" });
		expect(line("searxng", { active: false, problem: "its URL does not answer" }).text).toBe("Search is off: its URL does not answer.");
	});

	it("summarises the nav label cleanly and validates secrets in MockSearch", () => {
		expect(searchSummary(undefined)).toEqual({ text: "…" });
		expect(searchSummary(view({ provider: "off" }))).toEqual({ text: "off" });
		expect(searchSummary(view({ provider: "exa-keyless" }, { active: true, status: "ready" }))).toEqual({ text: "Exa" });
		expect(searchSummary(view({ provider: "exa" }, { active: false, keysSet: [] }))).toEqual({ text: "needs key", tone: "amber" });
		expect(searchSummary(view({ provider: "brave" }, { active: true, status: "ready", keysSet: ["brave"] }))).toEqual({ text: "Brave" });
		expect(searchSummary(view({ provider: "off" }, { active: false, status: "failed" }))).toEqual({ text: "error", tone: "amber" });

		const mock = new MockSearch();
		expect(mock.save({ values: { provider: "brave" }, secrets: { brave: "short" } }, 0)).toMatch(/does not look/);
		expect(mock.save({ values: { provider: "brave" }, secrets: { off: "valid-key-1234" } }, 0)).toMatch(/Unknown/);
		const saved = mock.save({ values: { provider: "brave" }, secrets: { brave: "brave-key-12345678" } }, 0);
		expect(typeof saved).toBe("object");
	});
});
