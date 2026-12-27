/**
 * Wire contract between the server (`packages/server`) and the web UI (`packages/web`).
 *
 * - Transport: `/ws` WebSocket (`ClientFrame` up, `ServerFrame` down), plus `/api/health`, `/api/auth/*`, browser/HA HTTP.
 * - Model: each conversation is an append-only list of immutable `Item`s plus one replaceable `Live` object derived from `pi-durable`.
 * - Auth close: unauthorized upgrades close with `CLOSE_UNAUTHORIZED` (`4401`); after upgrade the server sends `hello` + `approvals`.
 * - Heartbeat & clock: `heartbeat` + WS ping every `HEARTBEAT_INTERVAL_MS` (`HEARTBEAT_TIMEOUT_MS` dead deadline); `serverTime` gives clock-skew offset.
 */

export const PROTOCOL_VERSION = 1;
import type { BrowserStatus } from "./browser-protocol.ts";
export * from "./models-protocol.ts";
import type { ModelsClientFrame, ModelsServerFrame } from "./models-protocol.ts";
export * from "./mcp-protocol.ts";
import type { McpAckDataByFrame, McpClientFrame, McpServerFrame, McpServerStatus } from "./mcp-protocol.ts";
export * from "./prompt-protocol.ts";
import type { PromptClientFrame } from "./prompt-protocol.ts";
export * from "./vault-protocol.ts";
import type { VaultSettingsClientFrame, VaultStatus } from "./vault-protocol.ts";
export * from "./hosts-protocol.ts";
import type { HostsClientFrame } from "./hosts-protocol.ts";
export * from "./agents-protocol.ts";
import type { AgentsClientFrame } from "./agents-protocol.ts";
export * from "./owner-settings-protocol.ts";
export * from "./observability-protocol.ts";
export * from "./diagnostics-protocol.ts";
import type { ObservabilityClientFrame } from "./observability-protocol.ts";
import type { DiagnosticsClientFrame } from "./diagnostics-protocol.ts";
export * from "./policy-protocol.ts";
export * from "./memory-protocol.ts";
import type { EpisodeFoldItem, EpisodeLandmark, FoldAckData, MemoryClientFrame, MemoryServerFrame } from "./memory-protocol.ts";
export * from "./applets-protocol.ts";
import type { AppletClientFrame, AppletDetail, AppletRunPage, AppletRunView, AppletSecretView, AppletServerFrame, AppletSummary, MemberApplet, RemovedApplet } from "./applets-protocol.ts";
export * from "./settings-protocol.ts";
import type { SettingsClientFrame, SettingsServerFrame } from "./settings-protocol.ts";
export * from "./packages-protocol.ts";
export * from "./browser-protocol.ts";
export * from "./ha-protocol.ts";
export * from "./approvals-protocol.ts";
export * from "./address-checks.ts";
export * from "./run-failure.ts";
import type { RunFailureInfo } from "./run-failure.ts";
export * from "./attachments-protocol.ts";
import type { Attachment } from "./attachments-protocol.ts";
export * from "./fork-protocol.ts";
import type { ForkAckDataByFrame, ForkClientFrame } from "./fork-protocol.ts";
import type { ApprovalDecision, ApprovalRequest, GrantInfo, ReviewItem } from "./approvals-protocol.ts";
import type { ConversationVisibility, HaToolInfo } from "./ha-protocol.ts";
import type { PackageClientFrame } from "./packages-protocol.ts";
/** WebSocket close code for a missing or ended admin session. */
export const CLOSE_UNAUTHORIZED = 4401;
/** The `error` of Jeffi's 403 to an account that was turned off: an answer, unlike a refusal in front of Jeffi. */
export const ACCOUNT_DISABLED = "this account is disabled";
/** The fixed, non-secret WebSocket subprotocol the server selects; a ticket rides in a second `WS_TICKET_PREFIX` entry. */
export const WS_PROTOCOL = "jeffi.v1";
export const WS_TICKET_PREFIX = "jeffi.ticket.";
export const HEARTBEAT_INTERVAL_MS = 15_000;
export const HEARTBEAT_TIMEOUT_MS = 40_000;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

// ---------------------------------------------------------------- inventory

export type HostTier = "prod" | "staging" | "lab";
/**
 * The tier a call is judged with: a host on the owner's list has its own; a direct target (`user@address[:port]`) that is
 * not on it is `unclassified`, judged as the strictest tier (Settings → Policy overrides can relax an address range).
 */
export type TargetTier = HostTier | "unclassified";

export interface HostInfo {
	/** Inventory name, the value tools take as `host`. */
	name: string;
	/** user@address:port as shown to people; never a credential. */
	target: string;
	/** `unclassified`: approved in chat, the strictest tier until the owner picks one in Settings → Hosts. */
	tier: TargetTier;
	tags: string[];
	/** Connection state of the pi-env daemon link. */
	status: "unknown" | "connecting" | "connected" | "unreachable" | "untrusted";
	/** e.g. "linux/arm64", once known. */
	platform?: string;
	lastError?: string;
	/** Where the host came from: `owner-ui` (Settings → Hosts) or `owner-chat` (approved on a first-contact card), or `mcp:<server>:<id>` (from an inventory server). */
	provenance?: string;
	/** The stored details (Settings → Hosts, hosts-protocol.ts). */
	address?: string;
	port?: number;
	user?: string;
	/** `none` (the server's own SSH key) or `vault:<item>`. */
	identity?: string;
	privilegedUser?: string;
	agentKeyReads?: boolean;
	notes?: string;
	cwd?: string;
	/** Accepted host-key fingerprints (`SHA256:...`). */
	fingerprints?: string[];
	createdAt?: number;
	updatedAt?: number;
}

/** One MCP server. */
export interface McpServerInfo {
	name: string;
	transport: "stdio" | "http";
	status: McpServerStatus;
	/** Tools it currently offers (as `mcp__<server>__<tool>`). */
	tools: number;
	/** Inventory host a stdio server runs on, when not the daemon itself. */
	host?: string;
	lastError?: string;
	/** Whether it sent `instructions` (they go into the system prompt as that server's guidance). */
	instructions?: boolean;
	/** `ui`: added in Settings → MCP servers (editable there); absent: fixed in code (read-only in the UI). */
	origin?: "ui";
	/** Where it runs: the URL (http) or the command line (stdio); never a header or env value. */
	endpoint?: string;
	enabled?: boolean;
}

// ---------------------------------------------------------------- transcript

/** Why a conversation exists; decides the guard's `origin`. */
export type ConversationKind = "chat" | "subagent";

/** The ack data of `conversation_delete`. */
export interface DeleteChatsAck {
	/** Every conversation removed, sub-agents included. */
	deleted: string[];
	/** Archived chats a bulk delete left alone, and why. */
	skipped: { id: string; title: string; reason: string }[];
}

export interface ConversationSummary {
	id: string;
	kind: ConversationKind;
	title: string;
	status: "idle" | "running" | "waiting_approval" | "failed";
	updatedAt: number;
	/** Set for subagent conversations. */
	parentId?: string;
	/** The owner archived it (hidden from the main list, shown under "Archived"; archiving deletes nothing, deleting is `conversation_delete`). Sub-agents follow their parent. */
	archived?: boolean;
	/** When it was archived (server time). */
	archivedAt?: number;
	/** Its person locked it: it can't be deleted (single or bulk) until they unlock it. Rename, archive, restore and chatting still work. */
	locked?: boolean;
	/** The owner renamed it (`title` is the owner's name). */
	renamed?: boolean;
	ownerUserId?: number;
	visibility?: ConversationVisibility;
	/** This chat's own model (absent: it follows the default). */
	ownModel?: import("./models-protocol.ts").OwnModel;
	/** This chat's own thinking effort (absent: the default's on the default model, else the model's own). */
	ownThinking?: import("./models-protocol.ts").ModelThinkingLevel;
	/** Pinned primary timeline (`Main` for admins, `Home` for each member): episodic folding + minimap. */
	isPrimary?: boolean;
	/** A voice (Assist) chat: it can't be forked or rewound. */
	voice?: boolean;
}

export interface ToolCall {
	callId: string;
	name: string;
	arguments: Json;
}

/**
 * Token and cost counters. `Live.usage` is cumulative for the conversation: every model request it ever made (answers,
 * retries, compaction summaries) plus tool-reported usage, never reset by compaction or `/reset`. `Live.runUsage` is
 * the same sum restricted to the current run (or the last one while idle), which is what the status line shows.
 */
export interface Usage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	costUsd: number;
}

/** What the guard decided for a tool call. */
export type GuardAction = "allow" | "ask" | "deny";
export type CommandClass = "read" | "write" | "destructive" | "dynamic" | "unknown";

export interface GuardVerdict {
	action: GuardAction;
	class: CommandClass;
	/** Stable rule id, e.g. "policy.prod.write" or "judge.not-exact". */
	rule: string;
	/** One sentence for people. */
	reason: string;
	/** A rewrite hint for the model when blocked. */
	hint?: string;
}

interface ItemBase {
	/** Entry id; ids increase with time within a conversation. */
	id: string;
	at: number;
}

export interface UserItem extends ItemBase {
	type: "user";
	text: string;
	/** "owner" for chat; otherwise what spoke (e.g. "assist"). */
	source: string;
	/** The `submit.requestId` this message came from, so a client can retire its optimistic copy. */
	requestId?: string;
	/** Files sent with it (`attachmentPath` reads one by its position). */
	attachments?: Attachment[];
	/** Who sent it, in a household chat only (every message there carries it): the account's display name, "former member" once deleted. */
	author?: { userId: number; name: string };
}

export interface AssistantItem extends ItemBase {
	type: "assistant";
	text: string;
	thinking?: string;
	toolCalls: ToolCall[];
	model?: string;
	/** Set when the answer was cut off. */
	stop?: "aborted" | "error" | "length";
	errorText?: string;
}

export interface ToolResultItem extends ItemBase {
	type: "tool_result";
	callId: string;
	name: string;
	arguments: Json;
	/** Inventory name the call ran on, when the tool takes a host. */
	host?: string;
	/** Text the model saw (already bounded and redacted). */
	output: string;
	isError: boolean;
	/** Harness diagnostic when it wrote the result itself: blocked, interrupted, aborted, invalid, restart_limit. */
	diagnostic?: string;
	durationMs?: number;
	exitCode?: number;
	truncated?: boolean;
	/** Unified diff for edit/write results. */
	diff?: string;
	verdict?: GuardVerdict;
	/** Set when a person answered an approval for this call. */
	approval?: { decision: ApprovalDecision; at: number; note?: string };
	/** Child conversation for subagent calls. */
	childConversationId?: string;
	/** What the UI shows beyond the output: subagent role, MCP server, web sources, memory target. */
	info?: ToolInfo;
}

/** Display facts about a tool call, derived from its details (never needed to understand the output). */
export interface ToolInfo {
	subagent?: {
		role: string;
		/** Model the child ran with, e.g. "claude-haiku-4-5". */
		model?: string;
		/** queued: waiting for a free slot; running: the child works; done/failed/aborted: settled. */
		status: "queued" | "running" | "done" | "failed" | "aborted";
	};
	/** An MCP tool call; `authRequired`: the person has not signed in to that OAuth server (the chat shows "Sign in to <server>"). */
	mcp?: { server: string; tool: string; authRequired?: boolean };
	memory?: { kind: "skill" | "incident" | "memory" | "episode"; host?: string; skill?: string; action?: string; id?: string; count?: number };
	browser?: BrowserToolInfo;
	ha?: HaToolInfo;
	/** `applet_draft` and `applet_edit`: the draft saved, as the app approves it. */
	applet?: { id: number; version: number; revision: number };
}

/** Display facts of a `browser` tool call (src/browser/tool.ts). Page-controlled strings (url, title) are untrusted. */
export interface BrowserToolInfo {
	action: string;
	/** The page's origin after the call, e.g. `https://grafana.lan`. */
	origin?: string;
	url?: string;
	title?: string;
	/** snapshot: interactive elements (refs) in it. */
	elements?: number;
	/** screenshot: file name; fetch `GET /api/browser/<conversationId>/shots/<file>` with the session cookie. */
	screenshot?: string;
	/** download: the saved file (`GET /api/browser/<conversationId>/downloads/<name>`). */
	download?: { name: string; bytes: number };
	/** downloads: every downloaded file. */
	downloads?: { name: string; bytes: number }[];
	/** Why the browser policy refused or the action failed. */
	blocked?: string;
}

export interface NoticeItem extends ItemBase {
	type: "notice";
	level: "info" | "warn" | "error";
	/** compaction | reset | run_failed | system */
	code: string;
	text: string;
}

export type Item = UserItem | AssistantItem | ToolResultItem | NoticeItem | EpisodeFoldItem;

/** A browser push subscription (PushSubscription.toJSON()). */
export interface PushSubscriptionJson {
	endpoint: string;
	keys: { p256dh: string; auth: string };
}

/** `ack.data` for `push_info`. */
export interface PushInfoAckData {
	/** VAPID application server key (base64url), for `pushManager.subscribe`. */
	publicKey: string;
	subscriptions: number;
}

// ---------------------------------------------------------------- live state

export interface LiveToolCall extends ToolCall {
	host?: string;
	/** `sleeping` = parked on an approval or an external signal. */
	state: "pending" | "running" | "sleeping" | "done";
	/** Tail of the output so far. */
	output: string;
	startedAt: number;
	verdict?: GuardVerdict;
	/** Nested calls (code mode, subagents) point at their caller. */
	parentCallId?: string;
	/** Child conversation of a running subagent call. */
	childConversationId?: string;
	info?: ToolInfo;
}

export interface QueuedInput {
	/** Echo it as `withdraw.queuedId`. */
	id: string;
	text: string;
	mode: "follow_up" | "steer";
	/** The `submit.requestId` it came from. */
	requestId?: string;
	attachments?: Attachment[];
}

export interface Live {
	status: "idle" | "running" | "waiting_approval" | "failed";
	/** The answer being streamed, if any. */
	streaming?: { text: string; thinking?: string; toolCalls: ToolCall[] };
	tools: LiveToolCall[];
	approvals: ApprovalRequest[];
	queue: QueuedInput[];
	/** Why the last run ended without an answer, until the next run starts. */
	failure?: RunFailureInfo;
	/** A summary of the older part failed while the chat goes on; gone once a summary succeeds. */
	summaryFailed?: true;
	/** Retry backoff of the running generation. */
	retry?: { attempt: number; at: number; error?: string };
	compacting?: boolean;
	startedAt?: number;
	/**
	 * Whose message started the running (or failed) turn, for the person this frame is sent to: `self`, or `other` in a shared
	 * chat. Stop and steer are the starter's (Stop also an admin's); never another person's id. Absent when not known.
	 */
	runOwner?: "self" | "other";
	/** Cumulative for the conversation (see `Usage`). */
	usage: Usage;
	/** `usage` split by `provider/modelId` (model requests only; tool-reported usage has no model). Absent before the first request. */
	usageByModel?: Record<string, Usage>;
	/**
	 * Usage of the current run, or of the last run while idle: the assistant answers since the run's first entry. It is
	 * summed over the recent transcript window the server watches (the newest ~50-100 entries), so a run longer than
	 * that is undercounted, and it is absent when the run's start has left the window or before the first run.
	 */
	runUsage?: Usage;
	/** Context fill of the current model, 0..1, when known. */
	contextUsed?: number;
	model?: string;
}

// ---------------------------------------------------------------- frames

export interface AgentInfo {
	name: string;
	version: string;
	protocol: number;
	/** False when no model credentials are configured; submissions then fail with `no_model`. */
	modelReady: boolean;
	/** Vault state; `absent` until the vault module is configured. */
	vault: "absent" | "locked" | "unlocked";
	ha?: import("./ha-protocol.ts").AgentHaSummary;
}

/** One SSH host key a host presented during a `host_trust` scan. */
export interface HostKeyInfo {
	/** `SHA256:...`, as `ssh-keygen -lf` prints it; echo it in `host_trust` accept. */
	fingerprint: string;
	/** e.g. "ED25519", "ECDSA", "RSA". */
	keyType: string;
	bits?: number;
}

/** `ack.data` for `host_trust` (scan and accept). */
export interface HostTrustAckData {
	host: string;
	/** Every key the host presented; the UI shows all of them. */
	keys: HostKeyInfo[];
	/** The preferred key (ED25519 first), the one a UI accepts by default. */
	fingerprint: string;
	keyType: string;
}

/** `ack.data` for `new_conversation`. */
export interface NewConversationAckData {
	conversationId: string;
}

/** `ack.data` for `submit` and `continue`. */
export interface SubmitAckData {
	submissionId: string;
}

/** `ack.data` for `withdraw`: `aborted` when it was still queued; `already_placed`/`settled` when it was too late. */
export interface WithdrawAckData {
	result: string;
}

/** `ack.data` for `approve`. */
export interface ApproveAckData {
	result: "delivered";
}

/** `ack.data` for `compact`. */
export interface CompactAckData {
	taskId: string;
}

/** Which `ack.data` shape answers which client frame (frames not listed ack without data). */
export interface AckDataByFrame extends McpAckDataByFrame, ForkAckDataByFrame {
	submit: SubmitAckData;
	continue: SubmitAckData;
	new_conversation: NewConversationAckData;
	withdraw: WithdrawAckData;
	approve: ApproveAckData;
	compact: CompactAckData;
	fold: FoldAckData;
	host_trust: HostTrustAckData;
	host_scan: import("./hosts-protocol.ts").HostScanAckData;
	push_info: PushInfoAckData;
	prompt_get: import("./prompt-protocol.ts").PromptView;
	settings_get: import("./settings-protocol.ts").SettingsView;
	settings_save: import("./settings-protocol.ts").SettingsView;
	package_install: import("./settings-protocol.ts").SettingsView;
	package_update: import("./settings-protocol.ts").SettingsView;
	package_remove: import("./settings-protocol.ts").SettingsView;
	conversation_delete: DeleteChatsAck;
	browser_fill: import("./browser-protocol.ts").FillOutcome;
	vault_folders: import("./vault-protocol.ts").VaultFolderNames;
	observability_test: import("./observability-protocol.ts").ObservabilityTestResult;
	diagnostics_test: import("./diagnostics-protocol.ts").DiagnosticsTestResult;
	model_test: import("./models-protocol.ts").ModelTestResult;
	endpoint_save: import("./models-protocol.ts").EndpointSaveAckData;
	runbook_read: import("./agents-protocol.ts").RunbookReadAckData;
	host_vault_items: import("./hosts-protocol.ts").HostVaultItemsAckData;
	host_agent_key: import("./hosts-protocol.ts").HostAgentKeyAckData;
	host_trust_list: import("./hosts-protocol.ts").HostTrustListAckData;
	host_save: import("./hosts-protocol.ts").HostSaveAckData;
	host_trust_forget: import("./hosts-protocol.ts").HostTrustForgetAckData;
	models_get: import("./models-protocol.ts").ModelsView;
	model_key: import("./models-protocol.ts").ModelsView;
	endpoint_limits: import("./models-protocol.ts").ModelsView;
	endpoint_delete: import("./models-protocol.ts").ModelsView;
	model_select: import("./models-protocol.ts").ModelsView;
	vault_login_password: import("./vault-protocol.ts").VaultLoginStep;
	vault_login_code: import("./vault-protocol.ts").VaultLoginStep;
	memory_list: import("./memory-protocol.ts").MemoryListView;
	memory_save: import("./memory-protocol.ts").MemoryEntryView;
	memory_archive: import("./memory-protocol.ts").MemoryEntryView;
	memory_restore: import("./memory-protocol.ts").MemoryEntryView;
	memory_approve: import("./memory-protocol.ts").MemoryEntryView;
	applet_list: AppletSummary[] | MemberApplet[];
	applet_read: AppletDetail | MemberApplet;
	applet_restore: { id: number; version: number; revision: number; hash: string };
	applet_test: { requested: "started" | "waiting" | "dropped" };
	applet_runs: AppletRunPage;
	applet_run: AppletRunView;
	applet_secret_list: AppletSecretView[];
	applet_removed_list: RemovedApplet[];
	applet_undelete: { slug?: string };
}

export type ServerFrame =
	| {
			type: "hello";
			agent: AgentInfo;
			hosts: HostInfo[];
			conversations: ConversationSummary[];
			rootConversationId: string;
			/** Server `Date.now()` when the frame was sent (clock-skew correction). */
			serverTime: number;
	  }
	/** Liveness and clock, every `HEARTBEAT_INTERVAL_MS`. */
	| { type: "heartbeat"; serverTime: number }
	| { type: "hosts"; hosts: HostInfo[] }
	/** MCP servers and their state, whenever one changes (also sent right after `hello`). */
	| { type: "mcp"; servers: McpServerInfo[] }
	| { type: "conversations"; conversations: ConversationSummary[] }
	/** First frame after `subscribe`, and again whenever the server cannot send a delta. */
	| { type: "snapshot"; conversationId: string; items: Item[]; hasEarlier: boolean; live: Live; episodes?: EpisodeLandmark[] }
	/** New committed items, oldest first. Ids already known are ignored by the client. */
	| { type: "items"; conversationId: string; items: Item[] }
	/**
	 * Answer to `load_earlier`: items older than everything the client has (or a slice around `aroundId`), oldest first.
	 * `beforeId` is set when a long run of entries rendered nothing: no items, `hasEarlier` true, and the cursor for the next request.
	 */
	| { type: "earlier"; conversationId: string; items: Item[]; hasEarlier: boolean; around?: boolean; beforeId?: string }
	/** Updated milestone pins for a primary conversation's scroll minimap and recall index. */
	| { type: "episodes"; conversationId: string; episodes: EpisodeLandmark[] }
	/** Replaces the conversation's whole live object. Sent at most every ~100 ms. */
	| { type: "live"; conversationId: string; live: Live }
	/** Approvals pending anywhere (all conversations), for the global badge and push. */
	| { type: "approvals"; approvals: ApprovalRequest[] }
	/** Standing approvals in force (all conversations); after `hello` and whenever one is given, used up or revoked. */
	| { type: "grants"; grants: GrantInfo[] }
	/** Unverified memory written by unattended runs, waiting for review; after `hello` and on every change. */
	| { type: "memory_review"; items: ReviewItem[] }
	/** Vault state and parked unlock waits; sent after `hello` and whenever either changes. */
	| { type: "vault"; vault: VaultStatus }
	/** Running browsers (src/browser); sent after `hello` and on every change; no sessions while Settings → Browser has the browser off. */
	| { type: "browser"; browser: BrowserStatus }
	/** Answer to a client frame that carried `reqId`. */
	/** Settings → Models: the whole model configuration view, after `hello` and on every change (models-protocol.ts). */
	| ModelsServerFrame
	/** Settings → MCP servers (mcp-protocol.ts): after `hello` and on every change. */
	| McpServerFrame
	/** Settings → Memory (memory-protocol.ts): after `hello` and on every change. */
	| MemoryServerFrame
	/** Applets (applets-protocol.ts). */
	| AppletServerFrame
	/** The generic settings RPC (settings-protocol.ts): the view of the section that was saved, to every client. */
	| SettingsServerFrame
	| { type: "ack"; reqId: string; ok: true; data?: Json }
	| { type: "ack"; reqId: string; ok: false; error: string };

export type ClientFrame =
	| SettingsClientFrame
	| ForkClientFrame
	| ModelsClientFrame
	| McpClientFrame
	| PromptClientFrame
	/**
	 * The owner renames (`title`; "" back to the automatic title) or archives/restores (`archived`) a conversation. Archiving
	 * is refused while it (or a sub-agent under it) runs, waits for an approval or has a live browser, and for the root chat.
	 * Kept in the server's own store; nothing is deleted. Every client gets the new `conversations` list.
	 */
	| {
			type: "conversation_update";
			reqId?: string;
			conversationId: string;
			title?: string;
			archived?: boolean;
			locked?: boolean;
			visibility?: ConversationVisibility;
			/** The chat's own model and thinking effort: absent leaves it, null goes back to the default. */
			model?: import("./models-protocol.ts").ModelPick | null;
			thinking?: import("./models-protocol.ts").ModelThinkingLevel | null;
	  }
	/**
	 * Owner-only, permanent: delete a chat or run with its sub-agent chats and everything kept for them (transcript, tasks,
	 * documents, browser files, saved outputs, review-queue entries). Refused ("Stop the run first") while it or a
	 * sub-agent runs, waits for an approval or has a live browser, and for Main. `allArchived: true` deletes every archived
	 * chat instead (those that cannot be deleted now are skipped and listed). The ack carries `DeleteChatsAck`; every
	 * client gets the new `conversations` list.
	 */
	| { type: "conversation_delete"; reqId?: string; conversationId?: string; allArchived?: boolean }
	| VaultSettingsClientFrame
	| HostsClientFrame // Settings → Hosts (hosts-protocol.ts)
	| AgentsClientFrame // Settings → Sub-agents and Runbooks (agents-protocol.ts)
	| ObservabilityClientFrame
	| DiagnosticsClientFrame
	| PackageClientFrame // Settings → Packages (packages-protocol.ts)
	/** Settings → Memory (memory-protocol.ts). */
	| MemoryClientFrame
	| AppletClientFrame // applets-protocol.ts
	| { type: "subscribe"; reqId?: string; conversationId: string }
	| { type: "unsubscribe"; reqId?: string; conversationId: string }
	/** A page of entries older than `beforeId` (the client's oldest item). */
	| { type: "load_earlier"; reqId?: string; conversationId: string; beforeId: string; limit?: number }
	/** An episode's window (`aroundId`: its first entry): from a little before it through `endId`, one past its last entry, and on to the closing divider. */
	| { type: "load_earlier"; reqId?: string; conversationId: string; aroundId: string; endId: string; limit?: number }
	/**
	 * `requestId` makes the submit idempotent across reconnects: the client
	 * generates it once per message and re-sends the same frame until acked.
	 */
	| { type: "submit"; reqId?: string; conversationId: string; text: string; requestId: string; mode?: "follow_up" | "steer"; attachments?: string[] }
	| { type: "abort"; reqId?: string; conversationId: string }
	| { type: "continue"; reqId?: string; conversationId: string }
	| { type: "new_conversation"; reqId?: string; title?: string; visibility?: ConversationVisibility }
	| { type: "withdraw"; reqId?: string; conversationId: string; queuedId: string }
	/** `choice`: a first-contact card's credential pick (one of `firstContact.choices[].id`). */
	| { type: "approve"; reqId?: string; approvalId: string; approvalIds?: string[]; decision: ApprovalDecision; note?: string; choice?: string }
	| { type: "grant_revoke"; reqId?: string; grantId: string }
	/** promote: becomes a trusted note / incident; discard: deleted. */
	| { type: "memory_review_action"; reqId?: string; id: string; action: "promote" | "discard" }
	| { type: "compact"; reqId?: string; conversationId: string; instructions?: string }
	| { type: "fold"; reqId?: string; conversationId: string }
	| { type: "reset"; reqId?: string; conversationId: string; handoff?: string }
	| { type: "host_trust"; reqId?: string; host: string; action: "scan" | "accept"; fingerprint?: string }
	/** The owner removes a host (forgets its host key). A host's other fields are edited with `host_save`. */
	| { type: "host_update"; reqId?: string; host: string; remove: true }
	| { type: "push_info"; reqId?: string }
	/**
	 * Unlock the vault with the owner's master password. The server uses it once (bw serve's unlock) and never stores,
	 * logs or echoes it; the ack carries no data. Clients must not keep it after sending.
	 */
	| { type: "vault_unlock"; reqId?: string; password: string }
	| { type: "vault_lock"; reqId?: string }
	| { type: "push_subscribe"; reqId?: string; subscription: PushSubscriptionJson }
	| { type: "push_unsubscribe"; reqId?: string; endpoint: string }
	| { type: "browser_stop"; reqId?: string; conversationId: string }
	/** The owner asks, from the live view, to fill a saved login of the whole vault into the page; the ack comes at once (`asked`, or why it cannot be asked); the end result is `fillResult` in the browser state. */
	| { type: "browser_fill"; reqId?: string; conversationId: string };

