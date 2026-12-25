/**
 * The generic settings RPC (owner only, over the authenticated WebSocket like every other frame): one flat map of
 * settings sections on the server (packages/server/src/api/settings-sections.ts), three frames for all of them.
 *
 * - `settings_get` answers with the view as ack data and sends it as a `settings_view` frame; `settings_save` carries
 *   the `revision` of the view the screen was built on (a stale one is refused: "reload and try again"), validates,
 *   saves, applies live (no restart), audits the changed field NAMES (never values) and broadcasts the new view.
 * - Secrets are write-only: a save sends the new value, a view only says `{ set, last4 }`. No frame, log or audit
 *   line carries one back. `secrets: { key: null }` deletes it; omitted or `""` keeps the stored one.
 * - `reset: true` saves the section's defaults the same way (revisioned, validated and audited).
 * - A section whose stored row cannot be read is listed in the `general` view's meta (`GeneralMeta`).
 */
import type { Json } from "./protocol.ts";
import type { SecretStatus } from "./owner-settings-protocol.ts";

/** Every section the generic settings RPC serves. */
export const SETTINGS_SECTION_IDS = ["general", "search", "browser", "notify", "policy", "instructions", "roles", "runbooks", "observability", "diagnostics", "packages", "ha", "mqtt", "voice", "household", "vault"] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];

export function isSettingsSectionId(value: unknown): value is SettingsSectionId {
	return typeof value === "string" && (SETTINGS_SECTION_IDS as readonly string[]).includes(value);
}

/** What one section looks like: its stored values, the revision they were saved at, and (optionally) its defaults, secrets and extras. */
export interface SettingsView<T = Json> {
	section: SettingsSectionId;
	revision: number;
	values: T;
	defaults?: T;
	secrets?: Record<string, SecretStatus>;
	meta?: Json;
}

/** A section whose stored row no longer parses, until it is saved again. */
export interface UnreadableSettings {
	/** A section id; also `mcp`, `models` and `access`, which have pages but no `SettingsView`. */
	section: string;
	/** What is wrong, in the parser's words. */
	reason: string;
}

/** The extras of the `general` view, which admins get on connect and again when this list changes. */
export interface GeneralMeta {
	unreadable: UnreadableSettings[];
}

export type SettingsClientFrame =
	| { type: "settings_get"; section: SettingsSectionId; reqId?: string }
	/** `secrets[k]`: a new value (string), keep it (`""` or absent) or delete it (`null`). */
	| { type: "settings_save"; section: SettingsSectionId; revision: number; values?: Json; secrets?: Record<string, string | null>; reset?: boolean; reqId?: string };

export type SettingsServerFrame = { type: "settings_view"; view: SettingsView };