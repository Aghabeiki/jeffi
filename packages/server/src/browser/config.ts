import type { BrowserMode, BrowserRemoteValues, BrowserValues } from "@jeffi/shared/protocol";
/**
 * The browser's configuration: the `browser` section of the settings database (Settings → Browser, src/store/settings.ts)
 * plus what the deployment fixes: the backend (the gatekeeper when its socket exists, else the Docker CLI directly, for
 * development), the image and the container shape. See docs/REFERENCE.md "Browser" and src/browser/index.ts.
 *
 * Caps: the gatekeeper's limits are its own environment (GK_MAX_SESSIONS, GK_LIFETIME_S, ...), read once at its start,
 * and its socket protocol only has `start`, `stop` and `list`: it does not report them. So the server cannot learn them and
 * uses the gatekeeper's built-in defaults as the highest value Settings → Browser accepts (2 browsers, 120 minutes). An
 * owner who raised the gatekeeper's limits cannot use the extra room from the UI; one who lowered them gets the
 * gatekeeper's refusal when a browser would exceed them. The other values are bounded by what is safe to run.
 */
import { defineSection, SettingsError } from "../store/settings.ts";

export interface BrowserConfig {
	image: string;
	/** The docker CLI (default `docker` on PATH). */
	dockerPath: string;
	maxSessions: number;
	idleMs: number;
	maxLifetimeMs: number;
	memory: string;
	cpus: number;
	pidsLimit: number;
	downloadMaxBytes: number;
	viewport: { width: number; height: number };
	/** Read-only actions for unattended runs (writes stay refused by policy). Default false: no browser at all. */
	allowUnattended: boolean;
	/** The gatekeeper's control socket; when it exists containers come from the gatekeeper, else from the Docker CLI (backend.ts). */
	gatekeeperSocket: string;
	sessionsDir: string;
	/** `local`: the gatekeeper socket or the Docker CLI on this host; `remote`: the gatekeeper on another host over SSH (remote-backend.ts). */
	mode: BrowserMode;
	remote: BrowserRemoteValues;
}

export const BROWSER_DEFAULTS = {
	image: "jeffi-browser:1",
	maxSessions: 2,
	idleMinutes: 10,
	maxLifetimeMinutes: 120,
	memory: "1g",
	cpus: 1.5,
	pidsLimit: 512,
	downloadMaxMB: 50,
	width: 1280,
	height: 800,
} as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Highest values Settings → Browser accepts (see the file comment): the gatekeeper's defaults. */
export const BROWSER_CAPS = { maxSessions: 2, maxLifetimeMinutes: 120 } as const;

export const BROWSER_REMOTE_DEFAULTS: BrowserRemoteValues = { host: "", port: 2224, user: "gatekeeper", hostKey: "" };

export const BROWSER_SETTINGS_DEFAULTS: BrowserValues = {
	enabled: false,
	maxSessions: BROWSER_DEFAULTS.maxSessions,
	idleMinutes: BROWSER_DEFAULTS.idleMinutes,
	maxLifetimeMinutes: BROWSER_DEFAULTS.maxLifetimeMinutes,
	allowUnattended: false,
	viewport: { width: BROWSER_DEFAULTS.width, height: BROWSER_DEFAULTS.height },
	downloadMaxMB: BROWSER_DEFAULTS.downloadMaxMB,
	mode: "local",
	remote: { ...BROWSER_REMOTE_DEFAULTS },
};

function number(raw: unknown, fallback: number, min: number, max: number, what: string, integer: boolean): number {
	const v = raw ?? fallback;
	if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) throw new SettingsError(`${what}: ${integer ? "a whole number" : "a number"} from ${min} to ${max}`);
	return v;
}

const REMOTE_HOST = /^[A-Za-z0-9._:[\]-]+$/;
const REMOTE_USER = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;
const HOST_PUBLIC_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+$/;

/** The remote gatekeeper endpoint. The host and user reach `ssh` as one argument after `--`; still, no leading `-`. */
function parseRemote(raw: unknown): BrowserRemoteValues {
	if (raw === undefined) return { ...BROWSER_REMOTE_DEFAULTS };
	if (!isObject(raw)) throw new SettingsError("remote gatekeeper: host, port, user and host public key");
	const text = (v: unknown, what: string, max: number): string => {
		if (v === undefined) return "";
		if (typeof v !== "string" || v.trim().length > max) throw new SettingsError(`remote gatekeeper: ${what}: text of at most ${max} characters`);
		return v.trim();
	};
	const host = text(raw.host, "host", 253);
	if (host !== "" && (!REMOTE_HOST.test(host) || host.startsWith("-"))) throw new SettingsError("remote gatekeeper: host: a host name or IP address");
	const user = raw.user === undefined ? BROWSER_REMOTE_DEFAULTS.user : text(raw.user, "user", 32);
	if (!REMOTE_USER.test(user)) throw new SettingsError("remote gatekeeper: user: a user name like gatekeeper");
	// One line `<type> <base64>`: the comment the gatekeeper prints after it is dropped.
	const hostKey = text(raw.hostKey, "host public key", 2000).split(" ").slice(0, 2).join(" ");
	if (hostKey !== "" && !HOST_PUBLIC_KEY.test(hostKey)) throw new SettingsError("remote gatekeeper: host public key: one line like ssh-ed25519 AAAA…");
	return { host, port: number(raw.port, BROWSER_REMOTE_DEFAULTS.port, 1, 65535, "remote gatekeeper: port", true), user, hostKey };
}

export const BROWSER_SECTION = defineSection<BrowserValues>({
	id: "browser",
	defaults: () => ({ ...BROWSER_SETTINGS_DEFAULTS, viewport: { ...BROWSER_SETTINGS_DEFAULTS.viewport }, remote: { ...BROWSER_REMOTE_DEFAULTS } }),
	parse(raw) {
		const r = (raw ?? {}) as Record<string, unknown>;
		const bool = (v: unknown, what: string): boolean => {
			if (v === undefined) return false;
			if (typeof v !== "boolean") throw new SettingsError(`${what}: on or off`);
			return v;
		};
		const v = (r.viewport ?? BROWSER_SETTINGS_DEFAULTS.viewport) as { width?: unknown; height?: unknown };
		if (typeof v !== "object" || v === null) throw new SettingsError("viewport: width and height");
		if (r.mode !== undefined && r.mode !== "local" && r.mode !== "remote") throw new SettingsError("where browsers run: local or remote");
		const mode: BrowserMode = r.mode ?? "local";
		const remote = parseRemote(r.remote);
		const enabled = bool(r.enabled, "browser");
		if (enabled && mode === "remote" && (remote.host === "" || remote.hostKey === "")) throw new SettingsError("remote gatekeeper: host and host public key are required when remote mode is enabled");
		return {
			enabled,
			maxSessions: number(r.maxSessions, BROWSER_SETTINGS_DEFAULTS.maxSessions, 1, BROWSER_CAPS.maxSessions, "max browsers at once", true),
			idleMinutes: number(r.idleMinutes, BROWSER_SETTINGS_DEFAULTS.idleMinutes, 1, 24 * 60, "idle minutes", true),
			maxLifetimeMinutes: number(r.maxLifetimeMinutes, BROWSER_SETTINGS_DEFAULTS.maxLifetimeMinutes, 1, BROWSER_CAPS.maxLifetimeMinutes, "max lifetime (minutes)", true),
			allowUnattended: bool(r.allowUnattended, "unattended use"),
			viewport: {
				width: Math.round(number(v.width, BROWSER_SETTINGS_DEFAULTS.viewport.width, 320, 2560, "viewport width", false)),
				height: Math.round(number(v.height, BROWSER_SETTINGS_DEFAULTS.viewport.height, 240, 1600, "viewport height", false)),
			},
			downloadMaxMB: number(r.downloadMaxMB, BROWSER_SETTINGS_DEFAULTS.downloadMaxMB, 1, 1024, "download limit (MB)", true),
			mode,
			remote,
		};
	},
});

/** What the deployment fixes (tests and development override it). */
export interface BrowserDeployment {
	/** The gatekeeper's socket; its existence picks the backend, checked on every launch. */
	gatekeeperSocket: string;
	sessionsDir: string;
	/** Direct backend only (dev, tests): the image and the docker CLI. AGENT_DEV_BROWSER_IMAGE overrides the image. */
	image: string;
	dockerPath: string;
}

export function browserDeployment(env: NodeJS.ProcessEnv = process.env): BrowserDeployment {
	return {
		gatekeeperSocket: "/run/gatekeeper/gatekeeper.sock",
		sessionsDir: "/sessions",
		image: env.AGENT_DEV_BROWSER_IMAGE || BROWSER_DEFAULTS.image,
		dockerPath: "docker",
	};
}

/** The settings as the runtime config: the owner's values (never above the caps) on the fixed container shape. */
export function browserConfigFrom(s: BrowserValues, deployment: Partial<BrowserDeployment> = {}): BrowserConfig {
	const d = { ...browserDeployment(), ...deployment };
	return {
		image: d.image,
		dockerPath: d.dockerPath,
		maxSessions: Math.min(s.maxSessions, BROWSER_CAPS.maxSessions),
		idleMs: s.idleMinutes * 60_000,
		maxLifetimeMs: Math.min(s.maxLifetimeMinutes, BROWSER_CAPS.maxLifetimeMinutes) * 60_000,
		memory: BROWSER_DEFAULTS.memory,
		cpus: BROWSER_DEFAULTS.cpus,
		pidsLimit: BROWSER_DEFAULTS.pidsLimit,
		downloadMaxBytes: s.downloadMaxMB * 1024 * 1024,
		viewport: { ...s.viewport },
		allowUnattended: s.allowUnattended,
		gatekeeperSocket: d.gatekeeperSocket,
		sessionsDir: d.sessionsDir,
		mode: s.mode,
		remote: { ...s.remote },
	};
}

