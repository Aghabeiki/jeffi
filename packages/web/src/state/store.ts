/**
 * Application state and the pure reducer that applies server frames to it.
 *
 * Rules (see packages/shared/src/protocol.ts):
 * - a `snapshot` replaces the conversation's items, hasEarlier and live wholesale;
 * - `items` appends, ignoring ids already known; `earlier` prepends (with `around`: replaces, a window around a jump target);
 * - `live` replaces the whole live object;
 * - frames for a conversation other than the one subscribed are ignored.
 */
import type {
	AgentInfo,
	ApprovalRequest,
	GrantInfo,
	ReviewItem,
	ConversationSummary,
	HostInfo,
	McpConnectedService,
	McpView,
	Live,
	McpServerInfo,
	ModelsView,
	ServerFrame,
	VaultStatus,
	BrowserStatus,
	GeneralMeta,
	GeneralValues,
	SettingsSectionId as RpcSettingsSectionId,
	SettingsView,
	UnreadableSettings,
	ChatModels,
	UploadedAttachment,
} from "@jeffi/shared/protocol";
import { type AppletsAction, type AppletsState, reduceApplets } from "./applets-state.ts";
import { applyConvFrame, type ConvState, reduceConv } from "./conv-state.ts";

/** The owner-settings screens built on one settings section each (Phase 2a, and Policy of Phase 3). */
export type OwnerScreenId = "general" | "search" | "browser" | "notify" | "policy";

/** The sections of the Settings dialog (components/settings/SettingsDialog.tsx). */
export type SettingsSectionId =
	| "general" | "models" | "prompt" | "memory" | "agents" | "runbooks" | "packages" | "terminal"
	| "hosts" | "mcp" | "vault" | "applet_secrets"
	| "policy"
	| "search" | "browser" | "notify" | "observability"
	| "ha" | "household" | "voice"
	| "account" | "appearance";

export type ConnPhase = "connecting" | "connected" | "reconnecting" | "offline";

export interface ConnInfo {
	phase: ConnPhase;
	/** Consecutive failed attempts since the last `hello`. */
	attempt: number;
	nextRetryAt?: number;
	everConnected: boolean;
	/** Several sockets closed before any `hello`: the session has probably ended. */
	authSuspect: boolean;
	/** The server closed with CLOSE_UNAUTHORIZED: no (valid) session, and the client waits for the app to ask. */
	authRejected?: boolean;
}

/** A message the client has sent (or will send) but the server has not acked yet. */
export interface OutgoingMessage {
	requestId: string;
	reqId: string;
	conversationId: string;
	text: string;
	mode: "follow_up" | "steer";
	attachments?: UploadedAttachment[];
	at: number;
	/** pending: not acked yet (re-sent until it is) · sent: acked, waiting to show up in the transcript · failed: refused. */
	state: "pending" | "sent" | "failed";
	sentAt?: number;
	/** A sent message was seen in `live.queue` (so leaving the queue uncommitted means it was withdrawn). */
	queuedSeen?: boolean;
	error?: string;
	attempts: number;
}

export interface AppState {
	/** The secret Settings → Applet secrets opens on. */
	secretFocus?: string;
	conn: ConnInfo;
	agent?: AgentInfo;
	/** The default model and what a chat can pick. */
	chatModels?: ChatModels;
	hosts: HostInfo[];
	conversations: ConversationSummary[];
	rootConversationId?: string;
	currentId?: string;
	conv?: ConvState;
	/** Pending approvals in every conversation. */
	approvals: ApprovalRequest[];
	/** Standing approvals in force (`grants` frames). */
	grants: GrantInfo[];
	/** Unverified memory from unattended runs, waiting for review (`memory_review` frames). */
	review: ReviewItem[];
	outbox: OutgoingMessage[];
	/** serverTime - local Date.now(), from hello/heartbeat; add it to local time to compare with server timestamps. */
	clockOffset: number;
	/** Vault state and calls waiting for an unlock (`vault` frames); absent without a vault. */
	vault?: VaultStatus;
	/** The unlock dialog is open (footer, /vault, or a call parked on the locked vault). */
	vaultDialog?: boolean;
	/** Running browsers (`browser` frames); absent until Settings → Browser is on. */
	browser?: BrowserStatus;
	/** MCP servers and their state (`mcp` frames). */
	mcp: McpServerInfo[];
	/** Settings → Models (`models` frames); absent until the server sends it. */
	models?: ModelsView;
	/** Settings → MCP servers (`mcp_view` frames). */
	mcpView?: McpView;
	/** The signed-in person's own OAuth servers: Settings → Account → Connected services (`mcp_oauth` frames, sent to them alone). */
	mcpOAuth?: McpConnectedService[];
	/** The Settings dialog: open when set; `section` is the one shown (null: the menu, on a phone). */
	settings?: { section: SettingsSectionId | null };
	/** Settings → Hosts opened on one host (a sidebar row), if any. */
	hostsFocus?: string;
	/** Every settings section served by the generic settings RPC (`settings_view` frames), incl. instructions, sub-agents, runbooks and observability. */
	settingsViews: Partial<Record<RpcSettingsSectionId, SettingsView>>;
	/** Settings → Memory: the store's revision and counts (`memory_changed`); the screen lists entries on demand. */
	memoryInfo?: { revision: number; counts: { active: number; unverified: number; archived: number } };
	/** Where the app is among the applets, and what it read about them. */
	applets: AppletsState;
}


export function initialState(): AppState {
	return {
		conn: { phase: "connecting", attempt: 0, everConnected: false, authSuspect: false },
		hosts: [],
		conversations: [],
		approvals: [],
		grants: [],
		review: [],
		outbox: [],
		clockOffset: 0,
		mcp: [],
		settingsViews: {},
		applets: {},
	};
}


/**
 * ID of this user's primary timeline from `AppState`, or `undefined` when none is known.
 * Prefer `rootConversationId` (`Main` for an admin, `Home` for a member) when present and not `isPrimary: false`,
 * so a member's `Home` (`isPrimary: true` in an admin's list) never takes the admin's pinned slot, `/fold`, or minimap.
 */
export function primaryConvId(s: Pick<AppState, "conversations" | "rootConversationId">): string | undefined {
	if (s.rootConversationId !== undefined) {
		const root = s.conversations.find((c) => c.id === s.rootConversationId);
		if (root !== undefined && root.isPrimary !== false) return root.id;
	}
	const flagged = s.conversations.find((c) => c.isPrimary === true);
	if (flagged !== undefined) return flagged.id;
	if (s.rootConversationId === undefined) return undefined;
	const root = s.conversations.find((c) => c.id === s.rootConversationId);
	if (root?.isPrimary === false) return undefined;
	return s.rootConversationId;
}

/**
 * What the signed-in person may do to a run, as the server enforces it (`assertRunIsTheirs`): stop it when they started it or
 * are an admin; steer it, queue a follow-up, withdraw one or retry it (`steer`) only when they started it. `runOwner` is
 * `Live.runOwner` (the server never sends another person's id); unknown: allowed, the server still decides.
 */
export function runAccess(runOwner: Live["runOwner"], role: string | undefined): { stop: boolean; steer: boolean } {
	const theirs = runOwner !== "other";
	return { stop: theirs || role === "admin", steer: theirs };
}

/**
 * The status line of a run that waits for an approval. The server sends each person only their own cards, so a run that
 * waits with none of them is waiting for someone else: no keys to press, and no "your".
 */
export function approvalWait(approvals: Live["approvals"]): { text: string; answerable: boolean } {
	return approvals.length > 0 ? { text: "Waiting for your approval", answerable: true } : { text: "Waiting for someone else's approval", answerable: false };
}

/** Whether the currently open conversation in `AppState` is the user's primary timeline. */
export function isCurrentPrimary(s: Pick<AppState, "currentId" | "conversations" | "rootConversationId">): boolean {
	return s.currentId !== undefined && s.currentId === primaryConvId(s);
}

export type Action =
	| { type: "frame"; frame: ServerFrame }
	| { type: "conn"; conn: ConnInfo }
	| { type: "select"; conversationId: string }
	| { type: "earlier_requested"; ticket?: number }
	| { type: "earlier_failed"; conversationId: string; ticket: number }
	/** Scroll the open list to an already-loaded item (undefined: forget a pending jump). */
	| { type: "jump"; itemId: string | undefined }
	/** Request an `aroundId` episode window correlated by `seq`. */
	| { type: "around_requested"; conversationId: string; itemId: string; seq: number }
	| { type: "around_failed"; conversationId: string; seq: number }
	| { type: "restick" }
	| { type: "drop_paged_window" }
	| { type: "reveal_approval" }
	| { type: "outbox"; outbox: OutgoingMessage[] }
	| { type: "vault_dialog"; open: boolean }
	| { type: "settings_open"; section: SettingsSectionId | null; focus?: string }
	| { type: "settings_close" }
	| { type: "applets"; action: AppletsAction };

export function reduce(state: AppState, action: Action): AppState {
	switch (action.type) {
		case "conn":
			return { ...state, conn: action.conn };
		case "outbox":
			return { ...state, outbox: action.outbox };
		case "settings_open": {
			const focus = action.section === "hosts" ? action.focus : undefined;
			const secret = action.section === "applet_secrets" ? action.focus : undefined;
			if (state.settings?.section === action.section && state.hostsFocus === focus && state.secretFocus === secret) return state;
			return { ...state, settings: { section: action.section }, hostsFocus: focus, secretFocus: secret };
		}
		case "applets": {
			const applets = reduceApplets(state.applets, action.action);
			return applets === state.applets ? state : { ...state, applets };
		}
		case "settings_close":
			return state.settings === undefined ? state : { ...state, settings: undefined, hostsFocus: undefined };
		case "vault_dialog":
			return (state.vaultDialog ?? false) === action.open ? state : { ...state, vaultDialog: action.open };
		case "select":
		case "earlier_requested":
		case "earlier_failed":
		case "jump":
		case "around_requested":
		case "around_failed":
		case "restick":
		case "drop_paged_window":
		case "reveal_approval":
			return reduceConv(state, action);
		case "frame":
			return applyFrame(state, action.frame);
	}
}

/** Offset from a server timestamp; jitter under 250 ms is ignored so the state stays stable. */
function offsetFrom(state: AppState, serverTime: unknown, now: number): number {
	if (typeof serverTime !== "number" || !Number.isFinite(serverTime)) return state.clockOffset;
	const offset = Math.round(serverTime - now);
	return Math.abs(offset - state.clockOffset) < 250 ? state.clockOffset : offset;
}

export function applyFrame(state: AppState, frame: ServerFrame, now: number = Date.now()): AppState {
	switch (frame.type) {
		case "heartbeat": {
			const clockOffset = offsetFrom(state, frame.serverTime, now);
			return clockOffset === state.clockOffset ? state : { ...state, clockOffset };
		}
		case "hello":
			return {
				...state,
				clockOffset: offsetFrom(state, frame.serverTime, now),
				agent: frame.agent,
				hosts: frame.hosts,
				conversations: frame.conversations,
				rootConversationId: frame.rootConversationId,
				mcpOAuth: undefined,
				mcpView: undefined,
				// Its list of unreadable settings may be from before a restart: the server sends it again when there are any.
				settingsViews: unreadableSettings(state).length === 0 ? state.settingsViews : { ...state.settingsViews, general: undefined },
			};
		case "hosts":
			return { ...state, hosts: frame.hosts };
		case "mcp":
			return { ...state, mcp: frame.servers };
		case "conversations":
			return { ...state, conversations: frame.conversations };
		case "approvals":
			return { ...state, approvals: frame.approvals };
		case "grants":
			return { ...state, grants: frame.grants };
		case "memory_review":
			return { ...state, review: frame.items };
		case "browser":
			return { ...state, browser: frame.browser };
		case "vault":
			return { ...state, vault: frame.vault, ...(state.agent ? { agent: { ...state.agent, vault: frame.vault.state } } : {}) };
		case "mcp_view":
			return { ...state, mcpView: frame.view };
		case "mcp_oauth":
			return { ...state, mcpOAuth: frame.services };
		case "settings_view": {
			// Revisions only grow; an older view arriving late (ack vs broadcast) is dropped.
			const prev = state.settingsViews[frame.view.section];
			if (prev && frame.view.revision < prev.revision) return state;
			const settingsViews = { ...state.settingsViews, [frame.view.section]: frame.view };
			if (frame.view.section === "general" && state.agent) return { ...state, settingsViews, agent: { ...state.agent, name: (frame.view.values as unknown as GeneralValues).name } };
			return { ...state, settingsViews };
		}
		case "memory_changed":
			return state.memoryInfo && frame.revision < state.memoryInfo.revision ? state : { ...state, memoryInfo: { revision: frame.revision, counts: frame.counts } };
		case "models":
			// Revisions only grow; an older view arriving late (ack vs broadcast) is dropped.
			if (state.models && frame.models.revision < state.models.revision) return state;
			return { ...state, models: frame.models };
		case "chat_models":
			return { ...state, chatModels: frame.chatModels, ...(state.agent ? { agent: { ...state.agent, modelReady: frame.chatModels.default.ready } } : {}) };
		case "ack":
			return state; // handled by the client (outbox, request promises)
		case "snapshot":
		case "episodes":
		case "items":
		case "earlier":
		case "live":
			return applyConvFrame(state, frame);
	}
	return state; // a frame type this build does not know (a newer server): ignore it, never lose the state
}

/** Approvals pending in a conversation: its live list merged with the global list, oldest first. */
export function approvalsFor(conv: ConvState | undefined, global: readonly ApprovalRequest[], conversationId: string | undefined): ApprovalRequest[] {
	if (!conversationId) return [];
	const fromLive = conv?.id === conversationId ? conv.live.approvals : [];
	const byId = new Map<string, ApprovalRequest>();
	for (const a of [...fromLive, ...global.filter((g) => g.conversationId === conversationId)]) if (!byId.has(a.id)) byId.set(a.id, a);
	return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * The approvals no open screen shows: the chat shows its own conversation's, so only the others are off screen. With no
 * chat on screen (`shownId` absent) every one is, also those only the hidden chat's live list holds.
 */
export function approvalsOffScreen(global: readonly ApprovalRequest[], shownId: string | null | undefined, hidden?: ConvState): ApprovalRequest[] {
	if (shownId) return global.filter((a) => a.conversationId !== shownId);
	const known = new Set(global.map((a) => a.id));
	return [...(hidden?.live.approvals.filter((a) => !known.has(a.id)) ?? []), ...global];
}

export class Store {
	private state: AppState = initialState();
	private readonly listeners = new Set<() => void>();

	get = (): AppState => this.state;

	subscribe = (fn: () => void): (() => void) => {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	};

	dispatch(action: Action): void {
		const next = reduce(this.state, action);
		if (next === this.state) return;
		this.state = next;
		for (const fn of this.listeners) fn();
	}
}

const NONE: UnreadableSettings[] = [];

/** The saved settings the server cannot read (admins only; `GeneralMeta`). */
export function unreadableSettings(state: AppState): UnreadableSettings[] {
	return (state.settingsViews.general?.meta as unknown as GeneralMeta | undefined)?.unreadable ?? NONE;
}
