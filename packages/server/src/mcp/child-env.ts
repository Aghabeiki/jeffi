/**
 * What a local MCP server (and the installer that fetches one) may see of the daemon's environment: an allowlist,
 * never the whole of it. The daemon's own environment holds Supervisor and Home Assistant credentials (`SUPERVISOR_TOKEN`,
 * `JEFFI_*`, `AGENT_DATA`), so a server gets `PATH`, locale, time zone, TLS and proxy settings, a private config directory
 * and cache directory of its own, and the values the owner stored for it.
 */
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

const ALLOWED = ["PATH", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"] as const;

const uid = typeof process.getuid === "function" ? process.getuid() : 0;

/** Caches of MCP servers and of the installer live here: disposable, outside the data volume, per OS user so 0700 directories never collide. */
export const MCP_CACHE_ROOT = `/tmp/jeffi-mcp-cache-${uid}`;
export const NPM_CACHE_DIR = `/tmp/jeffi-npm-cache-${uid}`;
export const UV_CACHE_DIR = `/tmp/jeffi-uv-cache-${uid}`;

const safe = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, "_") || "_";

/** The allowlisted variables of `env` (and their lowercase forms); nothing else. */
export function allowlistedEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of ALLOWED) {
		for (const variant of [key, key.toLowerCase()]) {
			const value = env[variant];
			if (typeof value === "string") out[variant] = value;
		}
	}
	return out;
}

/** `<data>/mcp/config/<name>`: the server's HOME and config home (readable by nobody but the daemon user; the guard forbids reading it). */
export function mcpConfigDir(dataDir: string | undefined, name: string): string {
	return dataDir === undefined ? join(MCP_CACHE_ROOT, safe(name), "config") : join(dataDir, "mcp", "config", safe(name));
}

export function mcpCacheDir(name: string): string {
	return join(MCP_CACHE_ROOT, safe(name));
}

/**
 * The environment of a local server: the allowlist, `HOME`/`PI_CODING_AGENT_DIR`/`XDG_CONFIG_HOME` in its config directory,
 * `XDG_CACHE_HOME` in its cache directory, then the server's own `env` (the owner's stored values win). Creates both directories (0700).
 */
export async function mcpChildEnv(name: string, options: { dataDir?: string; env?: NodeJS.ProcessEnv; own?: Record<string, string> }): Promise<Record<string, string>> {
	const config = mcpConfigDir(options.dataDir, name);
	const cache = mcpCacheDir(name);
	await Promise.all([config, cache].map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })));
	return { ...allowlistedEnv(options.env), HOME: config, PI_CODING_AGENT_DIR: config, XDG_CONFIG_HOME: config, XDG_CACHE_HOME: cache, ...options.own };
}

/** A removed server's config directory goes with it (a later server of the same name must not inherit its logins). */
export async function removeMcpConfigDir(dataDir: string | undefined, name: string): Promise<void> {
	await rm(mcpConfigDir(dataDir, name), { recursive: true, force: true });
}

/** A renamed server keeps its config directory (a stale directory of the new name is replaced). */
export async function renameMcpConfigDir(dataDir: string | undefined, from: string, to: string): Promise<void> {
	const source = mcpConfigDir(dataDir, from);
	// A server that never ran has no config directory to carry over, and must not clear the new name's.
	if ((await stat(source).catch(() => undefined)) === undefined) return;
	await rm(mcpConfigDir(dataDir, to), { recursive: true, force: true });
	await rename(source, mcpConfigDir(dataDir, to));
}
