/**
 * The agent's "brain extensions", wired in one place for the runtime: memory (notes, runbooks, incidents), subagents,
 * and MCP servers (including the built-in `web_access` server). `createBrain()` builds them from the config; the
 * runtime installs `extensions` before the approval gate (so every tool is gated) and starts MCP once the Harness is open.
 */
import type { Diagnostics } from "../diagnostics/index.ts";
import { join } from "node:path";
import type { Extension, Registry } from "@earendil-works/pi-durable";
import { BROWSER_SECTION } from "../browser/config.ts";
import { GENERAL_SECTION } from "../config/general.ts";
import type { LoadedConfig } from "../config/index.ts";
import type { GuardSettings } from "../guard/types.ts";
import { defaultGuardSettings } from "../guard/index.ts";
import type { HostManager } from "../hosts/manager.ts";
import { DEFAULT_TOOL_SEARCH_ABOVE, type McpConfig, type McpOAuthClients } from "../mcp/config.ts";
import { MCP_EXTENSION_PREFIX, McpManager } from "../mcp/manager.ts";
import { McpUiStore } from "../mcp/ui-store.ts";
import { SEARCH_SECTION, searchPlan } from "../mcp/web-access.ts";
import { MemoryStore } from "../memory/memory-store.ts";
import { MemoryQuarantine } from "../memory/quarantine.ts";
import { SkillsLibrary } from "../memory/skills.ts";
import { type SettingsStore } from "../store/settings.ts";
import { createMemoryExtension, type EpisodeRecallHooks, renderMemoryIndex, renderNotesIndex } from "../memory/tools.ts";
import { BROWSER_ROLE, type Role, RoleLibrary } from "./roles.ts";
import { createSubagentExtension } from "./subagent.ts";

export interface BrainOverrides {
	/** Override the built-in `web_access` binary path (tests); `null` skips starting the built-in `web_access` server. */
	webAccessBin?: string | null;
	/** Override whether web search is considered active for prompt/role notes (tests). */
	searchActive?: () => boolean;
	/** Servers fixed in code instead of the ones saved in Settings → MCP servers (tests); the UI cannot change them. */
	mcp?: McpConfig;
	mcpBackoff?: { baseMs: number; maxMs: number };
}

export interface Brain {
	/** General long-term memory, host notes and incidents (jeffi.sqlite, Settings → Memory). */
	memory: MemoryStore;
	skills: SkillsLibrary;
	/** Unverified notes and incidents that unattended runs wrote, for the owner's review. */
	quarantine: MemoryQuarantine;
	roles: RoleLibrary;
	mcp: McpManager;
	/** Settings → MCP servers: UI-managed servers, their secrets and the owner's tool classes. */
	mcpUi: McpUiStore;
	extensions: Extension[];
	prompt: {
		notesIndex: () => string;
		memoryIndex: () => string;
		skillsIndex: () => string | undefined;
		rolesIndex: () => string | undefined;
		oauthServerNames: () => readonly string[];
		householdServerNames: () => readonly string[];
		subagents: true;
	};
	/** Boot-log lines: config problems that disabled a part (never values of secrets). */
	notices: string[];
}

export const NO_SEARCH_NOTE =
	"mcp__web_access__web_search is not available on this Jeffi (no search provider is set in Settings → Web search). Use mcp__web_access__fetch_content on URLs you know or were given: official documentation, release notes, upstream issue trackers, vendor advisories.";

export function roleUsesWebSearch(role: Pick<Role, "tools">): boolean {
	return role.tools.some((t) => t === "mcp__web_access__web_search" || t === "mcp__web_access__*" || t === "web_search");
}

export function createBrain(options: {
	config: LoadedConfig;
	hosts: HostManager;
	registry: Registry;
	/** The one shared settings store (memory runs on its connection; skills, roles and MCP servers read it). */
	settingsStore: SettingsStore;
	/** Policy settings (Settings → Policy, live): memory quarantine limits. */
	settings?: () => GuardSettings;
	overrides?: BrainOverrides;
	/** Settings → MCP servers store (the runtime shares it with the guard). */
	mcpUi?: McpUiStore;
	/** Per-person OAuth connection pool for remote MCP servers. */
	mcpOAuth?: McpOAuthClients;
	/** Daemon environment for allowlisted MCP child processes (default: process.env). */
	env?: NodeJS.ProcessEnv;
	version?: string;
	/** The guard's redaction (known secrets too), for MCP results before they are cut or saved. */
	redact: (text: string) => string;
	/** The guard's secret check (known secrets too) for memory writes; the built-in redaction patterns always apply. */
	looksSecret?: (text: string) => boolean;
	/** `episode_recall`'s primary-chat scope and transcript reads (src/harness/episodes.ts, late-bound by the runtime). */
	episodes?: EpisodeRecallHooks;
	diagnostics?: Diagnostics;
}): Brain {
	const { config, hosts, registry } = options;
	const overrides = options.overrides ?? {};
	const settings = options.settings ?? defaultGuardSettings;
	const notices: string[] = [];
	const memory = new MemoryStore({ dataDir: config.dataDir, db: options.settingsStore.db, ...(options.looksSecret === undefined ? {} : { looksSecret: options.looksSecret }) });
	// Custom roles and runbooks live in the settings database and are read live (a save applies from the next request).
	const skills = new SkillsLibrary(options.settingsStore);
	const quarantine = new MemoryQuarantine({ memory, limits: () => settings().memory });
	const roles = new RoleLibrary(options.settingsStore, () => (options.settingsStore.value(BROWSER_SECTION).enabled ? [BROWSER_ROLE] : []));
	for (const problem of skills.problems) notices.push(`ignored: ${problem}`);

	const searchActive = overrides.searchActive ?? (() => searchPlan(options.settingsStore.value(SEARCH_SECTION), options.settingsStore.secrets).active);
	const plan = searchPlan(options.settingsStore.value(SEARCH_SECTION), options.settingsStore.secrets);
	if (plan.problem) notices.push(plan.problem);
	notices.push(plan.active ? `web_search via ${plan.provider}` : "web_search off (set it up in Settings → Web search)");

	const extensions: Extension[] = [
		createMemoryExtension({ memory, skills, quarantine, ...(options.episodes === undefined ? {} : { episodes: options.episodes }) }),
		createSubagentExtension({
			roles,
			// Read at each spawn: a new cap from Settings → General applies to the next sub-agent. Running ones are never stopped.
			maxConcurrent: () => options.settingsStore.value(GENERAL_SECTION).subagentsMaxConcurrent,
			// Read at each spawn: Settings → Web search can turn search on or off while the server runs.
			roleNotes: (role) => (!searchActive() && roleUsesWebSearch(role) ? NO_SEARCH_NOTE : undefined),
		}),
	];

	const mcpConfig: McpConfig = overrides.mcp ?? { toolSearchAbove: DEFAULT_TOOL_SEARCH_ABOVE, servers: [] };
	// Servers the owner added in Settings → MCP servers; a fixed server of the same name wins.
	const mcpUi = options.mcpUi ?? new McpUiStore(options.settingsStore);
	const fixedNames = new Set(mcpConfig.servers.map((s) => s.name));
	for (const s of mcpUi.servers()) if (fixedNames.has(s.name)) notices.push(`mcp: UI server "${s.name}" is ignored: a fixed server has that name`);
	const mcp = new McpManager({
		config: mcpConfig,
		uiServers: mcpUi.servers().filter((s) => !fixedNames.has(s.name)).map((s) => mcpUi.spec(s)),
		registry,
		hosts,
		redact: options.redact,
		dataDir: config.dataDir,
		...(options.env ? { env: options.env } : {}),
		...(options.version ? { version: options.version } : {}),
		...(options.mcpOAuth ? { oauth: options.mcpOAuth } : {}),
		cacheTools: (server, tools) => mcpUi.setCachedTools(server, tools),
		...(options.diagnostics ? { diagnostics: options.diagnostics } : {}),
		baseToolCount: () => registry.snapshot().tools().filter((t) => !t.extension.name.startsWith(MCP_EXTENSION_PREFIX) && t.tool.name !== "tool_search").length,
		...(overrides.mcpBackoff ? { backoff: overrides.mcpBackoff } : {}),
		log: (line) => console.log(`[jeffi] ${line}`),
		// Full text of results too long for the model, redacted, for mcp_output_read; under the data dir.
		outputsDir: join(config.dataDir, "outputs", "mcp"),
	});
	const allServers = [...mcpConfig.servers.map((s) => ({ name: s.name, enabled: s.enabled, ui: false })), ...mcpUi.servers().filter((s) => !fixedNames.has(s.name)).map((s) => ({ name: s.name, enabled: s.enabled, ui: true }))];
	if (allServers.length > 0) notices.push(`mcp: ${allServers.map((s) => `${s.name}${s.ui ? " (ui)" : ""}${s.enabled ? "" : " (disabled)"}`).join(", ")}`);

	return {
		memory,
		skills,
		quarantine,
		roles,
		mcp,
		mcpUi,
		extensions,
		prompt: {
			notesIndex: () => renderNotesIndex(memory),
			memoryIndex: () => renderMemoryIndex(memory),
			skillsIndex: () => skills.index(),
			rolesIndex: () => rolesIndex(roles),
			// Only servers whose tools are registered: the member sandbox offers tool_search exactly when such tools exist.
			oauthServerNames: () => mcp.oauthServers().filter((s) => s.enabled && mcp.toolNames(s.name).length > 0).map((s) => s.name),
			householdServerNames: () => mcp.householdServers(),
			subagents: true,
		},
		notices,
	};
}

/** The roles the `subagent` tool offers right now, for the prompt (live: read at every request). */
export function rolesIndex(roles: RoleLibrary): string | undefined {
	const lines = [...roles.roles.values()].map((r) => `- ${r.name}: ${r.description}`);
	if (lines.length === 0) return undefined;
	return `Roles for the subagent tool (its \`role\` argument):\n${lines.join("\n")}`;
}
