/**
 * The capability registry: one owner per capability and per low-level sink. scripts/quality-gate.ts reads CAPABILITIES
 * at runtime (sink ownership, forbidden duplicate exports); `tsgo` checks CapabilityEntrypointChecks, so renaming or
 * deleting a canonical entrypoint fails `npm run typecheck`. See architecture/principles.md.
 */

export interface CapabilitySpec {
	id: string;
	summary: string;
	/** Repo-relative path prefixes that own this capability. */
	owners: readonly string[];
	/** Canonical entrypoints agents extend instead of duplicating (shown in violation messages). */
	entrypoints: readonly string[];
	/** Module specifiers only `owners` may import in production `src/` files. */
	ownedImports?: readonly string[];
	/** Exported identifier patterns (regex source) forbidden in production `src/` files outside `owners`. */
	forbidExportsOutsideOwners?: readonly { pattern: string; hint: string }[];
}

export const CAPABILITIES: readonly CapabilitySpec[] = [
	{
		id: "sqlite-persistence",
		summary: "Every node:sqlite database is opened and migrated by the store owners.",
		owners: [
			"packages/server/src/store/",
			"packages/server/src/applets/state-store.ts",
			"packages/server/src/applets/store.ts",
			"packages/server/src/auth/store.ts",
			"packages/server/src/ha/undo.ts",
			"packages/server/src/harness/conversation-prefs.ts",
			"packages/server/src/hosts/store.ts",
			"packages/server/src/hosts/trust.ts",
			"packages/server/src/memory/memory-store.ts",
		],
		entrypoints: ["SettingsDb (packages/server/src/store/db.ts)", "SettingsStore (packages/server/src/store/settings.ts)", "MemoryStore (packages/server/src/memory/memory-store.ts)"],
		ownedImports: ["node:sqlite"],
	},
	{
		id: "settings-sections-rpc",
		summary: "Settings CRUD is one generic RPC over SETTINGS_SPECS, not per-section protocol frames.",
		owners: ["packages/server/src/api/settings-sections.ts", "packages/server/src/store/settings.ts", "packages/shared/src/protocol.ts"],
		entrypoints: ["SETTINGS_SPECS (packages/server/src/api/settings-sections.ts)", "SettingsStore (packages/server/src/store/settings.ts)"],
		forbidExportsOutsideOwners: [{ pattern: "^SETTINGS_SPECS$", hint: "Register new settings sections in SETTINGS_SPECS instead of parallel specs" }],
	},
	{
		id: "secret-redaction",
		summary: "Secrets are redacted, masked and scrubbed from exports in one place each.",
		owners: ["packages/server/src/guard/redact.ts", "packages/server/src/vault/mask.ts", "packages/server/src/store/export.ts", "packages/server/src/api/export-api.ts"],
		entrypoints: ["redactText / redactJson (packages/server/src/guard/redact.ts)", "SecretMask (packages/server/src/vault/mask.ts)", "maskSecretArgs (packages/server/src/api/export-api.ts)"],
		forbidExportsOutsideOwners: [{ pattern: "^(SecretMask|redactText|maskingGuard|maskSecretArgs)$", hint: "Extend redactText / SecretMask / maskSecretArgs instead of creating a parallel redaction helper" }],
	},
	{
		id: "command-and-egress-guard",
		summary: "Every tool call is classified and policy-checked by the guard.",
		owners: ["packages/server/src/guard/", "packages/server/src/config/guard.ts", "packages/server/src/config/policy.ts"],
		entrypoints: ["createGuard / classifyToolCall (packages/server/src/guard/guard.ts)", "classifyCommand (packages/server/src/guard/classify.ts)"],
		forbidExportsOutsideOwners: [{ pattern: "^(classifyCommand|classifyToolCall)$", hint: "Extend createGuard / classifyCommand in packages/server/src/guard/" }],
	},
	{
		id: "approval-gate-and-call-memos",
		summary: "The approval gate owns call-context memo keys.",
		owners: ["packages/server/src/approvals/"],
		entrypoints: ["CALL_MEMO (packages/server/src/approvals/call-context.ts)", "createGateExtension (packages/server/src/approvals/gate.ts)"],
		forbidExportsOutsideOwners: [{ pattern: "^CALL_MEMO$", hint: "Define call-context memo keys only in packages/server/src/approvals/call-context.ts" }],
	},
	{
		id: "ssh-hosts-and-trust",
		summary: "SSH hosts, host keys and trust.",
		owners: ["packages/server/src/hosts/"],
		entrypoints: ["HostManager (packages/server/src/hosts/manager.ts)", "HostStore (packages/server/src/hosts/store.ts)", "resolveArg (packages/server/src/hosts/resolve.ts)"],
		forbidExportsOutsideOwners: [{ pattern: "^(HostManager|HostStore)$", hint: "Extend HostManager / HostStore in packages/server/src/hosts/" }],
	},
	{
		id: "unified-memory-and-quarantine",
		summary: "Durable notes, incidents and quarantine.",
		owners: ["packages/server/src/memory/"],
		entrypoints: ["MemoryStore (packages/server/src/memory/memory-store.ts)", "MemoryQuarantine (packages/server/src/memory/quarantine.ts)"],
		forbidExportsOutsideOwners: [{ pattern: "^(MemoryStore|MemoryQuarantine)$", hint: "All durable notes, incidents, and quarantine live in packages/server/src/memory/" }],
	},
	{
		id: "vault-bitwarden",
		summary: "The bw CLI and vault secrets.",
		owners: ["packages/server/src/vault/"],
		entrypoints: ["VaultRuntime (packages/server/src/vault/index.ts)", "VaultService (packages/server/src/vault/service.ts)"],
	},
	{
		id: "browser-and-live-vnc",
		summary: "The managed browser, its docker CLI calls and the noVNC live view.",
		owners: ["packages/server/src/browser/", "packages/web/src/lib/live-view.ts", "packages/web/src/lib/live-gestures.ts", "packages/web/src/lib/live-keys.ts", "packages/web/src/lib/live-socket.ts", "packages/web/src/components/browser/"],
		entrypoints: [
			"BrowserManager (packages/server/src/browser/manager.ts)",
			"BrowserSession (packages/server/src/browser/session.ts)",
			"bridgeVnc (packages/server/src/browser/vnc.ts)",
			"live-view helpers (packages/web/src/lib/live-view.ts, live-socket.ts)",
		],
		ownedImports: ["@novnc/novnc", "@novnc/novnc/lib/rfb.js"],
	},
	{
		id: "notifications",
		summary: "Notifications (Web Push, outbound webhook, Home Assistant phone) and the dead-man's switch.",
		owners: ["packages/server/src/notify/"],
		entrypoints: ["NotifyService (packages/server/src/notify/index.ts)"],
	},
	{
		id: "observability",
		summary: "Observability tools.",
		owners: ["packages/server/src/observability/"],
		entrypoints: ["createObservabilityTools (packages/server/src/observability/tools.ts)"],
	},
	{
		id: "pi-packages",
		summary: "Installed Pi packages (npm/git): fetching, the host module shims, and loading their skills, providers and tools.",
		owners: ["packages/server/src/packages/"],
		entrypoints: ["PackageManager (packages/server/src/packages/manager.ts)"],
	},
	{
		id: "admin-terminal",
		summary: "Owner-only interactive PTY runtime shell over /ws/terminal for installing CLIs and authenticating subscriptions.",
		owners: ["packages/server/src/terminal/", "packages/web/src/components/settings/TerminalScreen.tsx"],
		entrypoints: ["TerminalHub (packages/server/src/terminal/ws.ts)", "TerminalScreen (packages/web/src/components/settings/TerminalScreen.tsx)"],
		ownedImports: ["@xterm/xterm", "@xterm/addon-fit", "@xterm/addon-web-links", "@xterm/xterm/css/xterm.css"],
	},
	{
		id: "auth-and-origins",
		summary: "User authentication, sessions, Home Assistant SSO/OAuth and origin validation.",
		owners: ["packages/server/src/auth/"],
		entrypoints: ["AuthStore (packages/server/src/auth/store.ts)", "OriginPolicy (packages/server/src/auth/origins.ts)"],
		forbidExportsOutsideOwners: [{ pattern: "^OriginPolicy$", hint: "Origin validation belongs exclusively in packages/server/src/auth/origins.ts" }],
	},
	{
		id: "applets",
		summary: "Applets: small approved programs, run in a sandbox with direct helpers, and shown in Home Assistant over its MQTT.",
		owners: ["packages/server/src/applets/"],
		entrypoints: ["AppletService (packages/server/src/applets/service.ts)", "runApplet (packages/server/src/applets/runner.ts)", "AppletMqtt (packages/server/src/applets/ha-mqtt.ts)"],
	},
	{
		id: "home-assistant",
		summary: "Home Assistant Core WebSocket/REST client, live registry cache, undo snapshots, tools and voice for room speakers.",
		owners: ["packages/server/src/ha/"],
		entrypoints: ["HaClient (packages/server/src/ha/client.ts)", "createHaTools (packages/server/src/ha/tools.ts)", "HaUndoStore (packages/server/src/ha/undo.ts)", "Supervisor (packages/server/src/ha/supervisor.ts)", "VoiceTurns (packages/server/src/ha/voice.ts)", "WyomingServer (packages/server/src/ha/wyoming.ts)"],
		forbidExportsOutsideOwners: [{ pattern: "^(HaClient|HaUndoStore|createHaTools)$", hint: "All Home Assistant Core connections, tools and undo snapshots belong exclusively in packages/server/src/ha/" }],
	},
	{
		id: "diagnostics",
		summary: "Diagnostic logs of the agent itself: safe events, the daily files, sending them to a log server.",
		owners: ["packages/server/src/diagnostics/"],
		entrypoints: ["Diagnostics (packages/server/src/diagnostics/index.ts)", "reportProblem (packages/server/src/diagnostics/problem.ts)"],
		ownedImports: ["@opentelemetry/exporter-logs-otlp-proto", "@opentelemetry/resources", "@opentelemetry/sdk-logs"],
	},
];

/** Never used at runtime: `tsgo` fails when a canonical entrypoint is renamed or deleted. */
export type CapabilityEntrypointChecks = [
	(typeof import("../packages/server/src/store/db.ts"))["SettingsDb"],
	(typeof import("../packages/server/src/applets/runner.ts"))["runApplet"],
	(typeof import("../packages/server/src/applets/service.ts"))["AppletService"],
	(typeof import("../packages/server/src/applets/ha-mqtt.ts"))["AppletMqtt"],
	(typeof import("../packages/server/src/store/settings.ts"))["SettingsStore"],
	(typeof import("../packages/server/src/packages/manager.ts"))["PackageManager"],
	(typeof import("../packages/server/src/terminal/ws.ts"))["TerminalHub"],
	(typeof import("../packages/server/src/ha/client.ts"))["HaClient"],
	(typeof import("../packages/server/src/ha/tools.ts"))["createHaTools"],
	(typeof import("../packages/server/src/ha/undo.ts"))["HaUndoStore"],
	(typeof import("../packages/server/src/ha/supervisor.ts"))["Supervisor"],
	(typeof import("../packages/server/src/ha/voice.ts"))["VoiceTurns"],
	(typeof import("../packages/server/src/ha/wyoming.ts"))["WyomingServer"],
	(typeof import("../packages/server/src/diagnostics/problem.ts"))["reportProblem"],
	(typeof import("../packages/server/src/memory/memory-store.ts"))["MemoryStore"],
	(typeof import("../packages/server/src/memory/quarantine.ts"))["MemoryQuarantine"],
	(typeof import("../packages/server/src/api/settings-sections.ts"))["SETTINGS_SPECS"],
	(typeof import("../packages/server/src/guard/redact.ts"))["redactText"],
	(typeof import("../packages/server/src/guard/redact.ts"))["redactJson"],
	(typeof import("../packages/server/src/vault/mask.ts"))["SecretMask"],
	(typeof import("../packages/server/src/api/export-api.ts"))["maskSecretArgs"],
	(typeof import("../packages/server/src/guard/guard.ts"))["createGuard"],
	(typeof import("../packages/server/src/guard/guard.ts"))["classifyToolCall"],
	(typeof import("../packages/server/src/guard/classify.ts"))["classifyCommand"],
	(typeof import("../packages/server/src/approvals/call-context.ts"))["CALL_MEMO"],
	(typeof import("../packages/server/src/approvals/gate.ts"))["createGateExtension"],
	(typeof import("../packages/server/src/hosts/manager.ts"))["HostManager"],
	(typeof import("../packages/server/src/hosts/store.ts"))["HostStore"],
	(typeof import("../packages/server/src/hosts/resolve.ts"))["resolveArg"],
	(typeof import("../packages/server/src/vault/index.ts"))["VaultRuntime"],
	(typeof import("../packages/server/src/vault/service.ts"))["VaultService"],
	(typeof import("../packages/server/src/browser/manager.ts"))["BrowserManager"],
	(typeof import("../packages/server/src/browser/session.ts"))["BrowserSession"],
	(typeof import("../packages/server/src/browser/vnc.ts"))["bridgeVnc"],
	(typeof import("../packages/server/src/notify/index.ts"))["NotifyService"],
	(typeof import("../packages/server/src/observability/tools.ts"))["createObservabilityTools"],
	(typeof import("../packages/server/src/auth/store.ts"))["AuthStore"],
	(typeof import("../packages/server/src/auth/origins.ts"))["OriginPolicy"],
	(typeof import("../packages/web/src/lib/live-socket.ts"))["vncUrl"],
];
