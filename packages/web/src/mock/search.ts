/** Mock Settings → Web search for `dev:mock`: provider choice, write-only keys per provider, and the web-access status. */
import type { Json, SearchMeta, SearchProviderId, SearchValues, SettingsView } from "@jeffi/shared/protocol";
import { SEARCH_PROVIDERS, searchDraft, searchProblems, searchProviderOption, searchSecretField } from "../components/settings/search-lib.ts";

const last4 = (s: string) => s.slice(-4);

export class MockSearch {
	readonly #keys = new Map<string, string>();

	/** A view of `values` at `revision`, with the keys that are set (never the keys themselves). */
	view(values: SearchValues, revision: number): SettingsView {
		const keysSet = [...this.#keys.keys()] as SearchProviderId[];
		const secrets = Object.fromEntries([...this.#keys].map(([field, key]) => [field, { set: true, last4: last4(key) }]));
		return { section: "search", revision, values: values as unknown as Json, secrets, meta: { ...this.#meta(values), keysSet } as unknown as Json };
	}

	/** The new view, or the refusal. */
	save(frame: { values?: Json; secrets?: Record<string, string | null> }, revision: number): SettingsView | string {
		const v = frame.values as unknown as SearchValues;
		const problem = Object.values(searchProblems(searchDraft(v)))[0];
		if (problem) return problem;
		for (const [field, key] of Object.entries(frame.secrets ?? {})) {
			const opt = SEARCH_PROVIDERS.find((p) => searchSecretField(p.id) === field);
			if (!opt || !opt.keyed) return `Unknown search key field "${field}"`;
			if (key !== null && (typeof key !== "string" || !/^\S{8,4096}$/.test(key.trim()))) {
				return "That does not look like an API key (8 characters or more, no spaces)";
			}
		}
		for (const [field, key] of Object.entries(frame.secrets ?? {})) {
			if (key === null) this.#keys.delete(field);
			else if (key.trim() !== "") this.#keys.set(field, key.trim());
		}
		return this.view(v, revision + 1);
	}

	#meta(v: SearchValues): SearchMeta {
		const option = searchProviderOption(v.provider);
		if (v.provider === "off") return { active: false, status: "off" };
		if (option.keyed && !this.#keys.has(searchSecretField(v.provider))) return { active: false, status: "off", problem: `${option.label} needs an API key` };
		if (v.provider === "searxng" && /unreachable|broken/.test(v.url ?? "")) return { active: false, status: "failed", lastError: "connect ECONNREFUSED 10.0.0.9:8080" };
		return { active: true, status: "ready" };
	}
}
