/**
 * The addresses the owner opens Jeffi from (the browser's `Origin`). Jeffi always accepts its own origin as it sees it
 * (`http://<Host>`); behind a reverse proxy or tunnel that is `http://127.0.0.1:7420`, not the https address in the
 * browser, so the owner lists the real addresses here. Two sources, merged:
 *
 *   - Settings → Account → Addresses (settings section `access`, `origins`, max 10), editable live by the admin;
 *   - env `JEFFI_ORIGINS` (comma-separated), for the first login, which cannot happen through the proxy until the
 *     address is allowed. Read-only in the UI.
 *
 * An entry is an exact origin: `https://host[:port]`; plain `http://` only for loopback or private IPs, `.local` names
 * and single-label hosts. No path, query, fragment, userinfo or wildcard. Stored normalized (`new URL().origin`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkOrigin, MAX_ORIGINS } from "@jeffi/shared/protocol";
import { defineSection, SettingsError, type SettingsStore } from "../store/settings.ts";
import { reportProblem } from "../diagnostics/problem.ts";

export interface AccessSettings {
	origins: string[];
}

/** Validate a list; throws SettingsError naming the first bad entry. Duplicates collapse. */
export function parseOrigins(raw: unknown): string[] {
	if (!Array.isArray(raw)) throw new SettingsError("origins must be a list");
	if (raw.length > MAX_ORIGINS) throw new SettingsError(`at most ${MAX_ORIGINS} addresses`);
	const out: string[] = [];
	for (const item of raw) {
		const r = checkOrigin(item);
		if (!r.ok) throw new SettingsError(`${String(item).slice(0, 40)}: ${r.error}`);
		if (!out.includes(r.origin)) out.push(r.origin);
	}
	return out;
}

export const ACCESS_SECTION = defineSection<AccessSettings>({
	id: "access",
	defaults: () => ({ origins: [] }),
	parse(raw) {
		const value = (raw ?? {}) as { origins?: unknown };
		return { origins: parseOrigins(value.origins ?? []) };
	},
});

/** `JEFFI_ORIGINS`: valid entries and the problems of the others (never fatal). */
export function parseEnvOrigins(env: string | undefined): { origins: string[]; problems: string[] } {
	const origins: string[] = [];
	const problems: string[] = [];
	for (const part of (env ?? "").split(",")) {
		if (part.trim() === "") continue;
		const r = checkOrigin(part);
		if (!r.ok) problems.push(`${part.trim().slice(0, 40)}: ${r.error}`);
		else if (!origins.includes(r.origin)) origins.push(r.origin);
	}
	return { origins, problems };
}

/** Merge `$JEFFI_ORIGINS` with Home Assistant OS `/data/options.json` (`{ origins?: string[] }`) when present. */
export function readDeploymentOrigins(envValue: string | undefined, dataDir?: string): string | undefined {
	if (dataDir === undefined) return envValue;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(join(dataDir, "options.json"), "utf8"));
	} catch {
		return envValue;
	}
	const listed = (parsed as { origins?: unknown } | null)?.origins;
	if (!Array.isArray(listed)) return envValue;
	const entries = listed.filter((o): o is string => typeof o === "string" && o.trim() !== "").map((o) => o.trim());
	const merged = [...(envValue ?? "").split(",").filter((o) => o.trim() !== ""), ...entries];
	return merged.length === 0 ? envValue : merged.join(",");
}

/** The allow-list the Origin check consults; follows the settings section live. */
export class OriginPolicy {
	readonly env: string[];
	readonly #store: SettingsStore | undefined;
	#fromSettings: string[] = [];
	#off: (() => void) | undefined;
	readonly #logged = new Set<string>();

	constructor(store: SettingsStore | undefined, envValue: string | undefined, log: (line: string) => void = (l) => reportProblem("warn", "origins_env_ignored", {}, l)) {
		this.#store = store;
		const env = parseEnvOrigins(envValue);
		this.env = env.origins;
		for (const p of env.problems) log(`[auth] JEFFI_ORIGINS: ignored ${p}`);
		if (store !== undefined) {
			this.#fromSettings = store.value(ACCESS_SECTION).origins;
			this.#off = store.onChange(ACCESS_SECTION as never, ({ value }) => {
				this.#fromSettings = (value as AccessSettings).origins;
			});
		}
	}

	/** Origins saved in Settings. */
	get saved(): string[] {
		return this.#fromSettings;
	}

	allowed(origin: string): boolean {
		return this.env.includes(origin) || this.#fromSettings.includes(origin);
	}

	/** True the first time `origin` is reported (bounded memory). */
	firstRefusal(origin: string): boolean {
		if (this.#logged.has(origin)) return false;
		if (this.#logged.size >= 100) this.#logged.clear();
		this.#logged.add(origin);
		return true;
	}

	close(): void {
		this.#off?.();
	}

	get store(): SettingsStore | undefined {
		return this.#store;
	}
}
