/**
 * The generic settings RPC (packages/shared/src/settings-protocol.ts): one flat map of sections, `getSettingsView` and
 * `saveSettingsSection`. A save checks the revision the screen was built on (inside the transaction, so a stale screen
 * never touches secrets either), validates, commits section and secrets together, applies live through the section's
 * change listeners, writes one audit line that names what changed and never a value, and broadcasts the new view.
 */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { CommandClass, GeneralMeta, HouseholdMeta, HouseholdValues, CustomRunbookFields, InstructionsMeta, InstructionsValues, Json, ObservabilityMeta, PackagesMeta, PolicyDoc, PolicyLockedPath, PolicyLockedTool, RoleView, RunbooksMeta, RunbooksValues, RolesMeta, RolesValues, ServerFrame, SettingsClientFrame, SettingsSectionId, SettingsView } from "@jeffi/shared/protocol";
import { INSTRUCTIONS_MAX, OBSERVABILITY_SOURCE_IDS } from "@jeffi/shared/protocol";
import { BROWSER_CAPS, BROWSER_SECTION } from "../browser/config.ts";
import { builtinProtectedPaths } from "../config/guard.ts";
import { DIAGNOSTICS_SECRETS, DIAGNOSTICS_SECTION, usedSecrets } from "../diagnostics/settings.ts";
import { GENERAL_DEFAULTS, GENERAL_SECTION } from "../config/general.ts";
import { OWN_TOOL_CLASSES, POLICY_SECTION } from "../config/policy.ts";
import { SEVERITY } from "../guard/classify.ts";
import { BUILTIN_SECRET_SHAPES } from "../guard/paths.ts";
import { defaultPolicyDoc, GUARD_CLASSIFIED_TOOLS, POLICY_LIMITS } from "../guard/policy.ts";
import { BUILTIN_ROLES, BROWSER_ROLE, ROLE_LIMITS, ROLES_SECTION } from "../agents/roles.ts";
import { HOUSEHOLD_SECTION, planUserPatches } from "../auth/household.ts";
import { AuthError } from "../auth/store.ts";
import { MQTT_SECTION } from "../applets/ha-mqtt.ts";
import { HA_SAVE_WAIT_MS, HA_SECTION, HA_TOKEN_SECRET, VOICE_SECTION } from "../ha/settings.ts";
import { INSTRUCTIONS_SECTION, ROLES_OFF_BY_DEFAULT } from "../harness/instructions.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import { NOTIFY_SECTION, NOTIFY_TOKEN_SECRET } from "../notify/settings.ts";
import { RUNBOOK_LIMITS, RUNBOOKS_SECTION } from "../memory/skills.ts";
import { checkPassword, normalizeSubmitted } from "../observability/api.ts";
import { OBSERVABILITY_SECTION, resolveObservability, secretName, secretNamesOf, SOURCE_LABEL } from "../observability/settings.ts";
import { broadcastMcpView } from "../mcp/api.ts";
import { VAULT_SECTION } from "../vault/settings.ts";
import { WEB_ACCESS_SERVER } from "../mcp/config.ts";
import { suggestedClass } from "../mcp/ui-store.ts";
import { isKeyedSearchProvider, KEYED_SEARCH_LABELS, KEYED_SEARCH_PROVIDERS, SEARCH_SECTION, searchMetaFrom, searchSecret } from "../mcp/web-access.ts";
import { ensureAgentKey } from "../hosts/store.ts";
import { PACKAGES_SECTION } from "../packages/store.ts";
import { changedKeys, type SettingsSection } from "../store/settings.ts";
import type { NotifyService } from "../notify/index.ts";
import { pathExists } from "../store/exists.ts";
export class SettingsSectionError extends Error {
	override name = "SettingsSectionError";
}

export interface SettingsCtx {
	runtime: AgentRuntime;
	notify?: NotifyService;
}

export interface SecretFieldSpec {
	name: string;
	label: string;
	/** Default: /^\S{8,4096}$/ (trimmed); override when spaces/1-char are allowed (e.g. passwords). */
	check?: (raw: string) => string;
}
export interface SectionSpec<T = any> {
	sectionDef: SettingsSection<T>;
	auditLabel: string;
	defaults?: () => T;
	secrets?: Record<string, SecretFieldSpec>;
	prepare?: (rawValues: unknown, ctx: SettingsCtx) => unknown;
	validate?: (values: T, hasSecret: (key: string) => boolean, ctx: SettingsCtx) => void | Promise<void>;
	meta?: (ctx: SettingsCtx, values: T) => Json | Promise<Json>;
	/** Runs before a `settings_get` answers (not before the view an own change broadcasts): bring live facts up to date for `meta`. */
	refresh?: (ctx: SettingsCtx) => Promise<void>;
	afterSave?: (ctx: SettingsCtx, broadcast: (frame: ServerFrame) => void) => void | Promise<void>;
	/** The secrets these values point at that an import needs entered again (the file carries none), by name. */
	requiredSecrets?: (values: T) => string[];
	/** Runs inside the transaction right after the pending secrets are applied; returned strings join the audit line. */
	onCommit?: (ctx: SettingsCtx, values: T, rawValues: unknown, pending: Record<string, { set?: string; delete?: boolean }>) => string[] | void;
	/** Customizes the note of the guard's audit line. */
	auditNote?: (values: T, before: T, secretActions: string[]) => string;
}

const DEFAULT_SECRET = /^\S{8,4096}$/;

/** The rows the owner cannot change: the server's own tools and the host tools the guard classifies itself. */
const LOCKED_TOOLS: PolicyLockedTool[] = [
	...GUARD_CLASSIFIED_TOOLS.map((name) => ({ name, class: "guard" as const, why: "the guard classifies every call itself (the command, the path)" })),
	...Object.entries(OWN_TOOL_CLASSES)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, cls]) => ({ name, class: cls, why: "Jeffi's own tool: its class is part of Jeffi" })),
];

function lockedPaths(runtime: AgentRuntime): PolicyLockedPath[] {
	const seen = new Set<string>();
	const out: PolicyLockedPath[] = [];
	for (const p of builtinProtectedPaths(runtime.config)) {
		const path = resolve(p.path);
		if (seen.has(path)) continue;
		seen.add(path);
		out.push({ path, readForbidden: p.readForbidden === true, label: p.label ?? "the agent's own files" });
	}
	for (const s of BUILTIN_SECRET_SHAPES) out.push({ path: s.path, readForbidden: s.readForbidden, label: `${s.label} (on every host)` });
	return out;
}

/**
 * Checks that need what the server knows right now (the section's parser is pure): an exact row for an MCP tool its server
 * marks destructive may not make it milder. (A pattern such as `mcp__x__*: read` may cover it: the guard keeps that tool
 * destructive whatever the row says, see classifyToolCall.)
 */
export function checkFloors(runtime: AgentRuntime, values: PolicyDoc): void {
	const problems: string[] = [];
	for (const t of runtime.brain.mcp.tools()) {
		const floor = runtime.brain.mcp.floor(t.name);
		const cls = values.tools[t.name] as CommandClass | undefined;
		if (floor !== undefined && cls !== undefined && SEVERITY[cls] < SEVERITY[floor]) problems.push(`tools.${t.name}: its server marks it destructive; it cannot be ${cls}`);
	}
	if (problems.length > 0) throw new SettingsSectionError(problems.join("; "));
}

const roleView = (r: { name: string; description: string; model?: string; tools: string[]; maxTurns?: number; access: "read-only" | "inherit"; instructions: string }, extra: Partial<RoleView>): RoleView => ({
	name: r.name,
	description: r.description,
	tools: [...r.tools],
	access: r.access,
	instructions: r.instructions,
	...(r.model === undefined ? {} : { model: r.model }),
	...(r.maxTurns === undefined ? {} : { maxTurns: r.maxTurns }),
	source: "builtin",
	...extra,
});

/** The `roles` section's meta: built-in and custom roles with the limits (as the old `rolesView` did, minus the revision). */
function rolesMeta(runtime: AgentRuntime): RolesMeta {
	const roles = runtime.brain.roles;
	const custom = roles.custom();
	const customNames = new Set(custom.map((r) => r.name));
	const available = new Set(roles.builtin().map((r) => r.name));
	const builtinNames = new Set([...BUILTIN_ROLES, BROWSER_ROLE].map((r) => r.name));
	return {
		builtin: [...BUILTIN_ROLES, BROWSER_ROLE].map((r) => roleView(r, { source: "builtin", available: available.has(r.name), ...(customNames.has(r.name) ? { replaced: true } : {}) })),
		custom: custom.map((r) => roleView(r, { source: "custom", ...(builtinNames.has(r.name) ? { overrides: true } : {}) })),
		limits: { maxRoles: ROLE_LIMITS.maxRoles, maxInstructions: ROLE_LIMITS.maxInstructions, maxDescription: ROLE_LIMITS.maxDescription },
	};
}

/** The `runbooks` section's meta: built-in and custom runbooks with the limits (as the old `runbooksView` did, minus the revision). */
function runbooksMeta(runtime: AgentRuntime): RunbooksMeta {
	const skills = runtime.brain.skills;
	const custom = skills.custom();
	const customNames = new Set(custom.map((r) => r.name));
	const builtin = skills.builtin();
	const builtinNames = new Set(builtin.map((r) => r.name));
	return {
		builtin: builtin.map((s) => ({ name: s.name, description: s.description, source: "builtin" as const, bytes: skills.builtinBytes(s.name), ...(customNames.has(s.name) ? { replaced: true } : {}) })),
		custom: custom.map((c) => ({ name: c.name, description: c.description, source: "custom" as const, bytes: Buffer.byteLength(c.body, "utf8"), updatedAt: c.updatedAt, ...(builtinNames.has(c.name) ? { overrides: true } : {}) })),
		limits: { maxBodyBytes: RUNBOOK_LIMITS.maxBodyBytes, maxRunbooks: RUNBOOK_LIMITS.maxRunbooks, maxDescription: RUNBOOK_LIMITS.maxDescription },
	};
}

/** The `packages` section's meta: what each installed package offers, a provider `ready` when its auth check passes. */
async function packagesMeta(runtime: AgentRuntime): Promise<Json> {
	const models = runtime.modelSetup.models;
	const ready = async (id: string) => (await models.checkAuth(id).catch(() => undefined)) !== undefined;
	const packages = await Promise.all(runtime.packages.infos().map(async (info) => ({ ...info, providers: await Promise.all(info.providers.map(async (p) => ({ ...p, ready: await ready(p.id) }))) })));
	return { packages, claudeConfigDir: runtime.packages.claudeConfigDir() } satisfies PackagesMeta as unknown as Json;
}

/** A password field: any one line, spaces included. */
function passwordField(name: string, label: string): SecretFieldSpec {
	return {
		name,
		label,
		check: (value) => {
			try {
				return checkPassword(value, label);
			} catch (error) {
				throw new SettingsSectionError((error as Error).message);
			}
		},
	};
}

/** The flat secret fields of the `observability` section: `"<source>.token"` / `"<source>.password"` for all three sources. */
const OBSERVABILITY_SECRETS: Record<string, SecretFieldSpec> = Object.fromEntries(
	OBSERVABILITY_SOURCE_IDS.flatMap((id) => [
		[`${id}.token`, { name: secretName(id, "token"), label: `${SOURCE_LABEL[id]} token` }],
		[`${id}.password`, passwordField(secretName(id, "password"), `${SOURCE_LABEL[id]} password`)],
	] as const),
);

/** Secrets a saved source keeps under its auth kind (the chosen auth decides; none: neither). */
function keptSecretNames(id: (typeof OBSERVABILITY_SOURCE_IDS)[number], auth: string | undefined): Set<string> {
	if (auth === "bearer" || auth === "token") return new Set([secretName(id, "token")]);
	if (auth === "basic" || auth === "password") return new Set([secretName(id, "password")]);
	return new Set();
}

const SEARCH_SECRETS: Record<string, SecretFieldSpec> = Object.fromEntries(
	KEYED_SEARCH_PROVIDERS.map((id) => [id, { name: searchSecret(id), label: `${KEYED_SEARCH_LABELS[id]} API key` }]),
);

export const SETTINGS_SPECS: Record<SettingsSectionId, SectionSpec> = {
	general: {
		sectionDef: GENERAL_SECTION,
		auditLabel: "General",
		defaults: () => ({ ...GENERAL_DEFAULTS }),
		meta: (ctx) => ({ unreadable: ctx.runtime.settings.unreadable().map(({ section, reason }) => ({ section, reason })) }) satisfies GeneralMeta as unknown as Json,
	},
	search: {
		sectionDef: SEARCH_SECTION,
		auditLabel: "Web search",
		defaults: () => SEARCH_SECTION.defaults(),
		secrets: SEARCH_SECRETS,
		requiredSecrets: (values) => (isKeyedSearchProvider(values.provider) ? [searchSecret(values.provider)] : []),
		meta: (ctx, values) =>
			searchMetaFrom(
				values,
				ctx.runtime.settings.secrets,
				ctx.runtime.brain.mcp.server(WEB_ACCESS_SERVER),
				(t) => ctx.runtime.guard.redact(t),
			) as unknown as Json,
		afterSave: async (ctx) => {
			await ctx.runtime.reconfigureWebAccess();
		},
	},
	browser: {
		sectionDef: BROWSER_SECTION,
		auditLabel: "Browser",
		defaults: () => BROWSER_SECTION.defaults(),
		meta: async (ctx, values) => {
			const key = (await ensureAgentKey(ctx.runtime.config.dataDir)).publicKey;
			const backend = values.mode === "remote" ? "remote" : (await pathExists(ctx.runtime.browser.config.gatekeeperSocket)) ? "gatekeeper" : "direct";
			return { caps: { ...BROWSER_CAPS, source: "gatekeeper-defaults" }, backend, ...(key === undefined ? {} : { agentPublicKey: key }) };
		},
	},
	notify: {
		sectionDef: NOTIFY_SECTION,
		auditLabel: "Notifications",
		secrets: { token: { name: NOTIFY_TOKEN_SECRET, label: "token" } },
		meta: (ctx) => {
			const lastError = ctx.notify?.heartbeatError();
			return { pushDevices: ctx.notify?.push.subscriptions.length ?? 0, ...(lastError === undefined ? {} : { heartbeat: { lastError } }) };
		},
	},
	policy: {
		sectionDef: POLICY_SECTION,
		auditLabel: "Policy",
		defaults: () => defaultPolicyDoc(),
		prepare: (raw) => {
			if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new SettingsSectionError("values: the policy is missing");
			return raw;
		},
		validate: (values, _has, ctx) => checkFloors(ctx.runtime, values),
		meta: (ctx) => ({
			locked: { tools: LOCKED_TOOLS, paths: lockedPaths(ctx.runtime) },
			mcpTools: ctx.runtime.brain.mcp.tools().map((t) => {
				const floor = ctx.runtime.brain.mcp.floor(t.name);
				return {
					name: t.name,
					server: t.server,
					tool: t.tool,
					suggested: suggestedClass(t.annotations),
					...(floor === undefined ? {} : { floor }),
					...(t.description ? { description: ctx.runtime.guard.redact(t.description).slice(0, 300) } : {}),
				};
			}),
			limits: { grantsMinutes: POLICY_LIMITS.grantsMinutes, memory: POLICY_LIMITS.memory, maxRules: POLICY_LIMITS.maxRules, maxTools: POLICY_LIMITS.maxTools, maxPaths: POLICY_LIMITS.maxPaths },
		} as unknown as Json),
		afterSave: async (ctx, broadcast) => {
			// The guard has the saved paths' realpaths before the save is acknowledged.
			await ctx.runtime.guard.settled?.();
			broadcastMcpView(ctx.runtime, broadcast);
		},
	},
	instructions: {
		sectionDef: INSTRUCTIONS_SECTION,
		auditLabel: "System prompt",
		prepare: (raw, ctx) => {
			if (raw === null || typeof raw !== "object" || Array.isArray(raw) || typeof (raw as { text?: unknown }).text !== "string") throw new SettingsSectionError("instructions: text must be a string");
			const r = raw as { text: string; roles?: unknown };
			const text = r.text.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
			// The cap is checked here, not in `validate`: the export/import path (export-api.ts) may import oversized
			// instructions, which InstructionsStore truncates at read time.
			if (text.length > INSTRUCTIONS_MAX) throw new SettingsSectionError(`Your instructions are ${text.length} characters; the limit is ${INSTRUCTIONS_MAX}.`);
			let roles: Record<string, boolean> = { ...ctx.runtime.settings.value(INSTRUCTIONS_SECTION).roles };
			if (r.roles !== undefined) {
				if (r.roles === null || typeof r.roles !== "object" || Array.isArray(r.roles)) throw new SettingsSectionError("roles must be an object of role name → on/off");
				for (const [name, on] of Object.entries(r.roles)) {
					if (ctx.runtime.brain.roles.get(name) === undefined) throw new SettingsSectionError(`unknown sub-agent role ${name}`);
					roles[name] = on === true;
				}
			}
			return { text, roles, updatedAt: Date.now() };
		},
		meta: (ctx) => ({
			max: INSTRUCTIONS_MAX,
			roles: ctx.runtime.brain.roles.names().map((name) => {
				const role = ctx.runtime.brain.roles.get(name)!;
				return { name, source: role.source === "builtin" ? "builtin" : "custom", enabled: ctx.runtime.instructions.roleEnabled(name), defaultEnabled: !ROLES_OFF_BY_DEFAULT.includes(name) };
			}),
		} satisfies InstructionsMeta as unknown as Json),
		auditNote: (values: InstructionsValues, before: InstructionsValues) => {
			const hash = createHash("sha256").update(values.text).digest("hex").slice(0, 12);
			const switched = Object.entries(values.roles).filter(([k, v]) => before.roles[k] !== v).map(([k, v]) => `${k}=${v ? "on" : "off"}`);
			return `owner saved their instructions (${values.text.length} characters, sha256 ${hash})${switched.length > 0 ? `; sub-agents: ${switched.join(", ")}` : ""}`;
		},
	},
	roles: {
		sectionDef: ROLES_SECTION,
		auditLabel: "Sub-agents",
		prepare: (raw) => {
			if (raw === null || typeof raw !== "object" || !Array.isArray((raw as { roles?: unknown }).roles)) throw new SettingsSectionError("roles must be a list");
			return raw;
		},
		meta: (ctx) => rolesMeta(ctx.runtime) as unknown as Json,
		auditNote: (values: RolesValues) => `owner saved Sub-agents settings (${values.roles.map((r) => r.name).join(", ") || "none"})`,
		afterSave: async (ctx, broadcast) => {
			// The per-role switches of Settings → System prompt follow the role list.
			broadcast({ type: "settings_view", view: await getSettingsView(ctx, "instructions") });
		},
	},
	runbooks: {
		sectionDef: RUNBOOKS_SECTION,
		auditLabel: "Runbooks",
		prepare: (raw, ctx) => {
			if (raw === null || typeof raw !== "object" || !Array.isArray((raw as { runbooks?: unknown }).runbooks)) throw new SettingsSectionError("runbooks must be a list");
			const old = new Map(ctx.runtime.settings.value(RUNBOOKS_SECTION).runbooks.map((b) => [b.name, b]));
			const now = Date.now();
			return {
				runbooks: (raw as { runbooks: CustomRunbookFields[] }).runbooks.map((b) => {
					const prev = typeof b?.name === "string" ? old.get(b.name) : undefined;
					// An unchanged runbook keeps its `updatedAt`; a changed (or new) one is stamped now.
					const unchanged = prev !== undefined && prev.description === b.description && prev.body === b.body && typeof prev.updatedAt === "number";
					return { ...b, ...(unchanged ? { updatedAt: prev.updatedAt } : { updatedAt: now }) };
				}),
			};
		},
		meta: (ctx) => runbooksMeta(ctx.runtime) as unknown as Json,
		auditNote: (values: RunbooksValues) => `owner saved Runbooks settings (${values.runbooks.map((r) => r.name).join(", ") || "none"})`,
	},
	observability: {
		sectionDef: OBSERVABILITY_SECTION,
		auditLabel: "Observability",
		secrets: OBSERVABILITY_SECRETS,
		requiredSecrets: (values) =>
			OBSERVABILITY_SOURCE_IDS.flatMap((id) => {
				const source = values[id];
				if (source === undefined || source.auth === "none") return [];
				return secretNamesOf(id).filter((name) => name.endsWith(source.auth === "bearer" || source.auth === "token" ? "/token" : "/password"));
			}),
		prepare: (raw) => {
			try {
				// Cleans every URL (userinfo out; `http://user:pass@host` becomes basic auth) and refuses bad objects.
				return normalizeSubmitted(raw).values;
			} catch (error) {
				throw new SettingsSectionError((error as Error).message);
			}
		},
		// The credentials a URL carried are committed with the section (unless a password was sent apart); secrets the
		// chosen auth no longer uses (a removed source, a switched auth kind) are pruned. Both join the audit line.
		onCommit: (ctx, values, rawValues, pending) => {
			const store = ctx.runtime.settings;
			const notes: string[] = [];
			const { fromUrl } = normalizeSubmitted(rawValues);
			for (const id of OBSERVABILITY_SOURCE_IDS) {
				const source = values[id];
				if (source === undefined) {
					for (const n of [secretName(id, "token"), secretName(id, "password")]) {
						if (store.secrets.has(n)) {
							store.secrets.delete(n);
							notes.push(`${n} removed`);
						}
					}
					continue;
				}
				const typed = pending[`${id}.password`];
				if (fromUrl[id] !== undefined && typed === undefined) {
					store.secrets.set(secretName(id, "password"), checkPassword(fromUrl[id]!.password, `${SOURCE_LABEL[id]} password`));
					notes.push(`${secretName(id, "password")} replaced`);
				}
				const keep = keptSecretNames(id, source.auth);
				for (const n of [secretName(id, "token"), secretName(id, "password")]) {
					if (!keep.has(n) && store.secrets.has(n)) {
						store.secrets.delete(n);
						notes.push(`${n} removed`);
					}
				}
			}
			return notes;
		},
		meta: (ctx) => {
			const store = ctx.runtime.settings;
			const saved = store.value(OBSERVABILITY_SECTION);
			const { config, problems } = resolveObservability(saved, (n) => store.secrets.get(n));
			const sources = OBSERVABILITY_SOURCE_IDS.map((id) => {
				const values = saved[id];
				const secrets: Record<string, { name: string; set: boolean; last4?: string }> = {};
				for (const f of ["token", "password"] as const) {
					const v = store.secrets.get(secretName(id, f));
					secrets[f] = v === undefined ? { name: secretName(id, f), set: false } : { name: secretName(id, f), set: true, last4: v.slice(-4) };
				}
				return { id, ...(values === undefined ? {} : { values }), secrets, active: config[id] !== undefined, ...(problems[id] === undefined ? {} : { problem: problems[id]! }) };
			});
			return { sources } satisfies ObservabilityMeta as unknown as Json;
		},
	},
	diagnostics: {
		sectionDef: DIAGNOSTICS_SECTION,
		auditLabel: "Diagnostic logs",
		defaults: () => DIAGNOSTICS_SECTION.defaults(),
		secrets: {
			token: { name: DIAGNOSTICS_SECRETS.token, label: "log server token" },
			password: passwordField(DIAGNOSTICS_SECRETS.password, "log server password"),
		},
		requiredSecrets: (values) => usedSecrets(values),
		// A secret the chosen sign-in no longer uses is removed with the save.
		onCommit: (ctx, values) => {
			const used = usedSecrets(values);
			const stale = Object.values(DIAGNOSTICS_SECRETS).filter((name) => !used.includes(name) && ctx.runtime.settings.secrets.has(name));
			for (const name of stale) ctx.runtime.settings.secrets.delete(name);
			return stale.map((name) => `${name} removed`);
		},
	},
	ha: {
		sectionDef: HA_SECTION,
		auditLabel: "Home Assistant",
		defaults: () => HA_SECTION.defaults(),
		secrets: {
			token: { name: HA_TOKEN_SECRET, label: "access token" },
		},
		requiredSecrets: (values) => (values.mode === "external" ? [HA_TOKEN_SECRET] : []),
		validate: (values, hasSecret) => {
			if (values.mode === "external" && !hasSecret("token")) throw new SettingsSectionError("external mode needs a long-lived access token");
		},
		meta: (ctx) => ctx.runtime.ha.meta(ctx.runtime.settings.secrets.has(HA_TOKEN_SECRET)) as unknown as Json,
		afterSave: async (ctx) => {
			await ctx.runtime.appletsMqtt.offline();
			await ctx.runtime.ha.reconfigure(HA_SAVE_WAIT_MS);
		},
	},
	mqtt: {
		sectionDef: MQTT_SECTION,
		auditLabel: "Applets in Home Assistant",
		defaults: () => MQTT_SECTION.defaults(),
		// Turning it on needs the entity registry; turning it off, or saving it again, always works.
		validate: (values, _has, ctx) => {
			if (!values.enabled || ctx.runtime.settings.value(MQTT_SECTION).enabled) return;
			const mqtt = ctx.runtime.appletsMqtt;
			if (!mqtt.connected()) throw new SettingsSectionError("Jeffi is not connected to Home Assistant");
			const held = mqtt.held();
			if (held.length > 0) throw new SettingsSectionError(`these entities already use an id of an applet: ${held.join(", ")}`);
		},
		meta: (ctx) => ctx.runtime.appletsMqtt.meta() as unknown as Json,
	},
	voice: {
		sectionDef: VOICE_SECTION,
		auditLabel: "Voice",
		defaults: () => VOICE_SECTION.defaults(),
		meta: (ctx) => ctx.runtime.voice.state() as unknown as Json,
		// The view a save answers with says whether Home Assistant could be told.
		afterSave: (ctx) => ctx.runtime.voice.announced(),
	},
	household: {
		sectionDef: HOUSEHOLD_SECTION,
		auditLabel: "Household",
		defaults: () => HOUSEHOLD_SECTION.defaults(),
		// The stored row holds only `defaultMemberAreas`; the per-person patches go to the accounts in onCommit. The whole
		// batch is checked here, before the transaction, so no save applies some patches and then fails on a later one.
		prepare: (raw, ctx) => {
			const { users, ...stored } = (raw ?? {}) as Partial<HouseholdValues>;
			planUserPatches(ctx.runtime.auth.listUsers(), users);
			return stored;
		},
		meta: (ctx) => ({ users: ctx.runtime.auth.listUsers(), areas: ctx.runtime.ha.meta(false).areas }) satisfies HouseholdMeta as unknown as Json,
		onCommit: (ctx, _values, raw) => {
			const notes: string[] = [];
			try {
				// Planned again inside the transaction against the rows as they are now (another save may have landed).
				for (const { userId, ...patch } of planUserPatches(ctx.runtime.auth.listUsers(), (raw as Partial<HouseholdValues> | undefined)?.users)) {
					ctx.runtime.auth.updateUserPolicy(userId, patch);
					notes.push(`user ${userId} updated`);
				}
			} catch (error) {
				throw error instanceof AuthError ? new SettingsSectionError(error.message) : error;
			}
			return notes;
		},
	},
	packages: {
		sectionDef: PACKAGES_SECTION,
		auditLabel: "Packages",
		meta: (ctx) => packagesMeta(ctx.runtime),
		// Turning a package on or off: reload what the packages offer (install/update/remove reload in PackageManager).
		afterSave: async (ctx, broadcast) => {
			await ctx.runtime.packages.reload();
			broadcast({ type: "models", models: await ctx.runtime.modelSetup.view() });
		},
	},
	vault: {
		sectionDef: VAULT_SECTION,
		auditLabel: "Vault",
		defaults: () => VAULT_SECTION.defaults(),
		// Live facts (bw, the account, a log in waiting for its code) are not stored: they are the view's meta.
		meta: (ctx) => ctx.runtime.vaultRuntime.settingsMeta() as unknown as Json,
		refresh: (ctx) => ctx.runtime.vaultRuntime.refreshBw(),
		afterSave: (ctx) => ctx.runtime.vaultRuntime.applySavedSettings(),
		auditNote: (values) => `vault settings: ${values.enabled ? "on" : "off"}, folders [${values.folders.join(", ")}], idle ${values.idleMinutes} min, ssh key ${values.sshTtlMinutes} min, server ${values.server?.kind ?? "bw's own"}`,
	},
};
export async function getSettingsView(ctx: SettingsCtx, id: SettingsSectionId, options: { refresh?: boolean } = {}): Promise<SettingsView> {
	const spec = SETTINGS_SPECS[id];
	if (options.refresh === true) await spec.refresh?.(ctx);
	const store = ctx.runtime.settings;
	const saved = store.get(spec.sectionDef);
	const value = saved.value;
	const secrets = spec.secrets === undefined ? undefined : Object.fromEntries(Object.entries(spec.secrets).map(([key, s]) => { const v = store.secrets.get(s.name); return [key, v === undefined ? { set: false } : { set: true, last4: v.slice(-4) }]; }));
	return {
		section: id,
		revision: saved.revision,
		values: value as Json,
		...(spec.defaults === undefined ? {} : { defaults: spec.defaults() as Json }),
		...(secrets === undefined ? {} : { secrets }),
		...(spec.meta === undefined ? {} : { meta: await spec.meta(ctx, value) }),
	};
}

export async function saveSettingsSection(ctx: SettingsCtx, frame: SettingsClientFrame & { type: "settings_save" }, broadcast: (frame: ServerFrame) => void): Promise<SettingsView> {
	if (frame.type !== "settings_save") throw new SettingsSectionError("expected settings_save");
	const id = frame.section;
	const spec = SETTINGS_SPECS[id];
	const store = ctx.runtime.settings;
	const revision = frame.revision;
	if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) throw new SettingsSectionError("the screen did not say which version it was built on; reload and try again");

	const pending: Record<string, { set?: string; delete?: boolean }> = {};
	const secrets = spec.secrets ?? {};
	if (frame.secrets !== undefined) {
		for (const [key, value] of Object.entries(frame.secrets)) {
			const field = secrets[key];
			if (field === undefined) throw new SettingsSectionError(`unknown secret ${key} for ${spec.auditLabel}`);
			if (value === null) pending[key] = { delete: true };
			else if (typeof value === "string" && value !== "") {
				const checked = field.check?.(value) ?? (DEFAULT_SECRET.test(value.trim()) ? value.trim() : undefined);
				if (checked === undefined) throw new SettingsSectionError(`${field.label}: 8 to 4096 characters, no spaces`);
				pending[key] = { set: checked };
			}
		}
	}

	let next: unknown;
	if (frame.reset === true) {
		if (spec.defaults === undefined) throw new SettingsSectionError(`${spec.auditLabel} does not support reset`);
		next = spec.defaults();
	} else {
		const raw = spec.prepare ? spec.prepare(frame.values, ctx) : frame.values;
		next = spec.sectionDef.parse(raw);
		// hasSecret sees the key as it is before this save deletes it (removing the key while Brave or external HA stays
		// selected is accepted and turns the feature off at once, as the screens have always done).
		await spec.validate?.(next, (key) => pending[key]?.set !== undefined || store.secrets.has(secrets[key]!.name), ctx);
	}

	const before = store.value(spec.sectionDef);
	const extraSecretActions: string[] = [];
	const saved = store.transaction(() => {
		if (store.revision(spec.sectionDef) !== revision) throw new SettingsSectionError(`stale: the ${id} settings changed since you loaded them; reload and try again`);
		const result = store.save(spec.sectionDef, next, { expectRevision: revision });
		for (const [key, action] of Object.entries(pending)) {
			const name = secrets[key]!.name;
			if (action.set !== undefined) store.secrets.set(name, action.set);
			else if (action.delete === true) store.secrets.delete(name);
		}
		const extra = spec.onCommit?.(ctx, next, frame.values, pending);
		if (Array.isArray(extra)) extraSecretActions.push(...extra);
		return result;
	});

	const changed = changedKeys(before, saved.value);
	const secretActions = [...Object.entries(pending).map(([key, action]) => (action.set !== undefined ? `${key} replaced` : `${key} removed`)), ...extraSecretActions];
	ctx.runtime.guard.audit({ kind: "approval", at: Date.now(), callId: "", conversationId: "", decision: "allow_once", note: spec.auditNote?.(saved.value, before, secretActions) ?? `owner ${frame.reset ? "reset" : "saved"} ${spec.auditLabel} settings${frame.reset ? " to the defaults" : ""} (${[...changed, ...secretActions].join(", ") || "no change"})` });

	await spec.afterSave?.(ctx, broadcast);
	const view = await getSettingsView(ctx, id);
	broadcast({ type: "settings_view", view });
	return view;
}