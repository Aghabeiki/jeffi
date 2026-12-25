/**
 * Settings → Home Assistant: the `ha` section of the settings database (src/store/settings.ts) plus one write-only
 * secret: the long-lived access token of an external Home Assistant.
 * `auto` talks to Core through the Supervisor proxy inside the add-on; `external` needs `url` and the token.
 */
import type { HaConnectionMode, HaSettingsValues, VoiceSettingsValues } from "@jeffi/shared/protocol";
import { defineSection, SettingsError } from "../store/settings.ts";

/** How long a save or an import waits for the first Home Assistant handshake; the reconnect carries on in the background. */
export const HA_SAVE_WAIT_MS = 2500;

export const HA_TOKEN_SECRET = "ha/token";

/** Core as the Supervisor proxies it to add-ons (authenticated with $SUPERVISOR_TOKEN). */
export const SUPERVISOR_ENDPOINT: HaEndpointUrls = { httpBase: "http://supervisor/core/api", wsUrl: "ws://supervisor/core/websocket" };

/** The port Core serves on unless it says another: an older Core, which does not know `http/config`, serves on this one. */
export const CORE_PORT = 8123;

/**
 * The port Core listens on, from the answer to `http/config`: that of the configuration its server started with. A new
 * install under the Supervisor serves on port 80. Anything else (no answer, or Core's `default_legacy_port`) is 8123.
 */
export function coreServerPort(answer: unknown): number {
	const config = (answer ?? {}) as Record<string, unknown>;
	const active = config.active_config_type;
	if (active !== "stable" && active !== "pending" && active !== "default") return CORE_PORT;
	const port = (config[active] as { server_port?: unknown } | null | undefined)?.server_port;
	return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65_535 ? port : CORE_PORT;
}

export interface HaEndpointUrls {
	/** REST root, ending in `/api`. */
	httpBase: string;
	wsUrl: string;
}

const MODES: readonly HaConnectionMode[] = ["auto", "external", "off"];

/** `http(s)://host[:port][/prefix]`, with a trailing slash, `/api` or `/lovelace/...` (what people paste) removed. */
export function normalizeHaUrl(raw: string): HaEndpointUrls {
	const text = raw.trim();
	if (!/^https?:\/\/[^\s/?#]/i.test(text)) throw new SettingsError("the Home Assistant URL must start with http:// or https://");
	let u: URL;
	try {
		u = new URL(text);
	} catch {
		throw new SettingsError("the Home Assistant URL is not a valid URL");
	}
	if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") throw new SettingsError("the Home Assistant URL must not carry credentials, a query string or a fragment");
	const prefix = u.pathname.replace(/\/(api|lovelace)(\/.*)?$/, "").replace(/\/+$/, "");
	const base = `${u.origin}${prefix}`;
	return { httpBase: `${base}/api`, wsUrl: `${base.replace(/^http/i, "ws")}/api/websocket` };
}

export const HA_SECTION = defineSection<HaSettingsValues>({
	id: "ha",
	defaults: () => ({ mode: "auto", url: "" }),
	parse(raw) {
		const r = (raw ?? {}) as Partial<HaSettingsValues>;
		const mode = r.mode ?? "auto";
		if (!MODES.includes(mode)) throw new SettingsError("the Home Assistant connection is auto, external or off");
		if (r.url !== undefined && typeof r.url !== "string") throw new SettingsError("the Home Assistant URL must be text");
		const url = (r.url ?? "").trim();
		if (url !== "") normalizeHaUrl(url);
		if (mode === "external" && url === "") throw new SettingsError("external mode needs the Home Assistant URL");
		return { mode, url };
	},
});

/** Settings → Voice: whether room speakers are answered (src/ha/voice.ts). A section of its own: saving `ha` reconnects. */
export const VOICE_SECTION = defineSection<VoiceSettingsValues>({
	id: "voice",
	defaults: () => ({ enabled: false }),
	parse: (raw) => ({ enabled: ((raw ?? {}) as Partial<VoiceSettingsValues>).enabled === true }),
});
