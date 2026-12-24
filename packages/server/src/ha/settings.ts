/**
 * Settings → Home Assistant: the `ha` section of the settings database (src/store/settings.ts) plus two write-only
 * secrets: the long-lived access token of an external Home Assistant and the token the Assist endpoint accepts.
 * `auto` talks to Core through the Supervisor proxy inside the add-on; `external` needs `url` and the token.
 */
import type { HaConnectionMode, HaSettingsValues } from "@jeffi/shared/protocol";
import { defineSection, SettingsError } from "../store/settings.ts";

/** How long a save or an import waits for the first Home Assistant handshake; the reconnect carries on in the background. */
export const HA_SAVE_WAIT_MS = 2500;

export const HA_TOKEN_SECRET = "ha/token";
export const HA_ASSIST_TOKEN_SECRET = "ha/assist_token";

/** Core as the Supervisor proxies it to add-ons (authenticated with $SUPERVISOR_TOKEN). */
export const SUPERVISOR_ENDPOINT: HaEndpointUrls = { httpBase: "http://supervisor/core/api", wsUrl: "ws://supervisor/core/websocket" };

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
	defaults: () => ({ mode: "auto", url: "", assistEnabled: false, satelliteMode: "room" }),
	parse(raw) {
		const r = (raw ?? {}) as Partial<HaSettingsValues>;
		const mode = r.mode ?? "auto";
		if (!MODES.includes(mode)) throw new SettingsError("the Home Assistant connection is auto, external or off");
		if (r.url !== undefined && typeof r.url !== "string") throw new SettingsError("the Home Assistant URL must be text");
		const url = (r.url ?? "").trim();
		if (url !== "") normalizeHaUrl(url);
		if (mode === "external" && url === "") throw new SettingsError("external mode needs the Home Assistant URL");
		if (r.satelliteMode !== undefined && r.satelliteMode !== "room" && r.satelliteMode !== "off") throw new SettingsError("voice satellites are room or off");
		return { mode, url, assistEnabled: r.assistEnabled === true, satelliteMode: r.satelliteMode ?? "room" };
	},
});
