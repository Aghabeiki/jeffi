/**
 * Settings → Export / Import over HTTP (the admin's session cookie guards it, src/api/server.ts):
 *
 *   GET  /api/settings/export                 the settings file (download), no secrets (src/store/export.ts)
 *   POST /api/settings/import  {document, dryRun?}   check (dryRun) or apply a file: every section or none
 *
 * An import goes through each section's own `parse` plus the checks the screen makes on a normal save (the policy's
 * floors, MCP server rules, the model endpoints' shape), so a
 * file cannot do what the UI would refuse. Secrets are never read from or written by it.
 */
import type { AgentRuntime } from "../harness/runtime.ts";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { MCP_SECTION, type StoredMcpServer, validateStoredServer } from "../mcp/ui-store.ts";
import { checkEfforts, checkPins, ModelError } from "../models/providers.ts";
import { MODELS_SECTION, type StoredEndpoint } from "../models/store.ts";
import { ITEM_KEY_SECRET } from "../ha/config-tool.ts";
import { VAPID_SECRET } from "../notify/webpush.ts";
import { applyImport, type ExportableSection, exportSettings, ImportError, planImport, plainUrl, type SecretNote, describeSecret, type SettingsExport } from "../store/export.ts";
import { SETTINGS_SPECS } from "./settings-sections.ts";
import { isSettingsSectionId, type SettingsSectionId } from "@jeffi/shared/protocol";
import { MEMORY_KINDS, type MemoryEntryView, type MemoryFields, type MemoryKind } from "@jeffi/shared/protocol";
import { type MemoryStore, MemoryError } from "../memory/memory-store.ts";

export class ExportApiError extends Error {
	override name = "ExportApiError";
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** What the file never carries, in words (listed inside the file and on the screen). */
export const NOT_INCLUDED: readonly string[] = [
	"Secret values: model API keys, MCP headers, environment values and OAuth client secrets, web search API keys, the notification token, the VictoriaMetrics/VictoriaLogs/Beszel credentials, applet secrets",
	"Applets with their code, stored data and runs (they are in the data volume)",
	"The admin account (name, password hash) and sessions: the new install creates its own admin on the first visit",
	"Push devices and push keys, the vault's login, saved conversations and the audit log (they are in the data volume)",
	"Unverified memory entries (written by unattended runs, not yet reviewed); the reviewed memory is in the file",
	"Hosts and their SSH host keys: add them in Settings → Hosts (they are in the data volume)",
	"This install's own web addresses (Settings → Account → Addresses): the new install is reached at its own address, so you add it there",
	"People's sign-ins to OAuth MCP servers (tokens and registered clients): everyone signs in again in Settings → Account → Connected services",
	"Voice and applets in Home Assistant (MQTT): turn them on again",
];

export const SECRET_ARG_PLACEHOLDER = "<left out: secret>";
const SECRET_WORD = /(token|secret|password|passwd|api[-_]?key|apikey|auth|credential|bearer|private[-_]?key)/i;

/**
 * Command-line values of a stdio MCP server that look like secrets: `--token=X`, `--api-key X`, `KEY=X` where the name
 * says secret, and long opaque strings (40+ characters, no slash). They become a placeholder in the file.
 */
export function maskSecretArgs(args: readonly string[]): { args: string[]; count: number } {
	let count = 0;
	const out = args.map((arg, i) => {
		const prev = i > 0 ? args[i - 1]! : "";
		const eq = /^(-{0,2}[A-Za-z0-9_.-]+)=(.+)$/.exec(arg);
		if (eq && SECRET_WORD.test(eq[1]!)) {
			count++;
			return `${eq[1]}=${SECRET_ARG_PLACEHOLDER}`;
		}
		if (/^-{1,2}[A-Za-z0-9_.-]+$/.test(prev) && SECRET_WORD.test(prev) && !arg.startsWith("-")) {
			count++;
			return SECRET_ARG_PLACEHOLDER;
		}
		if (/^[A-Za-z0-9+_=.-]{40,}$/.test(arg)) {
			count++;
			return SECRET_ARG_PLACEHOLDER;
		}
		return arg;
	});
	return { args: out, count };
}

/** On import, a placeholder takes the value this install already has at the same place (same server, same length). */
export function restoreSecretArgs(imported: readonly string[], current: readonly string[]): string[] {
	if (imported.length !== current.length) return [...imported];
	return imported.map((arg, i) => (arg.includes(SECRET_ARG_PLACEHOLDER) ? current[i]! : arg));
}

function serverNames(servers: readonly StoredMcpServer[]): Map<string, StoredMcpServer> {
	return new Map(servers.map((s) => [s.name, s]));
}

/** The sections of the file, in the order they are checked and saved. */
/** A section the generic settings RPC owns: its section and label come from SETTINGS_SPECS, so the two lists cannot drift. */
function exportable(id: SettingsSectionId, extra: Pick<ExportableSection, "scrub" | "merge"> = {}): ExportableSection {
	return { section: SETTINGS_SPECS[id].sectionDef, label: SETTINGS_SPECS[id].auditLabel, ...extra };
}

export const EXPORT_SECTIONS: readonly ExportableSection[] = [
	exportable("general"),
	exportable("ha"),
	exportable("household"),
	exportable("search", {
		scrub(value: { provider: string; url?: string }) {
			if (value.url === undefined) return { value, notes: [] };
			const plain = plainUrl(value.url);
			if (!plain.stripped) return { value, notes: [] };
			return { value: { ...value, url: plain.url }, notes: ["the SearXNG address (Settings → Web search) carried credentials; they were left out"] };
		},
		merge(current: { url?: string }, imported: Record<string, unknown>) {
			return current.url !== undefined && imported.url === plainUrl(current.url).url ? { ...imported, url: current.url } : imported;
		},
	}),
	exportable("browser"),
	// Addresses only (userinfo is cut by the section's own parse); the credentials are secrets, listed in `reenter`.
	exportable("observability"),
	exportable("diagnostics"),
	exportable("notify", {
		// The addresses may carry a token (a push topic, a monitor's slug): they stay on this install and are entered again.
		scrub(value: { outboundUrl?: string; heartbeatUrl?: string }) {
			const { outboundUrl, heartbeatUrl, ...rest } = value;
			const notes: string[] = [];
			if (outboundUrl !== undefined) notes.push("the outbound notification URL (Settings → Notifications): addresses may hold a token, so they are not exported");
			if (heartbeatUrl !== undefined) notes.push("the heartbeat URL (Settings → Notifications): addresses may hold a token, so they are not exported");
			return { value: rest, notes };
		},
		merge(current: { outboundUrl?: string; heartbeatUrl?: string }, imported: Record<string, unknown>) {
			const { outboundUrl: _o, heartbeatUrl: _h, ...rest } = imported;
			return { ...rest, ...(current.outboundUrl === undefined ? {} : { outboundUrl: current.outboundUrl }), ...(current.heartbeatUrl === undefined ? {} : { heartbeatUrl: current.heartbeatUrl }) };
		},
	}),
	exportable("instructions"),
	exportable("vault"),
	{
		section: MODELS_SECTION,
		label: "Models",
		scrub(value: { endpoints: StoredEndpoint[] }) {
			const notes: string[] = [];
			for (const ep of value.endpoints ?? []) {
				const plain = plainUrl(String(ep.baseUrl));
				if (plain.stripped) {
					ep.baseUrl = plain.url;
					notes.push(`the address of the model endpoint ${ep.name} (Settings → Models) carried credentials; they were left out`);
				}
			}
			return { value, notes };
		},
		merge(current: { endpoints: StoredEndpoint[] }, imported: { endpoints?: StoredEndpoint[] } & Record<string, unknown>) {
			const have = new Map((current.endpoints ?? []).map((e) => [e.id, e]));
			const endpoints = (Array.isArray(imported.endpoints) ? imported.endpoints : []).map((ep) => {
				const old = isRecord(ep) ? have.get(String((ep as { id?: unknown }).id)) : undefined;
				return old !== undefined && plainUrl(old.baseUrl).url === (ep as StoredEndpoint).baseUrl ? { ...ep, baseUrl: old.baseUrl } : ep;
			});
			return { ...imported, endpoints };
		},
	},
	exportable("roles"),
	exportable("runbooks"),
	// The package declarations (sources, on/off); the code is fetched again with Update on the new install.
	exportable("packages"),
	{
		section: MCP_SECTION,
		label: "MCP servers",
		scrub(value: { servers: StoredMcpServer[] }) {
			const notes: string[] = [];
			for (const s of value.servers ?? []) {
				if (s.args !== undefined) {
					const masked = maskSecretArgs(s.args);
					if (masked.count > 0) {
						s.args = masked.args;
						notes.push(`${masked.count} command-line value(s) of the MCP server ${s.name} (Settings → MCP servers) looked like secrets and were left out (${SECRET_ARG_PLACEHOLDER}); move them to its environment values`);
					}
				}
				if (s.url === undefined) continue;
				const plain = plainUrl(s.url);
				if (plain.stripped) {
					s.url = plain.url;
					notes.push(`the address of the MCP server ${s.name} (Settings → MCP servers) carried credentials; they were left out`);
				}
			}
			return { value, notes };
		},
		merge(current: { servers: StoredMcpServer[] }, imported: { servers?: unknown } & Record<string, unknown>) {
			const have = serverNames(current.servers ?? []);
			const servers = (Array.isArray(imported.servers) ? imported.servers : []).map((s) => {
				const old = isRecord(s) ? have.get(String(s.name)) : undefined;
				if (old === undefined || !isRecord(s)) return s;
				let out: Record<string, unknown> = s;
				if (old.url !== undefined && plainUrl(old.url).url === s.url) out = { ...out, url: old.url };
				if (Array.isArray(s.args) && old.args !== undefined) out = { ...out, args: restoreSecretArgs(s.args.map(String), old.args) };
				return out;
			});
			return { ...imported, servers };
		},
	},
	exportable("policy"),
];

export function buildExport(runtime: AgentRuntime, agentVersion: string): SettingsExport {
	const hosts = runtime.hosts.list().map((h) => h.name);
	const file = exportSettings(runtime.settings, EXPORT_SECTIONS, {
		agentVersion,
		skipSecrets: [VAPID_SECRET, ITEM_KEY_SECRET],
		notIncluded: [...NOT_INCLUDED, ...(hosts.length > 0 ? [`Hosts in use here (add them first if the file refers to them): ${hosts.join(", ")}`] : [])],
	});
	return { ...file, memory: { entries: exportMemory(runtime.brain.memory) } };
}

/** Memory for the file: reviewed entries only, without this install's conversation ids. */
export function exportMemory(memory: MemoryStore): ExportedMemoryEntry[] {
	return memory.all(["active", "archived"]).map((e) => ({ id: e.id, kind: e.kind, title: e.title, body: e.body, subjects: e.subjects, status: e.status as "active" | "archived", ...(e.reason === undefined ? {} : { reason: e.reason }), ...(e.meta === undefined ? {} : { meta: e.meta }), createdAt: e.createdAt, updatedAt: e.updatedAt }));
}

export type ExportedMemoryEntry = Pick<MemoryEntryView, "id" | "kind" | "title" | "body" | "subjects" | "createdAt" | "updatedAt" | "reason" | "meta"> & { status: "active" | "archived" };

/** The file's memory, checked like a save (caps, no secrets); throws ExportApiError naming the entry. Undefined: none in the file. */
export function parseMemoryImport(memory: MemoryStore, document: unknown): ExportedMemoryEntry[] | undefined {
	if (!isRecord(document) || document.memory === undefined) return undefined;
	const m = document.memory;
	if (!isRecord(m) || !Array.isArray(m.entries)) throw new ExportApiError("Memory: expected { entries: [...] }. Nothing was imported.");
	if (m.entries.length > 5000) throw new ExportApiError("Memory: too many entries. Nothing was imported.");
	const seen = new Set<string>();
	return m.entries.map((raw, i) => {
		const where = `Memory: entry ${i + 1}`;
		if (!isRecord(raw)) throw new ExportApiError(`${where} is not an object. Nothing was imported.`);
		const id = typeof raw.id === "string" && /^(?:m|inc)-[a-z0-9-]{1,40}$/.test(raw.id) ? raw.id : undefined;
		if (id === undefined) throw new ExportApiError(`${where} has no valid id. Nothing was imported.`);
		if (seen.has(id)) throw new ExportApiError(`${where}: the id ${id} appears twice. Nothing was imported.`);
		seen.add(id);
		if (!MEMORY_KINDS.includes(raw.kind as MemoryKind)) throw new ExportApiError(`${where}: unknown kind. Nothing was imported.`);
		const status = raw.status === "archived" ? "archived" : raw.status === "active" || raw.status === undefined ? "active" : undefined;
		if (status === undefined) throw new ExportApiError(`${where}: status must be active or archived. Nothing was imported.`);
		let clean;
		try {
			clean = memory.check({ kind: raw.kind as MemoryKind, title: String(raw.title ?? ""), body: String(raw.body ?? ""), subjects: Array.isArray(raw.subjects) ? raw.subjects.map(String) : [], ...(raw.meta === undefined ? {} : { meta: raw.meta as MemoryFields["meta"] }) });
		} catch (error) {
			if (error instanceof MemoryError) throw new ExportApiError(`${where} (${id}): ${error.message}. Nothing was imported.`);
			throw error;
		}
		const time = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : Date.now());
		const reason = typeof raw.reason === "string" && raw.reason.trim() !== "" ? raw.reason.slice(0, 300) : undefined;
		return { id, ...clean, status, ...(reason === undefined ? {} : { reason }), createdAt: time(raw.createdAt), updatedAt: time(raw.updatedAt) };
	});
}

/** What importing these entries changes: new ids, and existing ids whose fields or status differ. */
function memoryChanges(memory: MemoryStore, entries: readonly ExportedMemoryEntry[]): { added: number; updated: number } {
	let added = 0;
	let updated = 0;
	for (const e of entries) {
		const have = memory.get(e.id);
		if (have === undefined) added++;
		else if (have.kind !== e.kind || have.title !== e.title || have.body !== e.body || have.status !== e.status || JSON.stringify(have.subjects) !== JSON.stringify(e.subjects) || JSON.stringify(have.meta ?? null) !== JSON.stringify(e.meta ?? null)) updated++;
	}
	return { added, updated };
}

/** Upsert by id (entries this install has that the file lacks stay). Runs inside the caller's transaction. */
function applyMemory(memory: MemoryStore, entries: readonly ExportedMemoryEntry[]): void {
	for (const e of entries) {
		const fields = { kind: e.kind, title: e.title, body: e.body, subjects: e.subjects, ...(e.meta === undefined ? {} : { meta: e.meta }) };
		const have = memory.get(e.id);
		if (have === undefined) memory.create(fields, { source: "import", status: e.status, id: e.id, now: e.updatedAt, createdAt: e.createdAt, ...(e.reason === undefined ? {} : { reason: e.reason }) });
		else {
			memory.update(e.id, fields, { status: e.status });
			if (e.status === "archived" && e.reason !== undefined) memory.archive(e.id, e.reason);
		}
	}
}

const KNOWN_ENDPOINT_APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);

const KNOWN_FORMATS = new Set<unknown>([undefined, "chat-template", "qwen-chat-template"]);

/** One model of an imported endpoint: its pins by the rules of a save, its reported levels by the same list rules. */
function checkEndpointModel(endpoint: string, m: StoredEndpoint["models"][number]): void {
	if (!isRecord(m) || typeof m.id !== "string" || !isRecord(m.reported) || !isRecord(m.pins)) throw new ImportError(`endpoint ${endpoint}: a model entry is malformed`);
	try {
		m.pins = checkPins(m.pins);
		const { thinking } = m.reported;
		if (thinking !== undefined && (!isRecord(thinking) || !checkEfforts(thinking.efforts) || !KNOWN_FORMATS.has(thinking.format))) throw new ModelError("the reported thinking levels are malformed");
	} catch (error) {
		if (error instanceof ModelError) throw new ImportError(`endpoint ${endpoint}, model ${m.id}: ${error.message}.`);
		throw error;
	}
}

function checkModels(value: { endpoints: StoredEndpoint[]; choice?: unknown }): void {
	const ids = new Set<string>();
	for (const ep of value.endpoints) {
		if (!isRecord(ep)) throw new ImportError("an endpoint is not an object");
		const e = ep as unknown as StoredEndpoint;
		if (typeof e.id !== "string" || !/^[A-Za-z0-9_-]{1,60}$/.test(e.id)) throw new ImportError("an endpoint has no valid id");
		if (ids.has(e.id)) throw new ImportError(`two endpoints have the id ${e.id}`);
		ids.add(e.id);
		if (typeof e.name !== "string" || e.name.trim() === "" || e.name.length > 60) throw new ImportError(`endpoint ${e.id}: a name of up to 60 characters is needed`);
		if (typeof e.baseUrl !== "string" || !/^https?:\/\/[^\s]+$/.test(e.baseUrl)) throw new ImportError(`endpoint ${e.name}: the address must start with http:// or https://`);
		if (!KNOWN_ENDPOINT_APIS.has(String(e.api))) throw new ImportError(`endpoint ${e.name}: unknown API flavour`);
		if (e.auth !== "keyless" && e.auth !== "apiKey") throw new ImportError(`endpoint ${e.name}: auth must be keyless or apiKey`);
		if (typeof e.insecure !== "boolean") throw new ImportError(`endpoint ${e.name}: insecure must be true or false`);
		if (!Array.isArray(e.models) || !Array.isArray(e.manualModels)) throw new ImportError(`endpoint ${e.name}: the model lists are missing`);
		for (const m of e.models) checkEndpointModel(e.name, m);
	}
	const { choice } = value;
	if (choice !== undefined && (!isRecord(choice) || typeof choice.provider !== "string" || typeof choice.modelId !== "string")) throw new ImportError("the default model is malformed");
}

export interface ImportedSection {
	id: string;
	label: string;
	/** Top-level keys that differ from what is saved now (empty: no change). */
	changed: string[];
}

export interface ImportResult {
	dryRun: boolean;
	sections: ImportedSection[];
	/** Secrets the file names (or the imported settings need) that this install does not hold yet: names and what they are. */
	missingSecrets: SecretNote[];
}

type Planned = Awaited<ReturnType<typeof planImport>>;

/** The checks of one imported section that its own save would also make. */
async function checkSection(runtime: AgentRuntime, fixed: ReturnType<AgentRuntime["brain"]["mcp"]["fixedNames"]>, id: string, value: unknown): Promise<void> {
	if (isSettingsSectionId(id)) {
		// The checks a normal save makes on the settings sections run through SETTINGS_SPECS (hasSecret is always
		// true: the file carries no secrets, so e.g. `search: { provider: "brave" }` imports onto a fresh install
		// and reports SEARCH_BRAVE_SECRET in `missingSecrets`).
		await SETTINGS_SPECS[id].validate?.(value, () => true, { runtime });
		return;
	}
	if (id === MCP_SECTION.id) checkMcpServers(value as { servers: unknown[] }, fixed);
	else if (id === MODELS_SECTION.id) checkModels(value as Parameters<typeof checkModels>[0]);
}

/** The MCP servers of a file, cleaned; two that share tool names are refused. */
function checkMcpServers(value: { servers: unknown[] }, fixed: ReturnType<AgentRuntime["brain"]["mcp"]["fixedNames"]>): void {
	const seen = new Map<string, string>();
	const cleaned: StoredMcpServer[] = [];
	for (const s of value.servers) {
		const server = validateStoredServer(s, fixed);
		const ns = mcpNamespace(server.name);
		const prev = seen.get(ns);
		if (prev !== undefined) {
			throw new ImportError(prev === server.name ? `two servers are named ${server.name}` : `"${server.name}" shares its tool names with "${prev}"`);
		}
		seen.set(ns, server.name);
		cleaned.push(server);
	}
	(value as { servers: StoredMcpServer[] }).servers = cleaned;
}

/** Plan the import of every section, or refuse the whole file ("Nothing was imported"). */
async function planOrRefuse(runtime: AgentRuntime, document: unknown): Promise<Planned> {
	const fixed = runtime.brain.mcp.fixedNames();
	try {
		return await planImport(runtime.settings, EXPORT_SECTIONS, document, (id, value) => checkSection(runtime, fixed, id, value));
	} catch (error) {
		if (error instanceof Error && (error.name === "ImportError" || error.name === "SettingsError" || error.name === "SettingsSectionError" || error.name === "McpUiError")) {
			throw new ExportApiError(`${error.message} Nothing was imported.`);
		}
		throw error;
	}
}

/** Secrets the imported settings point at, and the ones the file lists, that this install does not have. */
function missingSecretsOf(store: AgentRuntime["settings"], document: unknown, planned: Planned): SecretNote[] {
	const wanted = new Map<string, string>();
	const want = (name: string) => {
		const what = describeSecret(name);
		// A file from another version may name a secret this one has no use for.
		if (what !== undefined && name.length <= 300 && !store.secrets.has(name)) wanted.set(name, what);
	};
	if (isRecord(document) && Array.isArray(document.reenter)) {
		for (const n of document.reenter.slice(0, 500)) if (isRecord(n) && typeof n.name === "string" && !n.name.includes(": ") && /^[\w./-]+$/.test(n.name)) want(n.name);
	}
	for (const p of planned) {
		const id = p.entry.section.id;
		if (isSettingsSectionId(id)) for (const name of SETTINGS_SPECS[id].requiredSecrets?.(p.value) ?? []) want(name);
		else if (id === MCP_SECTION.id) {
			for (const s of (p.value as { servers: StoredMcpServer[] }).servers) {
				for (const h of s.headerNames) want(`mcp/${s.name}/header/${h}`);
				for (const e of s.envNames) want(`mcp/${s.name}/env/${e}`);
				if (s.auth === "oauth" && s.oauth?.clientId !== undefined) want(`mcp/${s.name}/oauth/client_secret`);
			}
		} else if (id === MODELS_SECTION.id) for (const ep of (p.value as { endpoints: StoredEndpoint[] }).endpoints) if (ep.auth === "apiKey") want(`models/endpoint/${ep.id}`);
	}
	return [...wanted].map(([name, what]) => ({ name, what })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Write every planned section (and the memory) in one transaction, and audit the import. */
function applyPlanned(runtime: AgentRuntime, planned: Planned, memoryEntries: ReturnType<typeof parseMemoryImport>, sections: ImportedSection[]): void {
	const store = runtime.settings;
	store.transaction(() => {
		applyImport(store, planned);
		// The same database connection: the memory joins the settings' transaction (all or none).
		if (memoryEntries !== undefined) applyMemory(runtime.brain.memory, memoryEntries);
	});
	runtime.guard.audit({ kind: "approval", at: Date.now(), callId: "", conversationId: "", decision: "allow_once", note: `owner imported settings (${sections.map((s) => `${s.id}: ${s.changed.join(", ") || "no change"}`).join("; ")})` });
}

/** Live apply for the parts that hold state of their own (everything else follows the settings change events). */
async function applyLive(runtime: AgentRuntime, planned: Planned, before: string[], beforeNames: string[]): Promise<void> {
	if (planned.some((p) => p.entry.section.id === MCP_SECTION.id)) {
		const mcp = runtime.brain.mcp;
		const ui = runtime.brain.mcpUi;
		const now = new Map(ui.servers().map((s) => [s.name, s]));
		for (const name of beforeNames) if (!now.has(name)) await mcp.remove(name);
		for (const server of now.values()) if (!before.includes(JSON.stringify(server))) await mcp.upsert(ui.spec(server));
	}
	if (planned.some((p) => p.entry.section.id === MODELS_SECTION.id)) {
		await runtime.modelSetup.reload();
		await runtime.followDefaultModel();
	}
	// The settings sections go live as after a save: their own `afterSave` (the vault keeps no change listener of its own,
	// its server choice and policy go live here too). The pages are refreshed once by the caller, so nothing is broadcast here.
	for (const p of planned) {
		const id = p.entry.section.id;
		if (isSettingsSectionId(id)) await SETTINGS_SPECS[id].afterSave?.({ runtime }, () => undefined);
	}
}

/** Check a file; with `dryRun` false also apply it (all sections in one transaction), live, and audit it. */
export async function importSettings(runtime: AgentRuntime, document: unknown, options: { dryRun: boolean; refreshViews?: () => Promise<void> }): Promise<ImportResult> {
	const planned = await planOrRefuse(runtime, document);
	const memoryEntries = parseMemoryImport(runtime.brain.memory, document);
	const sections = planned.map((p) => ({ id: p.entry.section.id, label: p.entry.label, changed: p.changed }));
	if (memoryEntries !== undefined) {
		const { added, updated } = memoryChanges(runtime.brain.memory, memoryEntries);
		sections.push({ id: "memory", label: "Memory", changed: [...(added > 0 ? [`${added} new`] : []), ...(updated > 0 ? [`${updated} updated`] : [])] });
	}
	const result: ImportResult = { dryRun: options.dryRun, sections, missingSecrets: missingSecretsOf(runtime.settings, document, planned) };
	if (options.dryRun) return result;

	const before = runtime.brain.mcpUi.servers().map((s) => JSON.stringify(s));
	const beforeNames = runtime.brain.mcpUi.servers().map((s) => s.name);
	applyPlanned(runtime, planned, memoryEntries, sections);
	await applyLive(runtime, planned, before, beforeNames);
	// Pages that are open show the new settings and send their next save against the new revision.
	await options.refreshViews?.();
	return result;
}
