/**
 * The runtime's extension wiring: the guard's lookup hooks, then every extension installed on the registry in the order
 * the gate needs (prompt, brain, vault, browser, observability, Home Assistant, packages, tool search, and the
 * approval gate strictly last).
 */
import type { Registry } from "@earendil-works/pi-durable";
import { createGateExtension, type GateOptions } from "../approvals/gate.ts";
import { GENERAL_SECTION } from "../config/general.ts";
import { OWN_TOOL_CLASSES } from "../config/policy.ts";
import type { LoadedConfig } from "../config/index.ts";
import { GUARD_CLASSIFIED_TOOLS } from "../guard/policy.ts";
import type { Guard } from "../guard/types.ts";
import { createFirstContact } from "../hosts/first-contact.ts";
import type { HostManager } from "../hosts/manager.ts";
import type { Brain } from "../agents/brain.ts";
import type { AuthStore } from "../auth/store.ts";
import type { AppletService } from "../applets/service.ts";
import { createAppletExtension } from "../applets/tools.ts";
import type { BrowserRuntime } from "../browser/index.ts";
import { BROWSER_SECTION } from "../browser/config.ts";
import { describeHomeCall } from "../ha/approval-line.ts";
import { formatHomeSummary } from "../ha/summary.ts";
import { createHaExtension } from "../ha/tools.ts";
import type { HaClient } from "../ha/client.ts";
import type { ModelManager } from "../models/manager.ts";
import { observabilityConfigFrom } from "../observability/settings.ts";
import { createObservabilityExtension } from "../observability/tools.ts";
import { PackageManager } from "../packages/manager.ts";
import type { SettingsStore } from "../store/settings.ts";
import { createShowExtension } from "../tools/show.ts";
import type { VaultRuntime } from "../vault/index.ts";
import { InstructionsStore } from "./instructions.ts";
import { IdleCompaction } from "./idle-compaction.ts";
import { createPromptExtension } from "./prompt.ts";
import { installToolSearchWatcher } from "./runtime-mcp.ts";
import type { AgentRuntime, RuntimeOptions } from "./runtime.ts";

export interface ExtensionWiring {
	options: RuntimeOptions;
	config: LoadedConfig;
	registry: Registry;
	hosts: HostManager;
	brain: Brain;
	ha: HaClient;
	auth: AuthStore;
	guard: Guard;
	vault: VaultRuntime;
	browser: BrowserRuntime;
	settingsStore: SettingsStore;
	instructions: InstructionsStore;
	modelSetup: ModelManager;
	searchActive: () => boolean;
	/** The runtime once it exists (the prompt section and the Home Assistant tools read it at call time). */
	live: { runtime?: AgentRuntime };
	applets: AppletService;
}

export async function installExtensions(deps: ExtensionWiring) {
	const { options, config, registry, hosts, brain, ha, auth, guard, vault, browser, settingsStore, instructions, modelSetup, searchActive, live, applets } = deps;
	// Wire every guard floor, default, actor, HA entity and OAuth MCP tool hook BEFORE `harness.resume()`, so resumed
	// turns never run against an unconfigured actor sandbox.
	options.guard.setToolFloor?.((tool) => brain.mcp.floor(tool));
	options.guard.setToolDefault?.((tool) => brain.mcp.defaultClass(tool));
	options.guard.setActorPolicy?.((id) => auth.actorById(id));
	options.guard.setHaEntityLookup?.((entityId) => ha.entityGuardInfo(entityId));
	options.guard.setOAuthMcpTool?.((name) => brain.mcp.isOAuthTool(name));
	options.guard.setHouseholdMcpTool?.((name) => brain.mcp.isHouseholdTool(name));
	registry.install(
		createPromptExtension({
			hosts: () => hosts.configs(),
			...brain.prompt,
			mcpInstructions: () => brain.mcp.instructions(),
			redact: (text) => guard.redact(text),
			ownerOf: (userId) => auth.actorById(userId),
			hasHostsOrMcp: () => hosts.configs().length > 0 || brain.mcp.list().some((server) => server.status === "connected"),
			homeSummary: (meta) =>
				formatHomeSummary({ ha, actor: meta?.ownerUserId === undefined ? undefined : auth.actor(meta.ownerUserId), meta, redact: (text) => guard.redact(text) }),
			episodes: async (meta, id, ctx) => live.runtime?.episodes.renderPromptSection(id, meta, ctx),
			vault: () => vault.enabled,
			browser: () => settingsStore.value(BROWSER_SECTION).enabled,
			search: searchActive,
			customInstructions: (role) => {
				const text = instructions.forConversation(role);
				return text === undefined ? undefined : guard.redact(text);
			},
		}),
	);
	for (const extension of brain.extensions) registry.install(extension);
	for (const extension of options.extensions?.({ hosts }) ?? []) registry.install(extension);
	// Always installed here (empty while the vault is off) so turning it on replaces it in this slot, before the gate.
	vault.install(registry);
	for (const extension of await browser.extensions(settingsStore.value(BROWSER_SECTION).enabled)) registry.install(extension);
	// metrics_query, metrics_labels, logs_query and monitor_status exist while Settings → Observability configures their
	// source (re-installed in this slot when the settings or their secrets change). `redact` is the wrapped guard's.
	const observabilityExtension = () => createObservabilityExtension({ config: () => observabilityConfigFrom(settingsStore), redact: (text) => guard.redact(text) });
	registry.install(observabilityExtension());
	// The Home Assistant tools read the live bridge, undo log and accounts through `live`, set once the runtime exists.
	registry.install(createHaExtension({ ha: () => ha, undo: () => live.runtime?.haUndo, actor: (userId) => auth.actor(userId), redact: (text) => guard.redact(text) }));
	registry.install(createAppletExtension({ applets, ha }));
	registry.install(createShowExtension());
	// Installed Pi packages (src/packages): skills join the runbooks, providers Settings → Models, tools this registry
	// slot (deferred). Loaded at boot; install/update/remove and a Settings → Packages save reload them live.
	const packages = new PackageManager({
		dataDir: config.dataDir,
		settings: settingsStore,
		redact: (text) => guard.redact(text),
		reservedTools: new Set([...Object.keys(OWN_TOOL_CLASSES), ...GUARD_CLASSIFIED_TOOLS]),
		...(options.packages?.gitMirror === undefined ? {} : { gitMirror: options.packages.gitMirror }),
		onLoaded: (loaded) => {
			brain.skills.setPackageSkills(loaded.skills);
			modelSetup.setExtensionProviders(loaded.providers);
			registry.install(loaded.extension);
		},
	});
	registry.install(packages.loaded().extension);
	await packages.reload().catch((error) => console.warn(`[jeffi] could not load the installed packages: ${(error as Error).message}`));
	const idleCompaction = new IdleCompaction();
	registry.install(idleCompaction.extension);
	// Installed before the gate: jeffi-gate stays strictly the last extension installed on the registry.
	const unwatchToolSearch = installToolSearchWatcher(registry, brain.mcp);

	// The run-end events of the diagnostic logs.
	if (options.diagnostics !== undefined) registry.install(options.diagnostics.extension);

	// Installed last: an approval binds to the arguments it saw, so no later hook may rewrite them.
	// The timeout is read at every approval: Settings → General applies to the next one.
	const approvalTimeoutMs = () => options.approvalTimeoutMs ?? settingsStore.value(GENERAL_SECTION).approvalTimeoutMinutes * 60_000;
	const firstContact = createFirstContact({ hosts, vault: vault.firstContactVault() });
	const home: GateOptions["home"] = (call) => describeHomeCall(ha, call, (text) => guard.redact(text));
	registry.install(createGateExtension({ guard, hosts, approvalTimeoutMs, firstContact, vault: vault.gateHooks(), browser: browser.gate(), home }));
	return { packages, unwatchToolSearch, observabilityExtension, approvalTimeoutMs, idleCompaction };
}
