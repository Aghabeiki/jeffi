/**
 * What Settings → Models shows: key status per provider, custom endpoints, the model catalog and the default model.
 * Read-only over the model store and the current pi-ai collection (src/models/manager.ts owns both and changes them).
 */
import { getSupportedThinkingLevels, type Models, type Provider } from "@earendil-works/pi-ai";
import type { CatalogModel, ChatModels, DefaultModelInfo, EndpointInfo, KeyStatus, ModelChoice, ModelsView, ThinkingLevelName } from "@jeffi/shared/protocol";
import { KEY_PROVIDERS, keyProvider } from "./providers.ts";
import type { ModelStore, StoredEndpoint } from "./store.ts";

export const THINKING: readonly ThinkingLevelName[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

/** What the view reads from the manager. */
export interface ViewInput {
	models: Models;
	store: ModelStore;
	extensionProviders: readonly Provider[];
	choice: ModelChoice;
	/** A base setup (the scripted dev model, or a test's) was given. */
	hasBase: boolean;
}

function last4(key: string): string {
	return key.trim().slice(-4);
}

function keyStatus(store: ModelStore, providerId: string): KeyStatus {
	const saved = store.keys.providers[providerId]?.key;
	return saved ? { set: true, last4: last4(saved), source: "saved" } : { set: false, source: "none" };
}

function endpointInfo(store: ModelStore, ep: StoredEndpoint): EndpointInfo {
	let key: KeyStatus = { set: false, source: "none" };
	let keyReuseRequired = false;
	const saved = store.keys.endpoints[ep.id];
	if (saved) {
		key = { set: true, last4: last4(saved.key), source: "saved" };
		keyReuseRequired = saved.baseUrl !== ep.baseUrl;
	}
	return {
		id: ep.id,
		name: ep.name,
		baseUrl: ep.baseUrl,
		api: ep.api,
		auth: ep.auth,
		key,
		keyReuseRequired,
		insecure: ep.insecure,
		models: ep.models.map((m) => ({ id: m.id, reported: m.reported, pins: m.pins, ...(m.manual ? { manual: true } : {}) })),
		manualModels: ep.manualModels,
		...(ep.discoveredAt ? { discoveredAt: ep.discoveredAt } : {}),
		...(ep.discoveryNote ? { discoveryNote: ep.discoveryNote } : {}),
	};
}

export async function hasAuth(models: Models, extensionProviders: readonly Provider[], provider: string): Promise<boolean> {
	try {
		// A package provider's resolve() may run its CLI: ask its side-effect-free check instead.
		if (extensionProviders.some((p) => p.id === provider)) return (await models.checkAuth(provider)) !== undefined;
		return (await models.getAuth(provider)) !== undefined;
	} catch {
		return false;
	}
}

export async function defaultModelInfo(input: ViewInput): Promise<DefaultModelInfo> {
	const { models, choice } = input;
	const base: DefaultModelInfo = { effective: choice, ready: false };
	const model = models.getModel(choice.provider, choice.modelId);
	if (model === undefined) {
		const known = models.getProvider(choice.provider) !== undefined;
		return { ...base, reason: known ? `${choice.provider} has no model "${choice.modelId}"` : `provider "${choice.provider}" is not configured` };
	}
	if (!(await hasAuth(models, input.extensionProviders, choice.provider))) {
		const info = keyProvider(choice.provider);
		return { ...base, reason: info ? `no ${info.label} key (save one in Settings → Models)` : `${choice.provider} has no key` };
	}
	return { ...base, ready: true };
}

/** Every model that can run now, with its provider's label. */
async function buildCatalog({ models, store, extensionProviders }: ViewInput): Promise<CatalogModel[]> {
	const endpoints = store.settings.endpoints;
	const catalog: CatalogModel[] = [];
	const labels = new Map<string, string>(KEY_PROVIDERS.map((p) => [p.id, p.label]));
	for (const ep of endpoints) labels.set(ep.id, ep.name);
	for (const provider of models.getProviders()) {
		if (!(await hasAuth(models, extensionProviders, provider.id))) continue;
		for (const m of models.getModels(provider.id)) {
			const custom = endpoints.some((e) => e.id === provider.id);
			const priced = custom ? m.cost.input > 0 || m.cost.output > 0 : true;
			catalog.push({
				provider: provider.id,
				providerLabel: labels.get(provider.id) ?? provider.name,
				id: m.id,
				name: m.name || m.id,
				contextWindow: m.contextWindow,
				maxTokens: m.maxTokens,
				reasoning: m.reasoning,
				image: m.input.includes("image"),
				thinkingLevels: m.reasoning ? getSupportedThinkingLevels(m).filter((l): l is ThinkingLevelName => (THINKING as readonly string[]).includes(l)) : [],
				...(priced ? { costInput: m.cost.input, costOutput: m.cost.output } : {}),
			});
		}
	}
	return catalog;
}

/** Callers share a running refresh: pi-ai cancels it when another starts. */
const refreshing = new WeakMap<Models, Promise<unknown>>();

async function refreshExtensions({ models, extensionProviders }: ViewInput): Promise<void> {
	if (extensionProviders.length === 0) return;
	const running =
		refreshing.get(models) ??
		models
			.refresh({ providers: extensionProviders.map((p) => p.id), signal: AbortSignal.timeout(10_000) })
			.catch(() => undefined)
			.finally(() => refreshing.delete(models));
	refreshing.set(models, running);
	await running;
}

/** Whether this model takes pictures; a model nobody knows is not said to be blind. */
export const canSee = (models: ViewInput["models"], provider: string, modelId: string): boolean => models.getModel(provider, modelId)?.input.includes("image") ?? true;

/** What anyone may see: each field is named, so keys, addresses and prices never travel. */
export async function buildChatModels(input: ViewInput): Promise<ChatModels> {
	await refreshExtensions(input);
	const { effective, ready } = await defaultModelInfo(input);
	const { provider, modelId } = effective;
	return {
		default: { provider, modelId, name: input.models.getModel(provider, modelId)?.name || modelId, ready, image: canSee(input.models, provider, modelId) },
		catalog: (await buildCatalog(input)).map((m) => ({
			provider: m.provider,
			providerLabel: m.providerLabel,
			id: m.id,
			name: m.name,
			contextWindow: m.contextWindow,
			reasoning: m.reasoning,
			thinkingLevels: m.thinkingLevels,
			image: m.image,
		})),
	};
}

export async function buildModelsView(input: ViewInput): Promise<ModelsView> {
	const { models, store, extensionProviders } = input;
	const settings = store.settings;
	const providers: ModelsView["providers"] = [];
	const addable: ModelsView["addable"] = [];
	for (const p of KEY_PROVIDERS) {
		const key = keyStatus(store, p.id);
		if (key.set) providers.push({ id: p.id, label: p.label, key, models: models.getModels(p.id).length });
		else addable.push({ id: p.id, label: p.label });
	}
	await refreshExtensions(input);
	for (const ep of extensionProviders) {
		if (await hasAuth(models, extensionProviders, ep.id)) providers.push({ id: ep.id, label: ep.name || ep.id, key: { set: true, source: "saved" }, models: models.getModels(ep.id).length });
	}
	const endpoints: EndpointInfo[] = [];
	for (const ep of settings.endpoints) endpoints.push(endpointInfo(store, ep));

	return {
		revision: settings.revision,
		providers,
		addable,
		endpoints,
		catalog: await buildCatalog(input),
		default: await defaultModelInfo(input),
		devFaux: input.hasBase && models.getProvider("faux") !== undefined,
	};
}
