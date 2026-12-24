/**
 * Settings → Vault: the `vault` section of the settings database (src/store/settings.ts; the database is read- and
 * write-forbidden to the agent's tools, see config/guard.ts). It holds no secret: on/off, the folders the agent may
 * see, idle auto-lock, SSH key lifetime and the Bitwarden server choice.
 *
 * Folders: an empty list means the agent sees nothing in the vault (never "everything"); the UI warns about it and the
 * vault tools say so. A new vault starts with no folders.
 */
import { join } from "node:path";
import type { VaultServerChoice, VaultSettingsValues } from "@jeffi/shared/protocol";
import { defineSection, SettingsError } from "../store/settings.ts";
import { VAULT_DEFAULTS } from "./config.ts";

const MAX_IDLE_MIN = 7 * 24 * 60;
const MAX_TTL_MIN = 24 * 60;
const FOLDER = /^[^\u0000-\u001f\u007f]{1,200}$/;

/** Where a vault set up in Settings → Vault keeps bw's data (protected by config/guard.ts): always `<data>/bw` (tests may override). */
export function uiAppDataDir(dataDir: string, override?: string): string {
	return override ?? join(dataDir, "bw");
}

export const DEFAULT_VAULT_SETTINGS: VaultSettingsValues = {
	enabled: false,
	folders: [...VAULT_DEFAULTS.folders],
	idleMinutes: VAULT_DEFAULTS.idleMinutes,
	sshTtlMinutes: VAULT_DEFAULTS.sshTtlMinutes,
};

/** A self-hosted server URL: https (http only for loopback), no credentials, no query or fragment. */
export function checkServerUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new SettingsError("the server URL is not a valid URL");
	}
	const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new SettingsError("the server URL must start with https://");
	if (url.username !== "" || url.password !== "") throw new SettingsError("the server URL must not contain credentials");
	if (url.search !== "" || url.hash !== "") throw new SettingsError("the server URL must not have a query or fragment");
	return url.toString().replace(/\/$/, "");
}

function checkServer(server: unknown): VaultServerChoice {
	const s = server as { kind?: unknown; url?: unknown } | null;
	if (s?.kind === "us" || s?.kind === "eu") return { kind: s.kind };
	if (s?.kind === "custom") {
		if (typeof s.url !== "string" || s.url.trim() === "") throw new SettingsError("a self-hosted server needs its URL");
		return { kind: "custom", url: checkServerUrl(s.url) };
	}
	throw new SettingsError("server must be us, eu or custom");
}

function checkMinutes(value: unknown, what: string, max: number): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw new SettingsError(`${what} must be a whole number of minutes from 1 to ${max}`);
	return value;
}

function checkFolders(value: unknown): string[] {
	if (!Array.isArray(value) || value.length > 50) throw new SettingsError("folders must be a list of at most 50 folder names");
	const out: string[] = [];
	for (const f of value) {
		if (typeof f !== "string") throw new SettingsError("folders must be names");
		const name = f.trim();
		if (name === "") continue;
		if (!FOLDER.test(name)) throw new SettingsError(`folder name ${JSON.stringify(name.slice(0, 40))} is not allowed`);
		if (!out.includes(name)) out.push(name);
	}
	return out;
}

/** Parse a stored (or imported) value: unknown keys dropped, each field checked, missing ones at their defaults. */
export function parseVaultSettings(raw: unknown): VaultSettingsValues {
	const r = (raw ?? {}) as Partial<VaultSettingsValues>;
	const base = structuredClone(DEFAULT_VAULT_SETTINGS);
	return {
		enabled: r.enabled === true,
		folders: r.folders === undefined ? base.folders : checkFolders(r.folders),
		idleMinutes: r.idleMinutes === undefined ? base.idleMinutes : checkMinutes(r.idleMinutes, "idleMinutes", MAX_IDLE_MIN),
		sshTtlMinutes: r.sshTtlMinutes === undefined ? base.sshTtlMinutes : checkMinutes(r.sshTtlMinutes, "sshTtlMinutes", MAX_TTL_MIN),
		...(r.server === undefined ? {} : { server: checkServer(r.server) }),
	};
}

export const VAULT_SECTION = defineSection<VaultSettingsValues>({
	id: "vault",
	defaults: () => structuredClone(DEFAULT_VAULT_SETTINGS),
	parse: parseVaultSettings,
});
