/**
 * The durable core: one Harness on data/agent.sqlite with the host tools, the prompt sections and the approval gate
 * installed, resumed on boot. Conversation kind/title/origin live in the `jeffi.meta` document of each conversation.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ConversationKind, ConversationSummary, ConversationVisibility, UserRole, ModelThinkingLevel } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	type Conversation,
	type ConversationId,
	createRegistry,
	type Extension,
	Harness,
	type HarnessSettings,
	type ModelRef,
	type Registry,
	type Report,
	type SetTimer,
	type Tx,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { ApprovalRegistry } from "../approvals/registry.ts";
import { fauxEnabled, FAUX_MODEL_ID, type LoadedConfig } from "../config/index.ts";
import { GENERAL_SECTION } from "../config/general.ts";
import { PackageManager } from "../packages/manager.ts";
import { SettingsStore } from "../store/settings.ts";
import type { McpOAuthStore } from "../store/mcp-oauth.ts";
import type { Guard, Origin } from "../guard/types.ts";
import { defaultGuardSettings } from "../guard/index.ts";
import { type EnvFactory, type HostKeyScanner, HostManager, type LoginCheck } from "../hosts/manager.ts";
import { createHostToolsExtension } from "../tools/index.ts";
import { HostStore } from "../hosts/store.ts";
import { TrustStore } from "../hosts/trust.ts";
import { WEB_ACCESS_SERVER } from "../mcp/config.ts";
import type { McpOAuth } from "../mcp/oauth.ts";
import { McpUiStore } from "../mcp/ui-store.ts";
import { SEARCH_SECTION, searchPlan } from "../mcp/web-access.ts";
import { listConversationSummaries } from "./conversations.ts";
import { type ConversationMeta, ConversationMetaDoc, sandboxOf, writeMeta } from "./docs.ts";
import { EpisodeService } from "./episodes.ts";
import { mayUseOAuthInConversation, memberAllowedTools, syncAllChatTools, syncConversationTools } from "./member-tools.ts";
import { installExtensions } from "./runtime-extensions.ts";
import { bootUncachedOAuthTools, createWebAccessController, openMcpOAuthRuntime, watchRuntimeChanges } from "./runtime-mcp.ts";
import type { ModelSetup } from "./models.ts";
import { buildFauxModels } from "./faux-script.ts";
import type { Diagnostics } from "../diagnostics/index.ts";
import { ModelManager } from "../models/manager.ts";
import { agentModel, followDefaultModel } from "../models/chat-model.ts";
import { InstructionsStore } from "./instructions.ts";
import { ConversationPrefs } from "./conversation-prefs.ts";
import { VaultRuntime } from "../vault/index.ts";
import { BrowserRuntime, type BrowserRuntimeOptions } from "../browser/index.ts";
import { BROWSER_SECTION, type BrowserDeployment, browserConfigFrom } from "../browser/config.ts";
import { HaUndoStore } from "../ha/undo.ts";
import { HaClient } from "../ha/client.ts";
import { Supervisor } from "../ha/supervisor.ts";
import type { HaEndpointUrls } from "../ha/settings.ts";
import { VoiceTurns } from "../ha/voice.ts";
import { AppletMqtt } from "../applets/ha-mqtt.ts";
import { AppletService } from "../applets/service.ts";
import { mqttInstallId } from "../store/db.ts";
import { speakerName } from "../auth/household.ts";
import { AuthStore } from "../auth/store.ts";
import { VERSION } from "../api/server.ts";
import { Closers } from "./closers.ts";
import { inheritMeta, openMainConversation } from "./main-conversation.ts";
import { type Brain, type BrainOverrides, createBrain } from "../agents/brain.ts";
import type { EpisodeMemoryPort } from "../memory/episodes-store.ts";
import { reportProblem } from "../diagnostics/problem.ts";

export interface RuntimeOptions {
	/** Environment read for the faux-model switch (default: process.env). */
	env?: NodeJS.ProcessEnv;
	config: LoadedConfig;
	guard: Guard;
	/** Override the model setup (tests pass the faux provider). */
	modelSetup?: ModelSetup;
	/** Build host environments without SSH (tests). */
	envFactory?: EnvFactory;
	/** Host-key scanner for first contacts (tests; default pi-env scanHostKey). */
	hostScanner?: HostKeyScanner;
	/** With an envFactory (tests): which credentials log in to a direct target. */
	loginCheck?: LoginCheck;
	/** Approval timeout override in ms (tests). */
	approvalTimeoutMs?: number;
	/** Harness settings override (tests; default `{ toolExecution: "parallel" }` plus the model setup's). */
	harnessSettings?: HarnessSettings;
	/** The one shared settings store (startApp passes its SettingsStore); absent: opened from `config.dataDir`. */
	settings?: SettingsStore;
	onReport?: (report: Report) => void;
	/** Diagnostic logs (src/diagnostics); absent (tests that open a runtime alone): nothing is recorded. */
	diagnostics?: Diagnostics;
	/** Harness clock (tests pass a fake one; see pi-durable "Sleeping and Waking Up"). */
	now?: () => number;
	setTimer?: SetTimer;
	/** More extensions (tests), installed before the gate so their tools are gated too. */
	extensions?: (deps: { hosts: HostManager }) => Extension[];
	/** Runs after the root exists and immediately before `harness.resume()` (tests check what must be wired by then). */
	beforeResume?: () => Promise<void>;
	/** Test seams for the brain extensions (web fetch resolver, search provider, fixed MCP servers, MCP backoff). */
	brain?: BrainOverrides;
	/** Vault test seams (runtime dir for bw serve, environment bw starts from, bw binary and app data for a UI vault). */
	vault?: { runtimeDir?: string; env?: NodeJS.ProcessEnv; bwPath?: string; appDataDir?: string };
	/** Browser test seams (docker runner, resolver, socket dir, sweep interval, image/docker for the direct backend). */
	browser?: Omit<Partial<BrowserRuntimeOptions>, "config" | "dataDir" | "vault"> & { deployment?: Partial<BrowserDeployment> };
	/** Package test seams (`gitMirror`: fetch git sources from a local repository). */
	packages?: { gitMirror?: (url: string) => string };
	/** Stands in for the Supervisor's proxy to Core (tests). */
	supervisorEndpoint?: HaEndpointUrls;
}

export function originFor(kind: ConversationKind): Origin {
	return kind === "chat" ? "interactive" : "unattended";
}

/** Everything `open()` builds and hands to the runtime. */
interface RuntimeParts {
	config: LoadedConfig;
	guard: Guard;
	harness: Harness;
	hosts: HostManager;
	approvals: ApprovalRegistry;
	modelSetup: ModelManager;
	rootId: ConversationId;
	vault: VaultRuntime;
	deletedConversations: Set<number>;
	brain: Brain;
	browser: BrowserRuntime;
	browserNotice: string;
	settings: SettingsStore;
	auth: AuthStore;
	mcpOAuthStore: McpOAuthStore;
	mcpOAuth: McpOAuth;
	ha: HaClient;
	haUndo: HaUndoStore;
	episodes: EpisodeService;
	applets: AppletService;
	appletsMqtt: AppletMqtt;
	registry: Registry;
	instructions: InstructionsStore;
	conversationPrefs: ConversationPrefs;
	packages: PackageManager;
	durableDb: SqliteDatabase;
	searchActive: () => boolean;
	reconfigureWebAccess: () => Promise<void>;
	ownsSettings: boolean;
}

export class AgentRuntime {
	readonly config: LoadedConfig;
	readonly guard: Guard;
	readonly harness: Harness;
	readonly hosts: HostManager;
	readonly approvals: ApprovalRegistry;
	/** The live model configuration (Settings → Models); also the `ModelSetup` hub/server read. */
	readonly modelSetup: ModelManager;
	readonly rootId: ConversationId;
	/** Memory, research, subagents and MCP (src/agents/brain.ts). */
	readonly brain: Brain;
	/** The vault runtime, always present (Settings → Vault turns it on and off while the server runs). */
	readonly vaultRuntime: VaultRuntime;
	/** The browser (src/browser): always built, its tool offered while Settings → Browser has it on. */
	readonly browser: BrowserRuntime;
	/** The settings database (shared handle; closed with the runtime). */
	readonly settings: SettingsStore;
	/** The Home Assistant Core bridge (src/ha): connects in the background, follows Settings → Home Assistant. */
	readonly ha: HaClient;
	/** The Supervisor's own API; only inside the Home Assistant app. */
	readonly supervisor: Supervisor | undefined;
	/** Room speakers (src/ha/voice.ts). */
	readonly voice = new VoiceTurns(this);
	/** The pre-change record of Home Assistant configuration writes (src/ha/undo.ts). */
	readonly haUndo: HaUndoStore;
	/** The household's accounts and sessions (src/auth/store.ts), on the shared server database. */
	readonly auth: AuthStore;
	/** Per-person OAuth credentials store (`mcp_oauth_credentials` table in jeffi.sqlite). */
	readonly mcpOAuthStore: McpOAuthStore;
	/** Per-person OAuth sign-in coordinator and lazy `McpClient` pool. */
	readonly mcpOAuth: McpOAuth;
	/** Episodic folding of the primary chats (src/harness/episodes.ts). */
	readonly episodes: EpisodeService;
	/** Applets (src/applets): their triggers run from boot until `close`. */
	readonly applets: AppletService;
	/** Applets in Home Assistant, over its MQTT (src/applets/ha-mqtt.ts). */
	readonly appletsMqtt: AppletMqtt;
	/** Whether web search currently has an active provider (for prompt and sub-agent role notes). */
	readonly searchActive: () => boolean;
	/** Rewrite `web-search.json` and restart the built-in `web_access` server. */
	readonly reconfigureWebAccess: () => Promise<void>;
	readonly #oauthListeners = new Set<(userId?: number) => void>();
	#memberSyncQueue: Promise<void> = Promise.resolve();
	readonly #unwatch: (() => void)[] = [];
	/** Boot-log line about the browser. */
	readonly browserNotice: string;
	/** Every installed extension: tools, prompt sections, hooks (MCP tools join it at run time). */
	readonly registry: Registry;
	/** Settings → System prompt → "Your instructions" (src/harness/instructions.ts). */
	readonly instructions: InstructionsStore;
	/** The owner's renames and archives (src/harness/conversation-prefs.ts). */
	readonly conversationPrefs: ConversationPrefs;
	/** Installed Pi packages (Settings → Packages): their skills, providers and tools are live. */
	readonly packages: PackageManager;
	/** pi-durable's database (agent.sqlite) on the connection the Harness uses. */
	readonly durableDb: SqliteDatabase;
	/** Conversations the owner deleted: pi-durable may still hold their records in memory, so none is served again. */
	readonly deletedConversations: Set<number>;

	/** Whether `open()` opened the settings store itself; an injected one is closed by whoever opened it. */
	readonly #ownsSettings: boolean;

	private constructor(init: RuntimeParts) {
		this.config = init.config;
		this.guard = init.guard;
		this.harness = init.harness;
		this.hosts = init.hosts;
		this.approvals = init.approvals;
		this.modelSetup = init.modelSetup;
		this.rootId = init.rootId;
		this.vaultRuntime = init.vault;
		this.deletedConversations = init.deletedConversations;
		this.brain = init.brain;
		this.browser = init.browser;
		this.browserNotice = init.browserNotice;
		this.settings = init.settings;
		this.auth = init.auth;
		this.mcpOAuthStore = init.mcpOAuthStore;
		this.mcpOAuth = init.mcpOAuth;
		this.ha = init.ha;
		this.supervisor = init.config.supervisorToken === undefined ? undefined : new Supervisor({ token: init.config.supervisorToken });
		this.haUndo = init.haUndo;
		this.episodes = init.episodes;
		this.applets = init.applets;
		this.appletsMqtt = init.appletsMqtt;
		this.registry = init.registry;
		this.instructions = init.instructions;
		this.conversationPrefs = init.conversationPrefs;
		this.packages = init.packages;
		this.durableDb = init.durableDb;
		this.searchActive = init.searchActive;
		this.reconfigureWebAccess = init.reconfigureWebAccess;
		this.#ownsSettings = init.ownsSettings;
	}

	/** The owner deleted this conversation (its rows are gone, but pi-durable may still hold it in memory). */
	isConversationDeleted(id: number): boolean {
		return this.deletedConversations.has(id);
	}

	/** The vault while it is on (Settings → Vault), else undefined. */
	get vault(): VaultRuntime | undefined {
		return this.vaultRuntime.enabled ? this.vaultRuntime : undefined;
	}

	static async open(options: RuntimeOptions, context: Context = BACKGROUND_CONTEXT): Promise<AgentRuntime> {
		const closers = new Closers();
		try {
			return await AgentRuntime.#boot(options, context, closers);
		} catch (error) {
			await closers.unwind();
			throw error;
		}
	}

	/** Open everything in dependency order, registering a closer after each; a throw unwinds them last-in first-out. */
	static async #boot(options: RuntimeOptions, context: Context, closers: Closers): Promise<AgentRuntime> {
		const { config } = options;
		const env = options.env ?? process.env;
		mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
		// The one shared settings store: startApp passes its SettingsStore; standalone use opens its own. The hosts
		// database and the trust cache ride on the same connection (src/hosts/store.ts, src/hosts/trust.ts).
		const ownsSettings = options.settings === undefined;
		const settingsStore = options.settings ?? SettingsStore.open(config.dataDir);
		options.diagnostics?.sendTo(settingsStore);
		if (ownsSettings) closers.add(settingsStore, (store) => store.close());
		const auth = closers.add(new AuthStore(config.dataDir), (store) => store.close());
		const live: { runtime?: AgentRuntime; brain?: Brain } = {};
		const hosts = closers.add(new HostManager({
			hosts: config.hosts,
			dataDir: config.dataDir,
			store: new HostStore(settingsStore.db),
			// The trust cache of every endpoint (confirmed keys, remembered logins); closed with the host manager.
			trust: new TrustStore(settingsStore.db),
			...(options.loginCheck ? { loginCheck: options.loginCheck } : {}),
			...(options.envFactory ? { envFactory: options.envFactory } : {}),
			...(options.hostScanner ? { scanner: options.hostScanner } : {}),
			report: options.diagnostics?.connection,
		}), (manager) => manager.close());
		const vault = closers.add(new VaultRuntime(hosts, { dataDir: config.dataDir, settings: settingsStore, ...options.vault }), (runtime) => runtime.close());
		const oauthRuntime = openMcpOAuthRuntime({
			dataDir: config.dataDir,
			settingsStore,
			auth,
			mask: vault.mask,
			...(config.supervisorToken === undefined ? {} : { supervisorToken: config.supervisorToken }),
			version: VERSION,
			...(options.now === undefined ? {} : { now: options.now }),
			mcp: () => live.brain?.mcp,
			onOAuthChange: (userId) => {
				if (live.runtime) live.runtime.#emitOAuth(userId);
			},
		});
		const { mcpOAuthStore, mcpOAuth } = oauthRuntime;
		closers.add(oauthRuntime, async (opened) => {
			for (const stop of opened.unwatch) stop();
			await mcpOAuth.close();
			mcpOAuthStore.close();
		});
		const mcpUi = new McpUiStore(settingsStore);
		const guard = vault.wrapGuard(options.guard);
		// The browser: Chromium containers driven over CDP (src/browser). Always built; Settings → Browser turns it on and off.
		const { deployment: browserDeployment, ...browserOptions } = options.browser ?? {};
		const browser = new BrowserRuntime({
			config: browserConfigFrom(settingsStore.value(BROWSER_SECTION), browserDeployment),
			dataDir: config.dataDir,
			vault: vault.service,
			vaultEnabled: () => vault.enabled,
			log: (line) => console.log(`[jeffi] ${line}`),
			...browserOptions,
		});
		// The scripted model answers under AGENT_DEV_FAUX=1 (tests and development only), unless a test passes its own setup.
		const modelSetup = new ModelManager({
			dataDir: config.dataDir,
			settings: settingsStore,
			secrets: vault.mask,
			...(options.modelSetup ? { base: options.modelSetup } : fauxEnabled(env) ? { base: buildFauxModels(FAUX_MODEL_ID) } : {}),
		});
		const registry = createRegistry();
		registry.install(createHostToolsExtension(hosts));
		const settings = () => guard.settings?.() ?? defaultGuardSettings();
		// The owner's instructions (Settings → System prompt), read by the prompt section at every request.
		const instructions = closers.add(new InstructionsStore(settingsStore), (store) => store.close());
		const conversationPrefs = new ConversationPrefs(settingsStore);
		for (const warning of instructions.warnings) reportProblem("warn", "instructions_too_long", {}, `[jeffi] ${warning}`);
		const searchActive = options.brain?.searchActive ?? (() => searchPlan(settingsStore.value(SEARCH_SECTION), settingsStore.secrets).active);
		const episodeHooks = {
			resolveScope: async (id: string) => live.runtime?.episodes.resolveScope(id),
			readTranscript: async (id: string, first: number, last: number) => (await live.runtime?.episodes.readTranscriptSlice(id, first, last)) ?? "",
			actorRole: (userId: number) => live.runtime?.auth.actor(userId)?.role,
		};
		const brain = createBrain({
			config,
			hosts,
			registry,
			settingsStore,
			settings,
			mcpUi,
			mcpOAuth,
			env,
			version: VERSION,
			overrides: { ...options.brain, searchActive },
			redact: (text) => guard.redact(text),
			looksSecret: (text) => guard.redact(text) !== text,
			diagnostics: options.diagnostics,
			episodes: episodeHooks,
		});
		live.brain = brain;
		const ha = closers.add(new HaClient({ settings: settingsStore, report: options.diagnostics?.connection, ...(config.supervisorToken === undefined ? {} : { supervisorToken: config.supervisorToken }), ...(options.supervisorEndpoint === undefined ? {} : { supervisorEndpoint: options.supervisorEndpoint }) }), (client) => client.stop());
		const applets = closers.add(new AppletService({
			settings: settingsStore,
			redact: (text) => guard.redact(text),
			ha,
			models: modelSetup,
			fetch,
			people: () => auth.listUsers().filter((user) => !user.disabled).map((user) => ({ userId: user.userId, name: speakerName(user) })),
		}), (service) => service.close());
		const appletsMqtt = closers.add(new AppletMqtt({ ha, applets, settings: settingsStore, install: mqttInstallId(settingsStore.db) }), (mqtt) => mqtt.stop());
		const { packages, unwatchToolSearch, observabilityExtension, approvalTimeoutMs, idleCompaction } = await installExtensions({
			options,
			config,
			registry,
			hosts,
			brain,
			ha,
			auth,
			guard,
			vault,
			browser,
			settingsStore,
			instructions,
			modelSetup,
			searchActive,
			live,
			applets,
			mcpOAuth,
		});

		closers.add(unwatchToolSearch, (stop) => stop());
		// The database facade is kept: deleting a conversation (src/api/conversation-delete.ts) runs on this same connection, so it is ordered with pi-durable's own commits.
		const durableDb = await openNodeSqliteDatabase(join(config.dataDir, "agent.sqlite"));
		// Closed here only until Harness.open succeeds; from then on harness.close owns the connection.
		let harnessOwnsDb = false;
		closers.add(durableDb, (db) => (harnessOwnsDb ? undefined : db.close()));
		// For the whole life of the connection: what an ordinary update frees is overwritten too, so a deleted chat
		// leaves nothing in unused pages. The truncate empties a log that a killed process left behind.
		await durableDb.exec("PRAGMA secure_delete = ON; PRAGMA wal_checkpoint(TRUNCATE)");
		const storage = await SqliteStorage.open(durableDb);
		const harness = closers.add(await Harness.open(
			storage,
			{
				// Both read at every use: a model change in Settings → Models applies to the next request.
				models: () => modelSetup.models,
				registry,
				identity: { attribution: null },
				settings: () => ({ toolExecution: "parallel", ...modelSetup.harnessSettings, ...options.harnessSettings }),
				conversationCreated: (tx, conversation) => inheritMeta(tx, conversation),
				...(options.now === undefined ? {} : { now: options.now }),
				...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
				onReport:
					options.onReport ??
					((report) => {
						console.error(`[pi-durable] ${report.kind}:`, report.error);
					}),
			},
			context,
		), (opened) => opened.close(context));
		harnessOwnsDb = true;
		// The one tombstone set: deleted conversations pi-durable may still hold in memory.
		const deletedConversations = new Set<number>();
		const root = await openMainConversation({ harness, modelSetup, maxTurns: settingsStore.value(GENERAL_SECTION).maxTurns, deleted: deletedConversations, context });
		const webAccess = createWebAccessController({ dataDir: config.dataDir, settingsStore, mcp: brain.mcp, webAccessBin: options.brain?.webAccessBin, env });
		await webAccess.boot();
		await options.beforeResume?.();
		options.diagnostics?.attach(harness, (name) => hosts.names().includes(name));
		harness.resume();
		const approvals = new ApprovalRegistry(harness, guard, options.now ?? Date.now, approvalTimeoutMs);
		closers.add(approvals, (opened) => opened.stop());
		browser.connect({ prompts: approvals.live, home: ha });
		// Turning the vault on or off reaches running browsers: their passkey guard starts or stops with it.
		vault.onChange(() => void browser.syncPasskeys().catch(() => undefined));
		await approvals.start(context);
		await vault.start(harness, context);
		closers.add(browser, (opened) => opened.close());
		const browserOn = settingsStore.value(BROWSER_SECTION).enabled;
		const browserNotice = browserOn ? await browser.start() : "browser: off (turn it on in Settings → Browser)";
		closers.add(brain.mcp, (mcp) => mcp.close());
		brain.mcp.start();
		if (webAccess.enabled) await brain.mcp.serverReady(WEB_ACCESS_SERVER, 2_500);
		bootUncachedOAuthTools(brain.mcp, mcpOAuthStore, mcpOAuth);
		const haUndo = closers.add(new HaUndoStore(config.dataDir), (store) => store.close());
		const episodes = closers.add(new EpisodeService({
			harness,
			approvals,
			memory: brain.memory as unknown as EpisodeMemoryPort,
			modelSetup,
			redact: (text) => guard.redact(text),
			isConversationDeleted: (id) => deletedConversations.has(id),
			...(options.now === undefined ? {} : { now: options.now }),
			primaryIds: async () => ((await live.runtime?.listConversations()) ?? []).filter((c) => c.isPrimary === true).map((c) => c.id),
		}), (service) => service.stop());
		const webReconfigure = () => webAccess.reconfigure();
		const runtime = new AgentRuntime({
			config, guard, harness, hosts, approvals, modelSetup, rootId: root.id, vault, deletedConversations,
			brain, browser, browserNotice, settings: settingsStore, auth, mcpOAuthStore, mcpOAuth, ha, haUndo,
			episodes, applets, appletsMqtt, registry, instructions, conversationPrefs, packages, durableDb, searchActive, reconfigureWebAccess: webReconfigure, ownsSettings,
		});
		live.runtime = runtime;
		episodes.start();
		runtime.#unwatch.push(idleCompaction.start(runtime, options.now));
		// Core may still be booting: never hold the daemon's start for it (the client retries on its own).
		void runtime.ha.reconfigure().catch((error) => console.warn(`[jeffi] Home Assistant:`, error));
		runtime.#unwatch.push(
			...oauthRuntime.unwatch,
			unwatchToolSearch,
			...watchRuntimeChanges({
				settingsStore,
				auth,
				mcp: brain.mcp,
				mcpOAuth,
				registry,
				browser,
				harness,
				observabilityExtension,
				reconfigureWebAccess: () => runtime.reconfigureWebAccess(),
				syncMemberTools: () => runtime.syncMemberTools(),
				isConversationDeleted: (id) => runtime.isConversationDeleted(id),
			}),
		);
		// Last: from here on applets start by themselves.
		applets.listen();
		appletsMqtt.start();
		return runtime;
	}

	async modelReady(): Promise<{ ready: boolean; reason?: string }> {
		return this.modelSetup.status();
	}

	/** Move the chats on the default model; call after `modelSetup.select()`. */
	#following: Promise<void> = Promise.resolve();
	followDefaultModel(context: Context = BACKGROUND_CONTEXT): Promise<void> {
		const run = this.#following.then(() => followDefaultModel(this.harness, this.modelSetup, context, (id) => this.isConversationDeleted(id)));
		this.#following = run.catch(() => undefined);
		return run;
	}

	async conversation(id: string | number, context: Context = BACKGROUND_CONTEXT): Promise<Conversation | undefined> {
		return openConversation(this.harness, this.deletedConversations, id, context);
	}

	async createConversation(
		options: { kind: ConversationKind; title?: string; source?: string; /** Member-mode tools without an owner (a physical voice satellite). */ memberTools?: boolean; owner?: { userId: number; role: UserRole; canAutomations: boolean; visibility: ConversationVisibility }; /** A member's Home. */ primary?: boolean;
			/** A copy of another chat (src/api/conversation-fork.ts): its own model pick, and the appender of its entries. */
			copy?: Pick<ConversationMeta, "ownModel" | "ownThinking"> & { append(tx: Tx, id: ConversationId): Promise<void> } },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<Conversation> {
		const now = Date.now();
		const owner = options.owner;
		const meta: ConversationMeta = {
			kind: options.kind,
			title: options.title ?? "",
			origin: originFor(options.kind),
			createdAt: now,
			updatedAt: now,
			source: options.source ?? (options.kind === "chat" ? "owner" : options.kind),
			...(owner === undefined ? {} : { ownerUserId: owner.userId, visibility: owner.visibility }),
			...(options.primary === true ? { slot: "primary" as const } : {}),
			ownModel: options.copy?.ownModel,
			ownThinking: options.copy?.ownThinking,
		};
		const ownerOf = (userId: number) => this.auth?.actorById(userId) ?? (owner?.userId === userId ? owner : undefined);
		const sandbox = sandboxOf(meta, ownerOf);
		const member = options.memberTools === true || sandbox.member;
		const tools = member
			? memberAllowedTools(this.registry, this.brain.mcp, {
					automations: sandbox.automations,
					primary: sandbox.primary === true,
					oauth: mayUseOAuthInConversation(meta, ownerOf),
					household: meta.visibility === "household",
					voice: meta.source === "assist",
				})
			: undefined;
		return this.harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: { ...agentModel(this.modelSetup, meta), maxTurns: this.settings.value(GENERAL_SECTION).maxTurns, ...(tools === undefined ? {} : { tools }) },
				init: async (tx, id) => {
					writeMeta(await tx.doc(ConversationMetaDoc, id), meta);
					await options.copy?.append(tx, id);
				},
			},
			context,
		);
	}

	/** Subscribe to per-person OAuth status changes (`userId` undefined: every connected person's list may have changed). */
	onMcpOAuthChange(listener: (userId?: number) => void): () => void {
		this.#oauthListeners.add(listener);
		return () => this.#oauthListeners.delete(listener);
	}

	#emitOAuth(userId?: number): void {
		for (const listener of this.#oauthListeners) {
			try {
				listener(userId);
			} catch (error) {
				console.error("mcp oauth listener failed:", error);
			}
		}
	}

	#toolSyncDeps() {
		return {
			harness: this.harness,
			registry: this.registry,
			ownerOf: (userId: number) => this.auth?.actorById(userId),
			mcp: this.brain.mcp,
			conversation: (id: ConversationId, context: Context) => this.conversation(id, context),
		};
	}

	/** A chat's visibility or owner changed (its meta is already written): offer the model the tools that fit, read live. */
	async syncConversationTools(id: string): Promise<void> {
		await syncConversationTools(this.#toolSyncDeps(), Number(id) as ConversationId, BACKGROUND_CONTEXT);
	}

	/** Re-sync open chat sandboxes after an MCP server/tool or account change. */
	syncMemberTools(context: Context = BACKGROUND_CONTEXT): Promise<void> {
		const next = this.#memberSyncQueue.then(() =>
			syncAllChatTools({ ...this.#toolSyncDeps(), isConversationDeleted: (id) => this.isConversationDeleted(id) }, context),
		);
		this.#memberSyncQueue = next.catch(() => undefined);
		return this.#memberSyncQueue;
	}

	/** Bump `updatedAt`, set the title when it is still empty, and re-sync the chat's tools (every submission passes here). */
	async touch(id: ConversationId, titleCandidate: string | undefined, context: Context = BACKGROUND_CONTEXT): Promise<void> {
		await this.harness.commit(async (tx) => {
			const meta = await tx.doc(ConversationMetaDoc, id);
			meta.updatedAt = Date.now();
			if (meta.title === "" && titleCandidate !== undefined) meta.title = titleFrom(titleCandidate);
		}, context);
		await syncConversationTools(this.#toolSyncDeps(), id, context);
	}

	async listConversations(context: Context = BACKGROUND_CONTEXT): Promise<ConversationSummary[]> {
		return listConversationSummaries(
			{
				harness: this.harness,
				rootId: this.rootId,
				approvals: this.approvals,
				conversationPrefs: this.conversationPrefs,
				isConversationDeleted: (id) => this.isConversationDeleted(id),
			},
			context,
		);
	}

	async close(context: Context = BACKGROUND_CONTEXT): Promise<void> {
		for (const stop of this.#unwatch.splice(0)) stop();
		this.#oauthListeners.clear();
		this.episodes.stop();
		// Both before Home Assistant and the database they use: MQTT says `offline` first; a run that goes is not waited for.
		await this.appletsMqtt.stop();
		this.applets.close();
		await this.ha.stop().catch(() => undefined);
		await this.mcpOAuth.close().catch(() => undefined);
		this.mcpOAuthStore.close();
		this.auth.close();
		this.haUndo.close();
		await this.brain.mcp.close().catch(() => undefined);
		await this.approvals.stop().catch(() => undefined);
		await this.harness.close(context).catch((error) => console.error("harness close failed:", error));
		await this.browser.close().catch((error) => console.error("browser close failed:", error));
		await this.vaultRuntime.close().catch((error) => console.error("vault close failed:", error));
		await this.hosts.close();
		// One shared settings database: the instructions unsubscribe, then the handle closes only when this runtime
		// opened it (an injected one belongs to whoever opened it).
		this.instructions.close();
		if (this.#ownsSettings) this.settings.close();
	}
}

/** A live conversation by id, unless the id is not a conversation or the owner deleted it. */
async function openConversation(harness: Harness, deleted: ReadonlySet<number>, id: string | number, context: Context): Promise<Conversation | undefined> {
	const numeric = typeof id === "number" ? id : Number(id);
	if (!Number.isSafeInteger(numeric) || numeric <= 0 || deleted.has(numeric)) return undefined;
	return harness.conversation(numeric as ConversationId, context);
}

function titleFrom(text: string): string {
	const line = text.trim().split("\n")[0] ?? "";
	return line.length > 60 ? `${line.slice(0, 57)}…` : line;
}
