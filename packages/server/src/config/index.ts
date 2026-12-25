/**
 * Where the server runs: the data directory ($AGENT_DATA, default <repo>/data) and the listen address ($BIND, $PORT). There
 * is no config directory. Everything the owner sets lives in the settings database (src/store/settings.ts) and is edited in the
 * web UI; hosts live in the hosts database (src/hosts/store.ts), managed in Settings → Hosts.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TargetTier } from "@jeffi/shared/protocol";

/** Where room speakers' sentences arrive inside the app. Fixed for good: Home Assistant never follows a new address. */
const VOICE_PORT = 7423;
/** The address Home Assistant's own connections come from on the app network. */
const VOICE_PEER = "172.30.32.1";

export interface HostConfig {
	name: string;
	host: string;
	user?: string;
	port?: number;
	/** The owner's tier; `unclassified` for a direct target not on the owner's list. */
	tier: TargetTier;
	tags: string[];
	cwd?: string;
	/** The server's own SSH key (`<data>/ssh/id_ed25519`) when the host logs in (or reads) with it; set from the database. */
	identityFile?: string;
	/** `identity: vault:<item>`: the privileged SSH key item in the vault (src/vault). */
	vaultIdentity?: string;
	/** Remote user for the privileged (vault) identity; default `user`. */
	privilegedUser?: string;
	/** The owner's notes about the machine. */
	description?: string;
	/** Where the host came from: `owner-ui` (Settings → Hosts) or `owner-chat` (approved on a first-contact card), or `mcp:<server>:<id>` (from an inventory server). */
	provenance?: string;
	/** A direct target (`user@address:port`, src/hosts/target.ts), not on the owner's list: lives only in memory. */
	direct?: true;
	/** A vault login item whose password logs in (direct targets; src/hosts/password.ts). */
	vaultPassword?: string;
	/** known_hosts alias, when not `jeffi-<name>` (direct targets: `jeffi-t-<hash of address:port>`). */
	keyAlias?: string;
}

/** The vault item a host logs in with, if any: an SSH key item or a login item's password. */
export function vaultCredential(host: Pick<HostConfig, "vaultIdentity" | "vaultPassword">): string | undefined {
	return host.vaultIdentity ?? host.vaultPassword;
}

export interface LoadedConfig {
	dataDir: string;
	/** Where the HTTP server listens: $BIND (default 127.0.0.1) and $PORT (default 7420). */
	server: {
		bind: string;
		port: number;
		/** The Home Assistant Ingress listener (src/auth/ingress.ts): $INGRESS_PORT, else 7422 inside an add-on; absent elsewhere. */
		ingressPort?: number;
		/** The only address the Ingress listener believes: the Supervisor ($INGRESS_PEER, default 172.30.32.2). */
		ingressPeer: string;
		/** The Wyoming listener for voice (src/ha/wyoming.ts): 7423 inside an add-on; absent elsewhere. */
		voicePort?: number;
		/** The only address it answers: Home Assistant. */
		voicePeer: string;
	};
	/** $SUPERVISOR_TOKEN: set inside a Home Assistant add-on. */
	supervisorToken?: string;
	/**
	 * Hosts built in code (tests); the production config leaves it empty. They are seeded into the hosts database by the
	 * HostManager (src/hosts/manager.ts), which is the live inventory: read `runtime.hosts.configs()`, never this array.
	 */
	hosts: HostConfig[];
}

export class ConfigError extends Error {
	override name = "ConfigError";
}

/** The repository root: packages/server/src/config → four levels up. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

export function resolveDirs(env: NodeJS.ProcessEnv = process.env): { dataDir: string } {
	return { dataDir: env.AGENT_DATA ? resolve(env.AGENT_DATA) : join(REPO_ROOT, "data") };
}

/** The scripted dev/test model (src/harness/faux-script.ts) answers instead of a real one; tests and dev only. */
export const FAUX_MODEL_ID = "scripted-1";
export function fauxEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.AGENT_DEV_FAUX === "1";
}

export function loadConfig(dirs: { dataDir: string } = resolveDirs(), env: NodeJS.ProcessEnv = process.env): LoadedConfig {
	const hosts: HostConfig[] = [];
	// The image sets BIND=0.0.0.0; bare metal listens on loopback only.
	const bind = env.BIND || "127.0.0.1";
	const port = parsePort(env.PORT, "PORT") ?? 7420;
	const supervisorToken = env.SUPERVISOR_TOKEN?.trim() || undefined;
	const ingressPort = env.INGRESS_PORT?.trim() ? parsePort(env.INGRESS_PORT.trim(), "INGRESS_PORT") : supervisorToken === undefined ? undefined : 7422;
	return {
		dataDir: dirs.dataDir,
		server: { bind, port, ...(ingressPort === undefined ? {} : { ingressPort }), ingressPeer: env.INGRESS_PEER?.trim() || "172.30.32.2", ...(supervisorToken === undefined ? {} : { voicePort: VOICE_PORT }), voicePeer: VOICE_PEER },
		...(supervisorToken === undefined ? {} : { supervisorToken }),
		hosts,
	};
}

function parsePort(raw: string | undefined, name: string): number | undefined {
	if (!raw) return undefined;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 0 || n > 65535) throw new ConfigError(`${name} must be a port number, got ${raw}`);
	return n;
}
