/**
 * Settings → Export / Import, the generic part: which sections go into the file, what is taken out of them, and how an
 * imported document is checked and applied. (What belongs to the running agent, such as the live checks of the policy
 * floors, is in src/api/export-api.ts.)
 *
 * The export file is one JSON document (`format: "jeffi-settings"`, `version: 1`):
 *
 *   { format, version, exportedAt, agentVersion,
 *     sections: { general: {...}, policy: {...}, ... },     // each section's stored value, secrets taken out
 *     reenter:  [{ name, what }],                           // NAMES of the secrets this install holds: enter them again
 *     memory:   { entries: [...] },                         // the agent's memory: active and archived entries (src/api/export-api.ts)
 *     notIncluded: [...] }                                  // what the file never carries, and why
 *
 * Never in the file: any value of `secrets` (model keys, MCP headers and env values, the Brave key, the notification
 * token, push keys), the admin's password hash, sessions, the vault's login. Addresses that carry
 * credentials (userinfo, a query string) are cut down to the plain address; the section's `scrub` says so in `reenter`.
 *
 * Import applies every section of the file or none: each is run through its own `parse` (the validator a normal save
 * uses) plus the extra checks of that screen, then all are saved in ONE transaction. Secrets are never touched: the ones
 * already stored stay, and the import reports which named secrets are still missing.
 */
import { changedKeys, SettingsError, type SettingsSection, type SettingsStore } from "./settings.ts";

export const EXPORT_FORMAT = "jeffi-settings";
export const EXPORT_VERSION = 1;
/** The import refuses bigger files (runbooks are the largest part, capped at 4 MiB in all). */
export const IMPORT_MAX_BYTES = 8 * 1024 * 1024;

export interface ExportableSection {
	/** Any section (a section only produces its value type, so every `SettingsSection<T>` fits). */
	section: SettingsSection<unknown>;
	/** What the screen is called, for messages. */
	label: string;
	/** Take values out of a stored value for the file; `notes` are shown to the owner as things to enter again. */
	scrub?(value: unknown): { value: unknown; notes: string[] };
	/** Combine what this install has with what the file says, before validation (keeps what the file cannot carry). */
	merge?(current: unknown, imported: unknown): unknown;
}

export interface SecretNote {
	name: string;
	what: string;
}

export interface SettingsExport {
	format: typeof EXPORT_FORMAT;
	version: typeof EXPORT_VERSION;
	exportedAt: string;
	agentVersion: string;
	sections: Record<string, unknown>;
	reenter: SecretNote[];
	notIncluded: string[];
	/** The agent's memory (active and archived entries; never unverified ones). Holds no secrets: every write refuses them. */
	memory?: { entries: unknown[] };
}

export class ImportError extends SettingsError {
	override name = "ImportError";
}

/** Describe a secret by its name (a name never holds a value); undefined for a name this version does not know. */
export function describeSecret(name: string): string | undefined {
	const part = (prefix: string): string => name.slice(prefix.length);
	if (name.startsWith("models/provider/")) return `API key of the model provider ${part("models/provider/")} (Settings → Models)`;
	if (name.startsWith("models/endpoint/")) return `API key of the model endpoint ${part("models/endpoint/")} (Settings → Models)`;
	if (name.startsWith("mcp/")) {
		const rest = part("mcp/");
		if (rest.endsWith("/oauth/client_secret")) {
			const server = rest.slice(0, -"/oauth/client_secret".length);
			return `OAuth client secret of the MCP server ${server} (Settings → MCP servers)`;
		}
		const [server, kind, field] = rest.split("/");
		return `${kind === "env" ? "environment value" : "header"} ${field ?? ""} of the MCP server ${server ?? ""} (Settings → MCP servers)`;
	}
	if (name.startsWith("search/")) {
		const provider = part("search/");
		const label = { brave: "Brave Search", exa: "Exa", tavily: "Tavily", perplexity: "Perplexity", gemini: "Gemini", kagi: "Kagi", jina: "Jina" }[provider];
		return label !== undefined ? `${label} API key (Settings → Web search)` : `search API key ${provider} (Settings → Web search)`;
	}
	if (name.startsWith("observability/")) {
		const [source, field] = part("observability/").split("/");
		const what = { vm: "VictoriaMetrics", vl: "VictoriaLogs", beszel: "Beszel" }[source ?? ""] ?? "an observability source";
		return `${field === "password" ? "password" : "token"} of ${what} (Settings → Observability)`;
	}
	if (name === "diagnostics/token") return "token of the log server (Settings → Observability)";
	if (name === "diagnostics/password") return "password of the log server (Settings → Observability)";
	if (name.startsWith("applets/")) return `applet secret ${part("applets/")} (Settings → Applet secrets)`;
	if (name === "notify/token") return "bearer token for outbound notifications (Settings → Notifications)";
	if (name === "ha/token") return "Home Assistant long-lived access token (Settings → Home Assistant)";
	return undefined;
}

/** Names of the secrets this install holds that a restore must have entered again (push keys are generated per install). */
export function secretNotes(store: SettingsStore, skip: readonly string[] = []): SecretNote[] {
	return store.secrets
		.names()
		.filter((name) => !skip.includes(name))
		.map((name) => ({ name, what: describeSecret(name) ?? "secret" }));
}

export function exportSettings(store: SettingsStore, sections: readonly ExportableSection[], meta: { agentVersion: string; skipSecrets?: readonly string[]; notIncluded?: readonly string[]; now?: number }): SettingsExport {
	const out: Record<string, unknown> = {};
	const reenter = secretNotes(store, meta.skipSecrets);
	for (const entry of sections) {
		const saved = store.get(entry.section);
		// What is in force then is not the owner's, so it must not travel as theirs.
		if (saved.unreadable !== undefined) {
			reenter.push({ name: `${entry.section.id} settings`, what: `the ${entry.label} settings could not be read, so they are not in this file` });
			continue;
		}
		const value = structuredClone(saved.value);
		const scrubbed = entry.scrub === undefined ? { value, notes: [] } : entry.scrub(value);
		out[entry.section.id] = scrubbed.value;
		for (const note of scrubbed.notes) reenter.push({ name: `${entry.section.id} settings`, what: note });
	}
	return {
		format: EXPORT_FORMAT,
		version: EXPORT_VERSION,
		exportedAt: new Date(meta.now ?? Date.now()).toISOString(),
		agentVersion: meta.agentVersion,
		sections: out,
		reenter,
		notIncluded: [...(meta.notIncluded ?? [])],
	};
}

export interface PlannedSection {
	entry: ExportableSection;
	/** The validated value that would be saved. */
	value: unknown;
	/** Top-level keys that differ from what is saved now. */
	changed: string[];
}

/** Run the file's structure and every section's validator; nothing is written. Throws ImportError naming the problem. */
export async function planImport(
	store: SettingsStore,
	sections: readonly ExportableSection[],
	doc: unknown,
	extraChecks: (id: string, value: unknown) => void | Promise<void> = () => undefined,
): Promise<PlannedSection[]> {
	if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new ImportError("This is not a Jeffi settings file (a JSON object is expected).");
	const d = doc as Record<string, unknown>;
	if (d.format !== EXPORT_FORMAT) throw new ImportError(`This is not a Jeffi settings file (format "${EXPORT_FORMAT}" expected).`);
	if (d.version !== EXPORT_VERSION) throw new ImportError(`This file has version ${JSON.stringify(d.version)}; this Jeffi reads version ${EXPORT_VERSION}.`);
	const given = d.sections;
	if (given === null || typeof given !== "object" || Array.isArray(given)) throw new ImportError("The file has no sections.");
	const byId = new Map(sections.map((s) => [s.section.id, s]));
	const ids = Object.keys(given as object);
	for (const id of ids) if (!byId.has(id)) throw new ImportError(`The file has a section this Jeffi does not know: ${JSON.stringify(id.slice(0, 60))}.`);
	if (ids.length === 0) throw new ImportError("The file has no sections.");
	const planned: PlannedSection[] = [];
	// Fixed order (the order of `sections`), so messages and audit rows do not depend on the file.
	for (const entry of sections) {
		const id = entry.section.id;
		if (!ids.includes(id)) continue;
		const current = store.value(entry.section);
		const imported = (given as Record<string, unknown>)[id];
		try {
			const merged = entry.merge === undefined ? imported : entry.merge(structuredClone(current), structuredClone(imported));
			const value = entry.section.parse(structuredClone(merged));
			await extraChecks(id, value);
			planned.push({ entry, value, changed: changedKeys(current, value) });
		} catch (error) {
			throw new ImportError(`${entry.label}: ${(error as Error).message}`);
		}
	}
	return planned;
}

/** Save every planned section in one transaction (all or none). Returns the section ids saved. */
export function applyImport(store: SettingsStore, planned: readonly PlannedSection[]): string[] {
	return store.transaction(() => {
		for (const p of planned) store.save(p.entry.section, p.value);
		return planned.map((p) => p.entry.section.id);
	});
}

/** A URL without credentials: userinfo, query and fragment removed. `stripped` says whether anything was. */
export function plainUrl(raw: string): { url: string; stripped: boolean } {
	try {
		const u = new URL(raw);
		if (u.username === "" && u.password === "" && u.search === "" && u.hash === "") return { url: raw, stripped: false };
		return { url: `${u.origin}${u.pathname}`, stripped: true };
	} catch {
		return { url: raw, stripped: false };
	}
}
