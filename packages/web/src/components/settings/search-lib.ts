/**
 * Pure helpers of Settings → Web search: the curated providers of the built-in web-access server (pi-web-access), the form
 * draft, validation (the server checks again) and the status line. Keys are write-only: the view only says which are set.
 */
import type { SearchMeta, SearchProviderId, SearchValues, SettingsView } from "@jeffi/shared/protocol";
import { rangeProblem, urlProblem, wholeNumber } from "./owner-lib.ts";

export interface SearchProviderOption {
	id: SearchProviderId;
	label: string;
	hint: string;
	/** Takes a write-only API key. */
	keyed: boolean;
}

export const SEARCH_PROVIDERS: readonly SearchProviderOption[] = [
	{ id: "off", label: "Off", hint: "No search. The agent can still read web pages you give it.", keyed: false },
	{ id: "exa-keyless", label: "Exa, no key", hint: "Sends your searches to Exa. No API key.", keyed: false },
	{ id: "searxng", label: "SearXNG", hint: "Your own SearXNG instance (its URL, with JSON output enabled).", keyed: false },
	{ id: "brave", label: "Brave Search", hint: "Brave's search API. Needs an API key.", keyed: true },
	{ id: "exa", label: "Exa (API key)", hint: "Exa with your own key. Without a key search stays off.", keyed: true },
	{ id: "tavily", label: "Tavily", hint: "Tavily's search API. Needs an API key.", keyed: true },
	{ id: "perplexity", label: "Perplexity", hint: "Perplexity's search API. Needs an API key.", keyed: true },
	{ id: "gemini", label: "Gemini", hint: "Google Gemini with search grounding. Needs an API key.", keyed: true },
	{ id: "kagi", label: "Kagi", hint: "Kagi's search API. Needs an API key.", keyed: true },
	{ id: "jina", label: "Jina", hint: "Jina's search API. Needs an API key.", keyed: true },
];

export function searchProviderOption(id: SearchProviderId): SearchProviderOption {
	return SEARCH_PROVIDERS.find((p) => p.id === id) ?? SEARCH_PROVIDERS[0]!;
}

/** The `secrets` field a provider's key is saved under in a `settings_save` (the provider id; the server stores it as `search/<id>`). */
export function searchSecretField(provider: SearchProviderId): string {
	return provider;
}

/** The pi-web-access limits the optional fields are checked against. */
export const FETCH_TIMEOUT_RANGE = [1, 600] as const;
export const MAX_INLINE_RANGE = [1000, 200_000] as const;

export interface SearchDraft {
	provider: SearchProviderId;
	url: string;
	/** A typed new key for the chosen provider ("" keeps the stored one). */
	apiKey: string;
	clearKey: boolean;
	/** "" = the server's default. */
	fetchTimeout: string;
	maxInline: string;
}

export function searchDraft(v: SearchValues): SearchDraft {
	return { provider: v.provider, url: v.url ?? "", apiKey: "", clearKey: false, fetchTimeout: v.fetchTimeoutSeconds === undefined ? "" : String(v.fetchTimeoutSeconds), maxInline: v.maxInlineChars === undefined ? "" : String(v.maxInlineChars) };
}

export type SearchProblems = Partial<Record<"url" | "apiKey" | "fetchTimeout" | "maxInline", string>>;

export function searchProblems(d: SearchDraft): SearchProblems {
	const out: SearchProblems = {};
	if (d.provider === "searxng") {
		const p = d.url.trim() === "" ? "SearXNG needs its URL" : urlProblem("SearXNG URL", d.url);
		if (p) out.url = p;
	}
	const key = d.apiKey.trim();
	if (searchProviderOption(d.provider).keyed && key !== "" && !/^\S{8,4096}$/.test(key)) out.apiKey = "That does not look like an API key (8 characters or more, no spaces)";
	if (d.fetchTimeout.trim() !== "") {
		const p = rangeProblem("Fetch timeout", d.fetchTimeout, FETCH_TIMEOUT_RANGE[0], FETCH_TIMEOUT_RANGE[1]);
		if (p) out.fetchTimeout = p;
	}
	if (d.maxInline.trim() !== "") {
		const p = rangeProblem("Inline characters", d.maxInline, MAX_INLINE_RANGE[0], MAX_INLINE_RANGE[1]);
		if (p) out.maxInline = p;
	}
	return out;
}

/** The chosen provider needs a key and none will be stored after this save: search stays off (saving is allowed). */
export function needsKey(d: SearchDraft, keySet: boolean): boolean {
	return searchProviderOption(d.provider).keyed && d.apiKey.trim() === "" && (!keySet || d.clearKey);
}

export function searchDirty(v: SearchValues, d: SearchDraft): boolean {
	const saved = searchDraft(v);
	return d.provider !== v.provider || (d.provider === "searxng" && d.url.trim() !== saved.url) || d.apiKey !== "" || d.clearKey || d.fetchTimeout.trim() !== saved.fetchTimeout || d.maxInline.trim() !== saved.maxInline;
}

/** The `values` a search save sends; the key travels as a `secrets` entry instead. */
export function searchValues(d: SearchDraft): SearchValues {
	const timeout = wholeNumber(d.fetchTimeout);
	const inline = wholeNumber(d.maxInline);
	return { provider: d.provider, ...(d.provider === "searxng" ? { url: d.url.trim() } : {}), ...(timeout === undefined ? {} : { fetchTimeoutSeconds: timeout }), ...(inline === undefined ? {} : { maxInlineChars: inline }) };
}

/** The `secrets` of a save: a typed key sets it, "Remove" deletes it, otherwise nothing (the stored key is kept). */
export function searchSecrets(d: SearchDraft): Record<string, string | null> | undefined {
	if (!searchProviderOption(d.provider).keyed) return undefined;
	const key = d.apiKey.trim();
	if (key !== "") return { [searchSecretField(d.provider)]: key };
	return d.clearKey ? { [searchSecretField(d.provider)]: null } : undefined;
}

/** Whether a provider's key is stored, and its last four characters (`meta.keysSet` is the authority; the view's secrets carry `last4`). */
export function keyStatus(view: Pick<SettingsView, "secrets" | "meta">, provider: SearchProviderId): { set: boolean; last4?: string } {
	const meta = view.meta as unknown as SearchMeta | undefined;
	const secret = view.secrets?.[searchSecretField(provider)];
	const set = meta?.keysSet !== undefined ? meta.keysSet.includes(provider) : secret?.set === true;
	return { set, ...(set && secret?.last4 ? { last4: secret.last4 } : {}) };
}

export interface SearchStatusLine {
	text: string;
	tone: "ok" | "warn" | "dim";
	/** The last start or tool error, when there is one. */
	detail?: string;
}

const NAV_LABELS: Record<SearchProviderId, string> = {
	off: "off",
	"exa-keyless": "Exa",
	searxng: "SearXNG",
	brave: "Brave",
	exa: "Exa",
	tavily: "Tavily",
	perplexity: "Perplexity",
	gemini: "Gemini",
	kagi: "Kagi",
	jina: "Jina",
};

/** One-word summary for the Settings section menu (`SettingsDialog.tsx`). */
export function searchSummary(view: SettingsView<unknown> | undefined): { text: string; tone?: "amber" | "green" } {
	if (view === undefined || view.values === undefined) return { text: "…" };
	const saved = view.values as SearchValues;
	const meta = view.meta as unknown as SearchMeta | undefined;
	const option = searchProviderOption(saved.provider);
	if (meta?.status === "failed") return { text: "error", tone: "amber" };
	if (saved.provider === "off") return { text: "off" };
	if (option.keyed && !keyStatus(view, saved.provider).set) return { text: "needs key", tone: "amber" };
	if (meta?.problem && !meta?.active && meta?.status !== "ready") return { text: "off", tone: "amber" };
	return { text: NAV_LABELS[saved.provider] ?? option.label };
}

/** What the web-access server is doing for the saved settings, in one calm sentence. */
export function searchStatusLine(saved: SearchValues, meta: SearchMeta | undefined, keySet: boolean): SearchStatusLine {
	const option = searchProviderOption(saved.provider);
	const detail = meta?.lastError ? { detail: meta.lastError } : {};
	if (meta?.status === "failed") return { text: "The web access server could not start. Page reading and search are unavailable.", tone: "warn", ...detail };
	if (saved.provider === "off") return { text: "Reading web pages works; search is off.", tone: "dim", ...detail };
	if (option.keyed && !keySet) return { text: `${option.label} needs a key; search stays off.`, tone: "warn" };
	if (meta?.status === "starting") return { text: "Starting the web access server…", tone: "dim" };
	if (meta?.status === "ready" || meta?.active) return { text: saved.provider === "exa-keyless" ? "Search is on, through Exa (no key)." : `Search is on, through ${option.label}.`, tone: "ok", ...detail };
	if (meta?.problem) return { text: `Search is off: ${meta.problem}.`, tone: "warn", ...detail };
	return { text: "Search is off.", tone: "dim", ...detail };
}
