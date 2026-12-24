/**
 * Persistence for Settings → Models, in the settings database (src/store/settings.ts):
 *
 *   section `models`           custom endpoints (URL, flavour, models, pins) and the default choice; its revision is
 *                              the one the Models screen sends back (stale check)
 *   secrets `models/provider/<id>`   built-in provider keys
 *   secrets `models/endpoint/<id>`   endpoint keys, each bound to the URL it was entered for (meta.baseUrl), so a
 *                                    changed URL never receives an old key without the owner's consent
 *
 * One `update` writes the section and the keys in one transaction. Key values never appear in errors, logs or audits.
 */
import type { EndpointApi, EndpointModelPins, ModelChoice } from "@jeffi/shared/protocol";
import { defineSection, SettingsError, SettingsStore } from "../store/settings.ts";

export interface StoredEndpointModel {
	id: string;
	reported: { contextWindow?: number; maxTokens?: number; reasoning?: boolean; image?: boolean };
	pins: EndpointModelPins;
	manual?: boolean;
}

export interface StoredEndpoint {
	id: string;
	name: string;
	baseUrl: string;
	api: EndpointApi;
	auth: "keyless" | "apiKey";
	insecure: boolean;
	manualModels: string[];
	models: StoredEndpointModel[];
	discoveredAt?: number;
	discoveryNote?: string;
}

export interface ModelSettings {
	version: 1;
	/** The `models` section's revision. */
	revision: number;
	endpoints: StoredEndpoint[];
	/** The default model and thinking effort; absent: the built-in one. */
	choice?: ModelChoice;
}

export interface ModelKeys {
	version: 1;
	providers: Record<string, { key: string }>;
	endpoints: Record<string, { key: string; baseUrl: string }>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

type ModelsSection = Pick<ModelSettings, "endpoints" | "choice">;

export const MODELS_SECTION = defineSection<ModelsSection>({
	id: "models",
	defaults: () => ({ endpoints: [] }),
	parse(raw) {
		if (!isRecord(raw) || !Array.isArray(raw.endpoints)) throw new SettingsError("models: endpoints must be a list");
		return { endpoints: raw.endpoints as StoredEndpoint[], ...(isRecord(raw.choice) ? { choice: raw.choice as unknown as ModelChoice } : {}) };
	},
});

export const PROVIDER_KEY_PREFIX = "models/provider/";
export const ENDPOINT_KEY_PREFIX = "models/endpoint/";

export class ModelStore {
	readonly #settings: SettingsStore;
	/** True when this store opened its own handle (a string dataDir); an injected SettingsStore is closed by its owner. */
	readonly #ownsStore: boolean;
	readonly warnings: string[];

	constructor(source: string | SettingsStore) {
		if (typeof source === "string") {
			this.#settings = SettingsStore.open(source);
			this.#ownsStore = true;
		} else {
			this.#settings = source;
			this.#ownsStore = false;
		}
		this.warnings = this.#settings.warnings;
	}

	get settings(): ModelSettings {
		const models = this.#settings.get(MODELS_SECTION);
		return { version: 1, revision: models.revision, ...models.value };
	}

	get keys(): ModelKeys {
		const secrets = this.#settings.secrets;
		const providers: ModelKeys["providers"] = {};
		for (const name of secrets.names(PROVIDER_KEY_PREFIX)) providers[name.slice(PROVIDER_KEY_PREFIX.length)] = { key: secrets.get(name)! };
		const endpoints: ModelKeys["endpoints"] = {};
		for (const name of secrets.names(ENDPOINT_KEY_PREFIX)) {
			const entry = secrets.entry(name)!;
			endpoints[name.slice(ENDPOINT_KEY_PREFIX.length)] = { key: entry.value, baseUrl: typeof entry.meta.baseUrl === "string" ? entry.meta.baseUrl : "" };
		}
		return { version: 1, providers, endpoints };
	}

	/** Apply a change to the settings and keys and persist both in one transaction; bumps the revision. */
	update(change: (settings: ModelSettings, keys: ModelKeys) => void): void {
		const store = this.#settings;
		store.transaction(() => {
			const settings = structuredClone(this.settings);
			const before = this.keys;
			const keys = structuredClone(before);
			change(settings, keys);
			store.save(MODELS_SECTION, { endpoints: settings.endpoints, ...(settings.choice ? { choice: settings.choice } : {}) });
			const secrets = store.secrets;
			for (const id of Object.keys(before.providers)) if (keys.providers[id] === undefined) secrets.delete(`${PROVIDER_KEY_PREFIX}${id}`);
			for (const [id, v] of Object.entries(keys.providers)) if (before.providers[id]?.key !== v.key) secrets.set(`${PROVIDER_KEY_PREFIX}${id}`, v.key);
			for (const id of Object.keys(before.endpoints)) if (keys.endpoints[id] === undefined) secrets.delete(`${ENDPOINT_KEY_PREFIX}${id}`);
			for (const [id, v] of Object.entries(keys.endpoints)) {
				const old = before.endpoints[id];
				if (old?.key !== v.key || old.baseUrl !== v.baseUrl) secrets.set(`${ENDPOINT_KEY_PREFIX}${id}`, v.key, { meta: { baseUrl: v.baseUrl } });
			}
		});
	}

	close(): void {
		if (this.#ownsStore) this.#settings.close();
	}
}
