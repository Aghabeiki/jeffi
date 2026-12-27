import type { GeneralValues, BrowserValues } from "@jeffi/shared/protocol";
/**
 * Runtime MCP lifecycle helpers for `AgentRuntime`: atomic `web-search.json` writing and
 * built-in `web_access` restarts, cold-boot OAuth tool discovery, and live settings watchers.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Extension, Harness, Registry } from "@earendil-works/pi-durable";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import type { AuthStore } from "../auth/store.ts";
import { BROWSER_SECTION } from "../browser/config.ts";
import type { BrowserRuntime } from "../browser/index.ts";
import { GENERAL_SECTION } from "../config/general.ts";
import { mcpConfigDir } from "../mcp/child-env.ts";
import { WEB_ACCESS_SERVER } from "../mcp/config.ts";
import type { McpManager } from "../mcp/manager.ts";
import { McpOAuth } from "../mcp/oauth.ts";
import { type SearchServers, toolSearchExtension } from "../mcp/tool-search.ts";
import { MCP_SECRET_PREFIX, MCP_SECTION } from "../mcp/ui-store.ts";
import { buildWebAccessSpec, SEARCH_SECTION, writeWebAccessConfig } from "../mcp/web-access.ts";
import type { SecretMask } from "../vault/mask.ts";
import { OBSERVABILITY_SECRET_PREFIX, OBSERVABILITY_SECTION } from "../observability/settings.ts";
import { McpOAuthStore } from "../store/mcp-oauth.ts";
import type { SettingsStore } from "../store/settings.ts";
import { followMaxTurns } from "./max-turns.ts";

/** Open `McpOAuthStore`, wire the daemon's `SecretMask` across settings + OAuth tokens, and build `McpOAuth`. */
export function openMcpOAuthRuntime(options: {
	dataDir: string;
	settingsStore: SettingsStore;
	auth: AuthStore;
	supervisorToken?: string;
	/** The daemon-wide mask (owned by the vault) that learns every secret value. */
	mask: SecretMask;
	version: string;
	now?: () => number;
	mcp: () => McpManager | undefined;
	onOAuthChange: (userId?: number) => void;
}): {
	mcpOAuthStore: McpOAuthStore;
	mcpOAuth: McpOAuth;
	unwatch: (() => void)[];
} {
	const mcpOAuthStore = new McpOAuthStore(options.dataDir, options.now);
	const refreshSecrets = () =>
		options.mask.setKnown([
			...options.settingsStore.secrets.allValues(),
			...mcpOAuthStore.allSecretValues(),
			...(options.supervisorToken ? [options.supervisorToken] : []),
		]);
	refreshSecrets();
	const unwatchSecrets = options.settingsStore.secrets.onChange(refreshSecrets);
	const unwatchOAuthSecrets = mcpOAuthStore.onChange(refreshSecrets);
	const mcpOAuth = new McpOAuth({
		store: mcpOAuthStore,
		servers: () => options.mcp()?.oauthServers() ?? [],
		account: (id) => options.auth.actorById(id),
		onChange: (server, userId) => {
			void options.mcp()?.refreshOAuthTools(server, userId);
			options.onOAuthChange(userId);
		},
		version: options.version,
		...(options.now === undefined ? {} : { now: options.now }),
	});
	const unwatchOAuthStore = mcpOAuthStore.onChange(({ userId }) => options.onOAuthChange(userId));
	return { mcpOAuthStore, mcpOAuth, unwatch: [unwatchSecrets, unwatchOAuthSecrets, unwatchOAuthStore] };
}

/** Install `tool_search` on `registry` whenever any registered tool is `deferred`, keeping `mcp.recheckDeferral()` in sync. */
export function installToolSearchWatcher(registry: Registry, mcp: McpManager, servers: SearchServers): () => void {
	let syncing = false;
	const ext = toolSearchExtension(servers);
	const sync = () => {
		if (syncing) return;
		syncing = true;
		try {
			mcp.recheckDeferral();
			const snap = registry.snapshot();
			const anyDeferred = snap.tools().some((t) => t.tool.deferred === true);
			const hasSearch = snap.extension(ext.name) !== undefined;
			if (anyDeferred && !hasSearch) registry.install(ext);
			else if (!anyDeferred && hasSearch) registry.uninstall(ext);
		} finally {
			syncing = false;
		}
	};
	const unwatch = registry.subscribe(sync);
	sync();
	return unwatch;
}

/** Serialized config writer and built-in server restarter for `web_access` (`webAccessBin === null` disables it in tests). */
export function createWebAccessController(options: {
	dataDir: string;
	settingsStore: SettingsStore;
	mcp: McpManager;
	webAccessBin?: string | null;
	env: NodeJS.ProcessEnv;
}): { enabled: boolean; boot: () => Promise<void>; reconfigure: () => Promise<void> } {
	const enabled = options.webAccessBin !== null;
	const paths = { ...(options.webAccessBin ? { bin: options.webAccessBin } : {}), env: options.env };
	const dir = mcpConfigDir(options.dataDir, WEB_ACCESS_SERVER);
	let appliedKey: string | undefined;
	let queue: Promise<void> = Promise.resolve();
	const writeAndUpsert = async (force = false) => {
		const values = options.settingsStore.value(SEARCH_SECTION);
		const spec = buildWebAccessSpec(values, options.settingsStore.secrets, paths);
		const key = JSON.stringify({ values, spec });
		if (!force && key === appliedKey) return;
		appliedKey = key;
		await writeWebAccessConfig(dir, values, options.settingsStore.secrets);
		await options.mcp.upsertBuiltin(spec);
	};
	return {
		enabled,
		async boot() {
			if (!enabled) return;
			await writeAndUpsert(true);
		},
		reconfigure() {
			if (!enabled) return Promise.resolve();
			const next = queue.then(async () => {
				await writeAndUpsert(false);
				await options.mcp.serverReady(WEB_ACCESS_SERVER, 2_500);
			});
			queue = next.catch(() => undefined);
			return next;
		},
	};
}

/** At boot, discover tools for any enabled OAuth server that has stored sign-ins but no cached tool list yet. */
export function bootUncachedOAuthTools(mcp: McpManager, store: McpOAuthStore, oauth: McpOAuth): void {
	for (const srv of mcp.oauthServers()) {
		if (!srv.enabled || (mcp.server(srv.name)?.tools.length ?? 0) > 0) continue;
		const uid = store.listServerUsers(srv.name).find((u) => oauth.mayUse(u));
		if (uid !== undefined) void mcp.refreshOAuthTools(srv.name, uid);
	}
}

/** Wire live settings, secret, OAuth revocation and MCP watchers; returns their unsubscribe callbacks. */
export function watchRuntimeChanges(deps: {
	settingsStore: SettingsStore;
	auth: AuthStore;
	mcp: McpManager;
	mcpOAuth: McpOAuth;
	registry: Registry;
	browser: BrowserRuntime;
	harness: Harness;
	observabilityExtension: () => Extension;
	reconfigureWebAccess: () => Promise<void>;
	syncMemberTools: () => Promise<void>;
	isConversationDeleted: (id: number) => boolean;
}): (() => void)[] {
	let appliedMaxTurns = deps.settingsStore.value(GENERAL_SECTION).maxTurns;
	return [
		deps.auth.onUserRevoked((userId) => {
			void deps.mcpOAuth.forgetUser(userId);
			void deps.syncMemberTools();
		}),
		deps.mcp.onChange(() => {
			void deps.syncMemberTools();
		}),
		deps.settingsStore.onChange(SEARCH_SECTION, () => {
			void deps.reconfigureWebAccess();
		}),
		deps.settingsStore.onChange(OBSERVABILITY_SECTION, () => deps.registry.install(deps.observabilityExtension())),
		deps.settingsStore.secrets.onChange((name) => {
			if (name.startsWith("search/")) void deps.reconfigureWebAccess();
			if (name.startsWith(OBSERVABILITY_SECRET_PREFIX)) deps.registry.install(deps.observabilityExtension());
		}),
		deps.settingsStore.onChange(BROWSER_SECTION, ({ value }) => {
			const next = value as BrowserValues;
			deps.registry.install(deps.browser.toolExtension(next.enabled));
			// apply() stops the browsers on the old backend before the new settings take hold; start and stop follow it.
			void deps.browser
				.apply(next)
				.catch(() => undefined)
				.then(() => (next.enabled ? deps.browser.start().then((line) => console.log(`[jeffi] ${line}`), () => undefined) : deps.browser.stopAll().catch(() => undefined)));
		}),
		deps.settingsStore.onChange(GENERAL_SECTION, ({ value }) => {
			const next = (value as GeneralValues).maxTurns;
			const previous = appliedMaxTurns;
			appliedMaxTurns = next;
			if (next !== previous) {
				void followMaxTurns(deps.harness, previous, next, BACKGROUND_CONTEXT, deps.isConversationDeleted).catch((error) =>
					console.warn(`[jeffi] could not apply the new step limit to open chats:`, error),
				);
			}
		}),
	];
}
