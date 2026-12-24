/**
 * Settings → Web search: which provider the built-in web-access server uses (off until the owner chooses one), its API key
 * (write-only: stored in the settings database, an owner-only file, and redacted from logs and frames; the screen only
 * learns that one is set), and the page-reading limits. Saved with the section's revision like every owner screen.
 */
import type { Json, SearchMeta, SearchValues, SettingsView } from "@jeffi/shared/protocol";
import { useAppState, useController } from "../../hooks.ts";
import { Loaded, SaveBar, Section, useDraft, useSaver } from "./owner-ui.tsx";
import { keyStatus, needsKey, SEARCH_PROVIDERS, type SearchDraft, searchDirty, searchDraft, searchProblems, searchSecrets, searchStatusLine, searchValues } from "./search-lib.ts";
import { Field } from "./SettingsSheet.tsx";
import "./owner.css";

export function SearchForm() {
	const view = useAppState((s) => s.settingsViews.search as SettingsView<SearchValues> | undefined);
	return <Loaded section="search" what="the Web search settings" view={view}>{(v) => <SearchBody view={v} />}</Loaded>;
}

function SearchBody({ view }: { view: SettingsView<SearchValues> }) {
	const ctl = useController();
	const saver = useSaver();
	const [d, setD, reset, adopt] = useDraft(view, (v) => searchDraft(v.values), (v, x) => searchDirty(v.values, x));
	const dirty = searchDirty(view.values, d);
		const key = keyStatus(view, d.provider);
	const problems = searchProblems(d);
	const meta = view.meta as unknown as SearchMeta | undefined;
	const status = searchStatusLine(view.values, meta, keyStatus(view, view.values.provider).set);
	const set = (patch: Partial<SearchDraft>) => setD((x) => ({ ...x, ...patch }));
	return (
		<>
			<Section title="Search provider" hint="Search is off until you choose a provider. Reading a web page works either way. A change applies as soon as you save.">
				<p className={`search-status ${status.tone === "warn" ? "amber" : status.tone === "ok" ? "green" : "dim"}`} role="status" data-testid="search-status">
					{status.text}
					{status.detail && <span className="dim small"> Last error: {status.detail}</span>}
				</p>
				<div className="owner-choices" role="radiogroup" aria-label="Search provider">
					{SEARCH_PROVIDERS.map((p) => (
						<div key={p.id} className="search-choice">
							<label className={`owner-choice ${d.provider === p.id ? "owner-choice-on" : ""}`}>
								<input type="radio" name="search-provider" checked={d.provider === p.id} onChange={() => set({ provider: p.id, apiKey: "", clearKey: false })} data-testid={`search-provider-${p.id}`} />
								<span className="owner-choice-label">{p.label}</span>
								<span className="dim small">{p.hint}</span>
							</label>
							{d.provider === p.id && p.id === "searxng" && (
								<Field label="SearXNG URL" hint="For example http://searxng.lan:8080" error={dirty ? problems.url : undefined} id="search-url">
									<input id="search-url" type="url" value={d.url} onChange={(e) => set({ url: e.target.value })} spellCheck={false} autoComplete="off" data-testid="search-url" />
								</Field>
							)}
							{d.provider === p.id && p.keyed && (
								<Field
									label="API key"
									hint={
										key.set && !d.clearKey
											? `A key is saved (…${key.last4 ?? "····"}). Leave this empty to keep it, or paste a new one to replace it.`
											: d.clearKey
												? "The saved key will be removed when you save."
												: "Paste the key. It is stored in the settings database (an owner-only file), write-only and redacted: it is never shown again."
									}
									error={dirty ? problems.apiKey : undefined}
									id="search-key"
								>
									<input id="search-key" type="password" value={d.apiKey} onChange={(e) => set({ apiKey: e.target.value, clearKey: false })} autoComplete="off" spellCheck={false} placeholder={key.set && !d.clearKey ? "unchanged" : ""} data-testid="search-key" />
									{key.set && (
										<button type="button" className="link-btn link-quiet" onClick={() => set({ clearKey: !d.clearKey, apiKey: "" })} data-testid="search-clear-key">
											{d.clearKey ? "Keep the saved key" : "Remove the saved key"}
										</button>
									)}
									{needsKey(d, key.set) && (
										<span className="amber small" data-testid="search-needs-key">
											Needs a key; search stays off.
										</span>
									)}
								</Field>
							)}
							{d.provider === p.id && p.id === "exa-keyless" && (
								<p className="amber small" data-testid="search-exa-note">
									Every search is sent to Exa, without an account.
								</p>
							)}
						</div>
					))}
				</div>
			</Section>
			<details className="policy-advanced" data-testid="search-advanced" open={problems.fetchTimeout !== undefined || problems.maxInline !== undefined || undefined}>
				<summary>Page reading (advanced)</summary>
				<div className="owner-pair">
					<Field label="Fetch timeout (seconds)" hint="Leave empty for the default (30)." error={problems.fetchTimeout} id="search-fetch-timeout">
						<input id="search-fetch-timeout" type="text" inputMode="numeric" value={d.fetchTimeout} onChange={(e) => set({ fetchTimeout: e.target.value })} data-testid="search-fetch-timeout" />
					</Field>
					<Field label="Max inline characters" hint="Largest page returned inline; empty for the default (30000)." error={problems.maxInline} id="search-max-inline">
						<input id="search-max-inline" type="text" inputMode="numeric" value={d.maxInline} onChange={(e) => set({ maxInline: e.target.value })} data-testid="search-max-inline" />
					</Field>
				</div>
			</details>
			<SaveBar
				{...saver}
				problem={Object.values(problems)[0]}
				dirty={dirty}
				onReset={reset}
				onSave={() => {
					const rev = view.revision;
					const secrets = searchSecrets(d);
					void saver.run(() => ctl.saveSettings("search", rev, { values: searchValues(d) as unknown as Json, ...(secrets ? { secrets } : {}) })).then((ok) => {
						if (!ok) return;
						set({ apiKey: "", clearKey: false });
						adopt(rev);
					});
				}}
			/>
		</>
	);
}
