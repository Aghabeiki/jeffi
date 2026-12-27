/**
 * Applets over the authenticated WebSocket (server src/applets/): what an applet and its runs look like to a viewer, and
 * the frames. The server decides who is asking from the socket. An admin sees everything, of other people's parts only
 * that they ran, how much they store and when their follow-ups are due; a member sees sensors and their own part; a restricted or room-limited account sees only its own part
 * of applets that have one. Secrets are write-only: no frame carries a value out.
 *
 * `applets_changed` has no content: the client reads again.
 */
import type { ModelPick, OwnModel, ModelThinkingLevel } from "./models-protocol.ts";
import type { Json } from "./protocol.ts";

export type AppletWeekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

export type AppletTrigger =
	| { kind: "schedule"; every?: string; at?: string }
	/** `above`, `below`: fires when the number crosses into that range. `between`: only a change in that part of the day counts. */
	| { kind: "state"; entity: string; from?: string; to?: string; above?: number; below?: number; between?: { start: string; end: string } }
	| { kind: "event"; event: string; data?: Record<string, string | number | boolean> }
	| { kind: "button"; key: string; name: string }
	| { kind: "input"; key: string }
	/** An automation call; `input` and `output` are JSON Schemas. */
	| { kind: "call"; input?: Record<string, unknown>; output?: Record<string, unknown> };

export interface AppletSettings {
	name: string;
	description: string;
	/** What this version changes, in one line. */
	change: string;
	triggers: AppletTrigger[];
	/** The Home Assistant entities the code says it reads. */
	reads: string[];
	sensors: { kind: "sensor" | "binary_sensor"; key: string; name: string }[];
	inputs: { type: "number" | "text" | "select"; key: string; name: string; default: number | string; unit?: string; options?: string[] }[];
	personalFields: { type: "text" | "weekdays"; key: string; name: string }[];
	followUps: { key: string; name: string }[];
	secrets: string[];
	steps: string[];
	limits: { timeoutMs: number; memoryMb: number; aiCalls: number; aiTokens: number };
}

export interface AppletVersion {
	version: number;
	settings: AppletSettings;
	run: string;
	forPerson?: string;
	hash: string;
	revision: number;
	/** Absent on the draft. */
	approvedAt?: number;
	pinned: boolean;
}

export interface AppletStep {
	name: string;
	status: "ok" | "failed" | "skipped";
	/** When it began, in ms since the run began. */
	at: number;
	ms: number;
	/** The error of a failed step, or the reason of a skipped one. */
	detail?: string;
}

/** One call of a run to the outside. */
export interface AppletCall {
	/** Such as `ha.call light.turn_on` or `http GET example.com`. */
	name: string;
	/** Its place in `steps`; absent when not exactly one step was open. */
	step?: number;
	/** When it began, in ms since the run began. */
	at: number;
	ms: number;
	ok: boolean;
	/** Only of `run` in a test run, shortened: what was sent, and the answer or the error. */
	sent?: string;
	answer?: string;
}

export interface AppletRun {
	id: number;
	appletId: number;
	version: number;
	trigger: { kind: string; data: Json };
	test: boolean;
	startedAt: number;
	finishedAt?: number;
	/** Absent while it runs. */
	ok?: boolean;
	error?: string;
	value: Json;
	steps: AppletStep[];
	/** In the order they began, the first 200; `callsLeftOut` counts the rest. */
	calls: AppletCall[];
	callsLeftOut: number;
	log: string[];
	aiCalls: number;
	aiTokens: number;
}

/** The viewer's own part in full; anyone else's is only "ok or failed" and how long it took. */
export type AppletPartView =
	| ({ own: true; ms: number } & Pick<AppletRun, "error" | "value" | "steps" | "calls" | "callsLeftOut" | "log" | "aiCalls" | "aiTokens"> & { ok: boolean })
	| { own: false; ok: boolean; ms: number };

/** One run with everything in it. */
export interface AppletRunView extends AppletRun {
	/** Of `run` and every person together. */
	totalAiCalls: number;
	totalAiTokens: number;
	parts: AppletPartView[];
}

/** A run in the list: no log and no calls, and of its steps and people only how many. */
export type AppletRunSummary = Omit<AppletRun, "steps" | "calls" | "callsLeftOut" | "log" | "aiCalls" | "aiTokens"> & {
	stepCount: number;
	parts: { total: number; failed: number };
	totalAiCalls: number;
	totalAiTokens: number;
};

export interface AppletRunPage {
	/** The newest first. */
	runs: AppletRunSummary[];
	/** There are older runs: ask again `before` the last id. */
	more: boolean;
}

/** A trigger that cannot fire at the moment, and why. */
export interface AppletNotConnected {
	trigger: AppletTrigger;
	reason: string;
}

export interface AppletSummary {
	id: number;
	slug: string;
	name: string;
	on: boolean;
	activeVersion?: number;
	draftVersion?: number;
	/** Of an approved applet: its last draft was rejected then, and there is no newer one. */
	draftRejectedAt?: number;
	/** The version that starts when the current run ends. */
	nextVersion?: number;
	personal: boolean;
	ai: boolean;
	hasFollowUps: boolean;
	running: boolean;
	/** Runs that wait, and those dropped since the server started. */
	waiting: number;
	dropped: number;
	triggers: AppletTrigger[];
	notConnected: AppletNotConnected[];
	lastRun?: Pick<AppletRun, "startedAt" | "finishedAt" | "ok">;
}

/** For an admin. */
export interface AppletDetail extends AppletSummary {
	versions: AppletVersion[];
	/** Absent: the default model and effort. */
	ownModel?: OwnModel;
	ownThinking?: ModelThinkingLevel;
	dailyAiTokens: number;
	/** Used of that limit today, in Home Assistant's time zone. */
	aiTokensToday: number;
	entities: { id: string; name: string; value?: Json; attributes?: Json; at?: number }[];
	inputs: Record<string, Json>;
	/** What `run` stored. */
	store: { key: string; bytes: number; expiresAt?: number }[];
	/** What people's parts stored: never a key or a value. */
	personalStore: { people: number; bytes: number };
	/**
	 * `testVersion`: a test of that version scheduled it, and it runs that version, as a test. `personal`: a person's part
	 * scheduled it; whose is never here.
	 */
	followUps: { key: string; name: string; dueAt: number; testVersion?: number; personal?: true }[];
	/** How many people filled in their part. What they wrote is never here. */
	filledIn: number;
	ownFields: Record<string, Json>;
	secrets: { name: string; set: boolean }[];
}

/** For everyone else. */
export interface MemberApplet {
	id: number;
	name: string;
	description: string;
	/** Always empty for a restricted or room-limited account. */
	sensors: { name: string; value: Json; at?: number }[];
	personalFields: AppletSettings["personalFields"];
	fields: Record<string, Json>;
	result?: { value: Json; at: number };
}

/** A rejected or deleted applet, kept for a while so that an admin can bring it back. */
export interface RemovedApplet {
	id: number;
	name: string;
	removedAt: number;
	/** The account's name when it was removed. */
	removedBy: string;
	how: "rejected" | "deleted";
	/** Until it is deleted for good. */
	daysLeft: number;
}

/** A secret an admin set, or one an applet declares. Never a value. */
export interface AppletSecretView {
	name: string;
	set: boolean;
	usedBy: { id: number; name: string; version: number; active: boolean }[];
}

export type AppletClientFrame = { reqId?: string } & (
	// Everyone signed in.
	| { type: "applet_list" }
	| { type: "applet_read"; id: number }
	/** The sender's own personal fields; they count from the next run. */
	| { type: "applet_fields"; id: number; fields: Record<string, Json> }
	// Admins.
	/** `revision` and `hash` of the draft as it was read. */
	| { type: "applet_approve"; id: number; revision: number; hash: string }
	| { type: "applet_reject"; id: number }
	| { type: "applet_start"; id: number; version: number }
	| { type: "applet_stop"; id: number }
	/** Drop what waits, let the current run finish, then start `version`. */
	| { type: "applet_switch"; id: number; version: number }
	/** Run now: any approved version, on or off. */
	| { type: "applet_test"; id: number; version: number }
	| { type: "applet_pin"; id: number; version: number; pinned: boolean }
	/** An old version as a new draft. */
	| { type: "applet_restore"; id: number; version: number }
	| { type: "applet_delete"; id: number }
	| { type: "applet_removed_list" }
	/** Bring a removed applet back, off. */
	| { type: "applet_undelete"; id: number }
	/** Delete a removed applet and everything under it, now. */
	| { type: "applet_purge"; id: number }
	/** Delete what `run` stored; refused while a run goes. */
	| { type: "applet_clear_store"; id: number }
	/** Absent leaves it, null goes back to the default. */
	| { type: "applet_model"; id: number; model?: ModelPick | null; thinking?: ModelThinkingLevel | null }
	| { type: "applet_limit"; id: number; dailyAiTokens: number }
	| { type: "applet_input"; id: number; key: string; value: number | string }
	/** A page of runs older than the run `before`. */
	| { type: "applet_runs"; id: number; before?: number; limit?: number }
	| { type: "applet_run"; runId: number }
	| { type: "applet_secret_list" }
	| { type: "applet_secret_set"; name: string; value: string }
	| { type: "applet_secret_delete"; name: string }
);

export const APPLET_FRAME_TYPES: ReadonlySet<string> = new Set([
	"applet_list", "applet_read", "applet_fields", "applet_approve", "applet_reject", "applet_start", "applet_stop", "applet_switch", "applet_test", "applet_pin",
	"applet_restore", "applet_delete", "applet_removed_list", "applet_undelete", "applet_purge", "applet_clear_store", "applet_model", "applet_limit", "applet_input", "applet_runs", "applet_run", "applet_secret_list", "applet_secret_set", "applet_secret_delete",
]);

/** The applet frames everyone signed in may send; the rest are an admin's. */
export const APPLET_MEMBER_FRAME_TYPES: readonly string[] = ["applet_list", "applet_read", "applet_fields"];

export type AppletServerFrame =
	/** Something about an applet changed. To everyone. */
	| { type: "applets_changed" }
	/** A version that waited for the current run was not started. To admins. */
	| { type: "applet_switch_failed"; id: number; name: string; message: string };
