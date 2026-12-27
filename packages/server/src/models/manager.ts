/**
 * Runtime-editable model configuration. Owns the pi-ai `Models` the Harness reads at every use (HarnessOptions.models
 * as a function), so a key, endpoint or choice saved in the UI applies to the next request without a restart.
 *
 * Layers, highest first:
 *   keys      a key saved in the UI (the settings database); never the environment
 *   default   the choice saved in the UI (the `models` settings section) → the built-in default
 *   endpoints custom endpoints saved in the UI
 * The `base` setup (the scripted faux provider under AGENT_DEV_FAUX=1, or a test's model setup) adds its providers
 * unchanged and supplies the default model.
 */
import { mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	type Api,
	type AssistantMessage,
	type CredentialStore,
	createModels,
	createProvider,
	getSupportedThinkingLevels,
	type Model,
	type Models,
	type MutableModels,
	type Provider,
} from "@earendil-works/pi-ai";
import type {
	EndpointApi,
	EndpointDraft,
	EndpointModelPins,
	ChatModels,
	EndpointSaveAckData,
	ModelChoice,
	ModelPick,
	ModelsView,
	ModelTestResult,
	OwnModel,
	ModelThinkingLevel,
} from "@jeffi/shared/protocol";
import type { CompactionPolicy, HarnessSettings, ModelRef } from "@earendil-works/pi-durable";
import { redactText } from "../guard/redact.ts";
import { discoverModels, mergeManualModels, type DiscoveredModel } from "./discovery.ts";
import { apiFor, checkPins, cleanError, compactionFor, keyProvider, keyProviderObjects, ModelError, RESERVED_PROVIDER_IDS, toPiModel } from "./providers.ts";
import { SecretMask } from "../vault/mask.ts";
import { type ModelSettings, ModelStore, type StoredEndpoint, type StoredEndpointModel } from "./store.ts";
import type { SettingsStore } from "../store/settings.ts";
import { buildChatModels, buildModelsView, canSee, defaultModelInfo, hasAuth, type ViewInput } from "./view.ts";
import { checkBaseUrl, type Resolver } from "./url.ts";
import { pathExists } from "../store/exists.ts";

/** The default model until the owner picks one (Settings → Models): needs an Anthropic key. */
export const DEFAULT_MODEL = { provider: "anthropic", modelId: "claude-sonnet-5-5" } as const;
/** Sent as the bearer to keyless endpoints (some clients refuse an empty key); never a secret. */
const KEYLESS_PLACEHOLDER = "not-needed";
const TEST_TIMEOUT_MS = 30_000;
const ENDPOINT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const APIS: readonly EndpointApi[] = ["openai-completions", "openai-responses", "anthropic-messages"];

/** What the runtime and API need from a model setup (the same shape tests pass in). */
export interface ModelSetup {
	readonly models: Models;
	readonly ref: ModelRef;
	readonly harnessSettings?: HarnessSettings;
	status(): Promise<{ ready: boolean; reason?: string }>;
}

export interface ModelManagerOptions {
	dataDir: string;
	/** The shared settings store (the daemon passes its one SettingsStore); absent: opened from `dataDir`. */
	settings?: SettingsStore;
	/** Extra providers and the default model (faux under AGENT_DEV_FAUX=1, or a test setup). */
	base?: ModelSetup;
	env?: NodeJS.ProcessEnv;
	fetch?: typeof fetch;
	resolve?: Resolver;
	secrets?: SecretMask;
}

function textOf(message: AssistantMessage): string {
	return message.content
		.map((b) => (b.type === "text" ? b.text : ""))
		.join("")
		.trim();
}


export class ModelManager implements ModelSetup {
	readonly store: ModelStore;
	readonly #base: ModelSetup | undefined;
	readonly #env: NodeJS.ProcessEnv;
	readonly #fetch: typeof fetch;
	readonly #resolve: Resolver | undefined;
	readonly #secrets: SecretMask;
	/** True when no daemon-wide SecretMask was injected: this manager may feed its own (model-only) keys to it. */
	readonly #ownsSecrets: boolean;
	readonly #listeners = new Set<() => void>();
	readonly #dataDir: string;
	/** Providers registered by installed packages (src/packages/manager.ts); never one of the built-in key providers. */
	#extensionProviders: Provider[] = [];
	#models: MutableModels;
	#queue: Promise<unknown> = Promise.resolve();

	constructor(options: ModelManagerOptions) {
		this.store = new ModelStore(options.settings ?? options.dataDir);
		this.#base = options.base;
		this.#dataDir = resolve(options.dataDir);
		this.#env = options.env ?? process.env;
		this.#fetch = options.fetch ?? fetch;
		this.#resolve = options.resolve;
		this.#ownsSecrets = options.secrets === undefined;
		this.#secrets = options.secrets ?? new SecretMask();
		this.#models = this.#build();
		// An injected daemon-wide feed is never overwritten with model-only keys (it holds every secret value).
		if (this.#ownsSecrets) this.#registerSecrets();
	}

	// ------------------------------------------------------------------ ModelSetup

	/** The current pi-ai collection; replaced (not mutated) on every change. */
	get models(): Models {
		return this.#models;
	}

	/** The default model. */
	get ref(): ModelRef {
		const { provider, modelId } = this.choice;
		return { provider, modelId };
	}

	/** The default model and thinking effort: the saved choice, else the base setup's ref (faux/tests), else the built-in one. */
	get choice(): ModelChoice {
		const stored = this.store.settings.choice;
		if (stored) return stored;
		return this.#base ? { provider: this.#base.ref.provider, modelId: this.#base.ref.modelId } : { ...DEFAULT_MODEL };
	}

	/**
	 * pi-durable's settings for the models there are now: when a chat on each is summarized. What the base setup says
	 * wins, field by field. Built at every read, so a changed window or a new endpoint counts at once.
	 */
	get harnessSettings(): HarnessSettings {
		const base = this.#base?.harnessSettings;
		const { modelOverrides: own = {}, ...general } = base?.compaction ?? {};
		const modelOverrides: Record<string, Partial<CompactionPolicy>> = {};
		for (const model of this.#models.getModels()) {
			const sized = compactionFor(model.contextWindow);
			// A model's entry beats the general fields in pi-durable, so the base's general ones are laid over it.
			if (sized) modelOverrides[`${model.provider}/${model.id}`] = { ...sized, ...general };
		}
		for (const [key, fields] of Object.entries(own)) modelOverrides[key] = { ...modelOverrides[key], ...fields };
		return { ...base, compaction: { ...general, modelOverrides } };
	}

	async status(): Promise<{ ready: boolean; reason?: string }> {
		const p = await defaultModelInfo(this.#viewInput());
		return p.ready ? { ready: true } : { ready: false, ...(p.reason ? { reason: p.reason } : {}) };
	}

	/** Whether a chat's own model can run now. */
	async available({ provider, modelId }: ModelPick): Promise<boolean> {
		return this.#models.getModel(provider, modelId) !== undefined && (await hasAuth(this.#models, this.#extensionProviders, provider));
	}

	/** Whether the model a chat runs on (its own pick, else the default) takes pictures, and its name. */
	async pictureSupport(own?: ModelPick): Promise<{ sees: boolean; name: string }> {
		const { provider, modelId } = own ?? (await defaultModelInfo(this.#viewInput())).effective;
		return { sees: canSee(this.#models, provider, modelId), name: this.#models.getModel(provider, modelId)?.name || modelId };
	}

	/** Check a choice (the model can run, the level fits it) and return it cleaned, with the model's name. */
	async checkChoice(choice: ModelChoice): Promise<ModelChoice & OwnModel> {
		if (typeof choice?.provider !== "string" || typeof choice.modelId !== "string") throw new ModelError("choose a model");
		const model = this.#models.getModel(choice.provider, choice.modelId);
		if (!model) throw new ModelError(`${choice.provider} has no model "${choice.modelId}"`);
		if (!(await hasAuth(this.#models, this.#extensionProviders, choice.provider))) throw new ModelError(`${choice.provider} has no key; add one first`);
		if (choice.thinking !== undefined && !getSupportedThinkingLevels(model).includes(choice.thinking)) {
			throw new ModelError(`${choice.modelId} does not support thinking level ${choice.thinking}`);
		}
		return { provider: choice.provider, modelId: choice.modelId, name: model.name || model.id, ...(choice.thinking ? { thinking: choice.thinking } : {}) };
	}

	onChange(fn: () => void): () => void {
		this.#listeners.add(fn);
		return () => this.#listeners.delete(fn);
	}

	/** Replace the package providers (a package reload); ids of built-in key providers and faux are refused. */
	setExtensionProviders(providers: readonly Provider[]): void {
		this.#extensionProviders = providers.filter((p) => keyProvider(p.id) === undefined && p.id !== "faux");
		this.#changed();
	}

	// ------------------------------------------------------------------ building

	#credentials(): CredentialStore {
		const keys = () => this.store.keys.providers;
		const read = async (providerId: string) => {
			const entry = keys()[providerId];
			return entry ? ({ type: "api_key", key: entry.key } as const) : undefined;
		};
		return {
			read,
			list: async () => Object.keys(keys()).map((providerId) => ({ providerId, type: "api_key" as const })),
			// pi-ai writes only for logins/refreshes, which are not offered here: keep the stored value.
			modify: async (providerId) => read(providerId),
			delete: async () => undefined,
		};
	}

	/** The key an endpoint sends: saved and bound to its current URL. */
	#endpointKey(ep: StoredEndpoint): string | undefined {
		if (ep.auth === "keyless") return undefined;
		const saved = this.store.keys.endpoints[ep.id];
		return saved && saved.baseUrl === ep.baseUrl ? saved.key : undefined;
	}

	#endpointProvider(ep: { id: string; name: string; baseUrl: string; api: EndpointApi; auth: "keyless" | "apiKey" }, models: StoredEndpointModel[], key: () => string | undefined): Provider {
		return createProvider({
			id: ep.id,
			name: ep.name,
			baseUrl: ep.baseUrl,
			auth: {
				apiKey: {
					name: `${ep.name} API key`,
					resolve: async () => {
						if (ep.auth === "keyless") return { auth: { apiKey: KEYLESS_PLACEHOLDER }, source: "keyless" };
						const k = key();
						return k ? { auth: { apiKey: k }, source: "key" } : undefined;
					},
				},
			},
			models: models.map((m) => toPiModel(ep, m)),
			api: apiFor(ep.api),
		});
	}

	#build(): MutableModels {
		const models = createModels({
			credentials: this.#credentials(),
			// Keys come from Settings → Models only: pi-ai's provider environment variables are never read. Package
			// providers that drive a CLI (pi-claude-code) get its config dir and non-secret PI_* settings.
			authContext: {
				env: async (name: string) => {
					if (name === "CLAUDE_CONFIG_DIR" || name === "PI_CLAUDE_CODE_CONFIG_DIR") {
						const configured = this.#env[name] ?? this.#env.CLAUDE_CONFIG_DIR;
						if (configured !== undefined) {
							await mkdir(configured, { recursive: true, mode: 0o700 });
							return configured;
						}
						// Bare metal: a populated <dataDir>/claude wins, else an existing ~/.claude login.
						const dataClaude = join(this.#dataDir, "claude");
						const homeClaude = join(homedir(), ".claude");
						if ((await readdir(dataClaude).catch(() => [])).length > 0) return dataClaude;
						if (await pathExists(homeClaude)) return homeClaude;
						await mkdir(dataClaude, { recursive: true, mode: 0o700 });
						return dataClaude;
					}
					// pi-claude-code: a claude installed by Settings → Packages (npm -g under <dataDir>) wins.
					if (name === "PI_CLAUDE_CODE_COMMAND" && this.#env[name] === undefined) {
						const localBin = join(this.#dataDir, "npm", "bin", "claude");
						if (await pathExists(localBin)) return localBin;
					}
					return name.startsWith("PI_") && !/(KEY|TOKEN|SECRET|PASSWORD)/i.test(name) ? this.#env[name] : undefined;
				},
				fileExists: (path: string) => pathExists(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path),
			},
		});
		for (const p of keyProviderObjects()) models.setProvider(p);
		for (const ep of this.store.settings.endpoints) models.setProvider(this.#endpointProvider(ep, ep.models, () => this.#endpointKey(ep)));
		for (const p of this.#base?.models.getProviders() ?? []) models.setProvider(p);
		for (const p of this.#extensionProviders) models.setProvider(p);
		return models;
	}

	#registerSecrets(): void {
		const values: string[] = [];
		for (const v of Object.values(this.store.keys.providers)) values.push(v.key);
		for (const v of Object.values(this.store.keys.endpoints)) values.push(v.key);
		this.#secrets.setKnown(values);
	}

	#changed(): void {
		this.#models = this.#build();
		if (this.#ownsSecrets) this.#registerSecrets();
		for (const fn of this.#listeners) {
			try {
				fn();
			} catch (error) {
				console.error("[models] change listener failed:", error);
			}
		}
	}

	/** Serialize mutations and check the revision the client based its change on. */
	#mutate<T>(revision: number | undefined, fn: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(async () => {
			if (revision !== undefined && revision !== this.store.settings.revision) {
				throw new ModelError("stale: the model settings changed since you loaded them; reload and try again");
			}
			return fn();
		});
		this.#queue = run.catch(() => undefined);
		return run;
	}

	// ------------------------------------------------------------------ view

	#viewInput(): ViewInput {
		return {
			models: this.#models,
			store: this.store,
			extensionProviders: this.#extensionProviders,
			choice: this.choice,
			hasBase: this.#base !== undefined,
		};
	}

	view(): Promise<ModelsView> {
		return buildModelsView(this.#viewInput());
	}

	chatModels(): Promise<ChatModels> {
		return buildChatModels(this.#viewInput());
	}

	// ------------------------------------------------------------------ mutations

	/** Rebuild from the stored settings after they were replaced as a whole (Settings → Export / Import). */
	reload(): Promise<void> {
		return this.#mutate(undefined, async () => {
			this.#changed();
		});
	}

	setProviderKey(provider: string, key: string | null, revision?: number): Promise<void> {
		return this.#mutate(revision, async () => {
			if (!keyProvider(provider)) throw new ModelError(`unknown provider ${provider}`);
			if (key !== null) {
				const k = key.trim();
				if (k.length < 8 || k.length > 4096 || /\s/.test(k)) throw new ModelError("That does not look like an API key (no spaces, 8–4096 characters)");
				this.store.update((_s, keys) => {
					keys.providers[provider] = { key: k };
				});
			} else {
				this.store.update((_s, keys) => {
					delete keys.providers[provider];
				});
			}
			this.#changed();
		});
	}

	saveEndpoint(draft: EndpointDraft, revision?: number): Promise<Omit<EndpointSaveAckData, "view">> {
		return this.#mutate(revision, async () => {
			const settings = this.store.settings;
			const existing = draft.id ? settings.endpoints.find((e) => e.id === draft.id) : undefined;
			if (draft.id && !existing) throw new ModelError(`unknown endpoint ${draft.id}`);
			const name = (draft.name ?? "").trim();
			if (!name || name.length > 60) throw new ModelError("Give the endpoint a name (up to 60 characters)");
			const id =
				existing?.id ??
				(name
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "-")
					.replace(/^-+|-+$/g, "")
					.slice(0, 40) ||
					"endpoint");
			if (!existing) {
				if (!ENDPOINT_ID.test(id)) throw new ModelError("The name must contain a letter or digit");
				if (RESERVED_PROVIDER_IDS.has(id)) throw new ModelError(`"${id}" is a built-in provider name; choose another name`);
				if (settings.endpoints.some((e) => e.id === id)) throw new ModelError(`An endpoint named "${id}" already exists`);
			}
			if (!APIS.includes(draft.api)) throw new ModelError("Choose an API flavour");
			if (draft.auth !== "keyless" && draft.auth !== "apiKey") throw new ModelError("Choose keyless or API key");
			const url = await checkBaseUrl(draft.baseUrl ?? "", draft.allowInsecure === true, this.#resolve);
			if (!url.ok) throw new ModelError(url.needsConfirmation ? `confirm_insecure: ${url.error}` : url.error);
			const manualModels = [...new Set((draft.manualModels ?? []).map((s) => String(s).trim()).filter(Boolean))].slice(0, 500);

			// Which key goes to this URL: a new one, or the saved one if it was entered for this URL (or reuse is allowed).
			const typed = draft.auth === "apiKey" ? (draft.key ?? "").trim() : "";
			if (typed && (/\s/.test(typed) || typed.length > 4096)) throw new ModelError("The API key cannot contain spaces");
			const saved = existing ? this.store.keys.endpoints[existing.id] : undefined;
			let key: string | undefined;
			if (draft.auth === "apiKey") {
				if (typed) key = typed;
				else if (saved && (saved.baseUrl === url.baseUrl || draft.reuseKey === true)) key = saved.key;
				else if (saved) throw new ModelError(`The saved key was entered for ${saved.baseUrl}. Enter a key for the new URL, or allow reusing the saved one.`);
				else throw new ModelError("Enter the API key, or choose Keyless");
			}

			const discovery = await discoverModels(url.baseUrl, key, this.#fetch);
			let models: DiscoveredModel[];
			let note: string | undefined;
			// What was reported before counts only at the same URL.
			const sameUrl = existing && existing.baseUrl === url.baseUrl ? existing.models : [];
			if (discovery.ok) {
				// An unloaded llama.cpp model was not asked how it thinks: keep what it said while it ran.
				const before = new Map(sameUrl.map((m) => [m.id, m.reported]));
				const listed = discovery.models.map((m) => {
					const was = m.llama === "unloaded" ? before.get(m.id) : undefined;
					return { ...m, ...(was?.reasoning ? { reasoning: true } : {}), ...(was?.thinking ? { thinking: was.thinking } : {}) };
				});
				models = mergeManualModels(listed, manualModels);
			} else {
				const error = cleanError(discovery.error, this.#secrets, key);
				if (discovery.fatal || manualModels.length === 0) {
					throw new ModelError(manualModels.length === 0 && !discovery.fatal ? `${error}. Enter model ids if this server has no /models list.` : error);
				}
				// Fall back to the typed ids; at the same URL keep what was discovered before.
				const previous = sameUrl.filter((m) => !m.manual).map((m) => ({ id: m.id, ...m.reported }));
				models = mergeManualModels(previous, manualModels);
				note = `Model list unavailable (${error}); using the ids you typed`;
			}
			if (models.length === 0) throw new ModelError("The endpoint lists no models; enter model ids");
			const discoveredIds = new Set(discovery.ok ? discovery.models.map((m) => m.id) : (existing?.models ?? []).filter((m) => !m.manual).map((m) => m.id));
			const oldPins = new Map((existing?.models ?? []).map((m) => [m.id, m.pins]));
			const stored: StoredEndpoint = {
				id,
				name,
				baseUrl: url.baseUrl,
				api: draft.api,
				auth: draft.auth,
				insecure: url.insecure,
				manualModels,
				models: models.map((m) => ({
					id: m.id,
					reported: {
						...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
						...(m.maxTokens ? { maxTokens: m.maxTokens } : {}),
						...(m.reasoning ? { reasoning: true } : {}),
						...(m.image ? { image: true } : {}),
						...(m.thinking ? { thinking: m.thinking } : {}),
					},
					pins: oldPins.get(m.id) ?? {},
					...(discoveredIds.has(m.id) ? {} : { manual: true }),
				})),
				discoveredAt: Date.now(),
				...(note ? { discoveryNote: note } : {}),
			};
			this.store.update((s, keys) => {
				const i = s.endpoints.findIndex((e) => e.id === id);
				if (i >= 0) s.endpoints[i] = stored;
				else s.endpoints.push(stored);
				if (draft.auth === "apiKey" && key) keys.endpoints[id] = { key, baseUrl: url.baseUrl };
				else if (draft.auth === "keyless") delete keys.endpoints[id];
			});
			this.#changed();
			return { endpointId: id, discovered: discovery.ok ? discovery.models.length : 0, ...(note ? { note } : {}) };
		});
	}

	setEndpointLimits(endpointId: string, pins: Record<string, EndpointModelPins>, revision?: number): Promise<void> {
		return this.#mutate(revision, async () => {
			const ep = this.store.settings.endpoints.find((e) => e.id === endpointId);
			if (!ep) throw new ModelError(`unknown endpoint ${endpointId}`);
			const checked = new Map<string, EndpointModelPins>();
			for (const [id, p] of Object.entries(pins ?? {})) {
				if (!ep.models.some((m) => m.id === id)) throw new ModelError(`${endpointId} has no model ${id}`);
				checked.set(id, checkPins(p ?? {}));
			}
			this.store.update((s) => {
				const target = s.endpoints.find((e) => e.id === endpointId)!;
				for (const m of target.models) m.pins = checked.get(m.id) ?? {};
			});
			this.#changed();
		});
	}

	deleteEndpoint(endpointId: string, revision?: number): Promise<void> {
		return this.#mutate(revision, async () => {
			if (!this.store.settings.endpoints.some((e) => e.id === endpointId)) throw new ModelError(`unknown endpoint ${endpointId}`);
			this.store.update((s, keys) => {
				s.endpoints = s.endpoints.filter((e) => e.id !== endpointId);
				delete keys.endpoints[endpointId];
			});
			this.#changed();
		});
	}

	/** Set the default model and thinking effort. */
	select(choice: ModelChoice, revision?: number): Promise<void> {
		return this.#mutate(revision, async () => {
			const { name: _, ...clean } = await this.checkChoice(choice);
			this.store.update((s) => {
				s.choice = clean;
			});
			this.#changed();
		});
	}

	/** A minimal real request: latency, or the provider's error text. */
	async test(provider: string, modelId?: string): Promise<ModelTestResult> {
		const models = this.#models;
		let model: Model<Api> | undefined;
		if (modelId) model = models.getModel(provider, modelId);
		else {
			const all = [...models.getModels(provider)];
			const main = this.ref;
			model =
				all.find((m) => m.provider === main.provider && m.id === main.modelId) ??
				all.sort((a, b) => a.cost.input + a.cost.output - (b.cost.input + b.cost.output) || a.id.localeCompare(b.id))[0];
		}
		if (!model) return { ok: false, provider, modelId: modelId ?? "", error: modelId ? `${provider} has no model "${modelId}"` : `${provider} has no models` };
		const result: ModelTestResult = { ok: false, provider, modelId: model.id };
		if (!(await hasAuth(models, this.#extensionProviders, provider))) return { ...result, error: "no key is configured for this provider" };
		const started = Date.now();
		try {
			const message = await models.completeSimple(
				model,
				{ messages: [{ role: "user", content: "Connection test. Reply with the single word: pong", timestamp: Date.now() }] },
				{ maxTokens: Math.min(64, model.maxTokens || 64), signal: AbortSignal.timeout(TEST_TIMEOUT_MS) },
			);
			const latencyMs = Date.now() - started;
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				return { ...result, latencyMs, error: cleanError(message.errorMessage ?? (message.stopReason === "aborted" ? `no answer within ${TEST_TIMEOUT_MS / 1000} s` : undefined), this.#secrets) };
			}
			const reply = this.#secrets.apply(redactText(textOf(message))).slice(0, 80);
			return { ...result, ok: true, latencyMs, ...(reply ? { reply } : {}) };
		} catch (error) {
			return { ...result, latencyMs: Date.now() - started, error: cleanError((error as Error).message, this.#secrets) };
		}
	}
}
