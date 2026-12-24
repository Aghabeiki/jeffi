/**
 * Settings → General, Web search, Browser and Notifications (owner only, over the authenticated WebSocket like every
 * other frame). Each screen is a settings-store section (packages/server/src/store/settings.ts) served by the generic
 * settings RPC (settings-protocol.ts): `settings_get` / `settings_save` answer and broadcast a `SettingsView` whose
 * `values`, `defaults`, `secrets` and `meta` use the payload types below.
 *
 * - A save carries the `revision` of the view the screen was built on (a stale one is refused: "reload and try again"),
 *   validates, saves, applies live (no restart), audits the changed field NAMES (never values) and broadcasts the new view.
 * - Secrets (the Brave API key, the outbound notification token) are write-only: a save sends the new value in `secrets`,
 *   a view only says `{ set: true, last4 }`. No frame, log or audit line carries one back.
 */

/** Settings → General. */
export interface GeneralValues {
	name: string;
	maxTurns: number;
	approvalTimeoutMinutes: number;
	subagentsMaxConcurrent: number;
	/** Idle compaction of chats other than Main and Home: on, from this share of the context, after this long without a run. */
	compactIdle: boolean;
	compactIdlePercent: number;
	compactIdleMinutes: number;
}

/** A write-only secret as a view shows it. */
export interface SecretStatus {
	set: boolean;
	last4?: string;
}

/**
 * Settings → Web search, the configuration of the built-in pi-web-access MCP server. `off` (the default): no search tool.
 * `exa-keyless`: Exa without an API key (queries are sent to Exa). `searxng` takes `url`; the keyed providers take a
 * write-only API key (secret `search/<provider>`, never in a view).
 */
export type SearchProviderId = "off" | "exa-keyless" | "searxng" | "brave" | "exa" | "tavily" | "perplexity" | "gemini" | "kagi" | "jina";

export interface SearchValues {
	provider: SearchProviderId;
	/** searxng: the instance's base URL. */
	url?: string;
	/** Seconds a page fetch may take (pi-web-access `fetch.timeout`); absent: its default. */
	fetchTimeoutSeconds?: number;
	/** Characters of a fetched page returned inline (pi-web-access `maxInlineContentChars`); absent: its default. */
	maxInlineChars?: number;
}

/** The built-in web-access server as the view shows it. */
export type SearchStatus = "off" | "starting" | "ready" | "failed";

/** View extras: web_search is offered to the agent right now, and why a chosen provider is not active. */
export interface SearchMeta {
	active: boolean;
	/** Why a chosen provider is not active (e.g. Brave without a key). */
	problem?: string;
	/** The web-access server's state. */
	status?: SearchStatus;
	/** Its last start or tool error, redacted. */
	lastError?: string;
	/** Providers whose API key is stored. */
	keysSet?: SearchProviderId[];
}

/** Where browsers run: this host (the local gatekeeper, or Docker directly in development), or a remote gatekeeper over SSH. */
export type BrowserMode = "local" | "remote";

/** The remote gatekeeper's SSH endpoint (docker/gatekeeper-ssh) and its pinned host key (`ssh-ed25519 AAAA…`). */
export type BrowserRemoteValues = { host: string; port: number; user: string; hostKey: string };

/** Settings → Browser: what the owner edits (everything the gatekeeper does not fix). */
export interface BrowserValues {
	enabled: boolean;
	maxSessions: number;
	idleMinutes: number;
	maxLifetimeMinutes: number;
	allowUnattended: boolean;
	viewport: { width: number; height: number };
	downloadMaxMB: number;
	mode: BrowserMode;
	remote: BrowserRemoteValues;
}

/** The highest values a save accepts. They are the gatekeeper's built-in limits: it does not report its own. */
export interface BrowserCaps {
	maxSessions: number;
	maxLifetimeMinutes: number;
	source: "gatekeeper-defaults";
}

/** View extras: the caps above, and who starts the containers now. */
export interface BrowserMeta {
	caps: BrowserCaps;
	/** The local gatekeeper (its socket exists), the Docker CLI directly (development), or the remote gatekeeper over SSH. */
	backend: "gatekeeper" | "direct" | "remote";
	/** The server's SSH public key: the remote gatekeeper's AUTHORIZED_KEY. Absent when it could not be created. */
	agentPublicKey?: string;
}

/** Settings → Notifications (push devices are per browser and handled by the push frames). */
export interface NotifyValues {
	outboundUrl?: string;
	outboundFormat: "json" | "ntfy";
	heartbeatUrl?: string;
	heartbeatIntervalSeconds: number;
}

/** View extras: the dead-man's switch pinged its URL at the last beat, or why not; and how many push devices there are. */
export interface NotifyMeta {
	pushDevices: number;
	heartbeat?: { lastError?: string };
}