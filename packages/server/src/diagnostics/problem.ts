/**
 * The typed way to report a problem whose meaning is known where it happens. The text goes to the console as ever; the
 * diagnostic event made from that line (console.ts) carries the code and the fields below, never the text.
 */

/** Closed list: a new kind of problem is added here. */
export type ProblemCode =
	| "settings_unreadable"
	| "instructions_too_long"
	| "config_invalid"
	| "origins_env_ignored"
	| "origin_refused"
	| "mcp_sign_in_failed"
	| "host_not_added"
	| "vault_background_failed"
	| "audit_write_failed"
	| "regex_timeout"
	| "applet_run_lost"
	| "chat_cleanup_failed"
	| "restart_refused"
	| "frame_failed"
	| "notification_failed"
	| "browser_listener_failed"
	| "live_view_failed"
	| "voice_announce_failed";

/** Identifiers and numbers only. A text that is not a short identifier is left out. */
export interface ProblemFields {
	/** A settings section id. */
	section?: string;
	/** Paths of refused settings keys, made of the section's own words only. */
	keys?: readonly string[];
	/** A frame type, or the name of a notification sink. */
	name?: string;
	chatId?: number | string;
	appletId?: number;
	status?: number;
	count?: number;
}

export interface Problem {
	code: ProblemCode;
	fields: ProblemFields;
	/** The thrown value, for its class, code and frames; it is not printed. */
	error: unknown;
}

let current: Problem | undefined;

/** The problem being written to the console right now, if the line comes from `reportProblem`. */
export const currentProblem = (): Problem | undefined => current;

/** Write `line` to the console and, in the server, record it as an event with this code. */
export function reportProblem(level: "warn" | "error", code: ProblemCode, fields: ProblemFields, line: string, error?: unknown): void {
	current = { code, fields, error };
	try {
		console[level](line);
	} finally {
		current = undefined;
	}
}
