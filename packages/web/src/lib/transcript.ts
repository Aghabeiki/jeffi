/**
 * Turns committed items + the live object into display rows.
 *
 * One tool call can show up in three places: `live.streaming.toolCalls` (the
 * model is still writing it), `live.tools` (running / parked), and a committed
 * `tool_result`. Precedence is committed > live > streaming, and each callId
 * is rendered exactly once, under the assistant message that made it.
 */
import type {
	ApprovalRequest,
	AssistantItem,
	EpisodeCategory,
	EpisodeFoldItem,
	EpisodeLandmark,
	Item,
	Live,
	LiveToolCall,
	NoticeItem,
	ToolCall,
	ToolResultItem,
	UserItem,
} from "@jeffi/shared/protocol";
import type { OutgoingMessage } from "../state/store.ts";

export type ToolPhase = "streaming" | "pending" | "running" | "sleeping" | "done";

export interface ToolRow {
	kind: "tool";
	key: string;
	call: ToolCall;
	host?: string;
	result?: ToolResultItem;
	live?: LiveToolCall;
	approval?: ApprovalRequest;
	phase: ToolPhase;
	/** Nesting depth for calls made by another call (code mode, subagents). */
	depth: number;
	/** Id of the item this row belongs to (for scroll anchoring). */
	itemId?: string;
	/** On the first call of a group of parked calls that share one approval card: all of them. */
	batch?: readonly ApprovalRequest[];
	/** On the other calls of that group: the lead's approval id (they show a one-line note instead of a prompt). */
	batchedUnder?: string;
}

/** A call the owner can answer together with others: a standing approval is offered, and it is not a first contact, a per-use vault secret or a destructive call. */
export function isBatchableApproval(a: ApprovalRequest): boolean {
	return a.grant !== undefined && !a.firstContact && a.vault?.perUse !== true && a.verdict.class !== "destructive";
}

/** What one standing approval would cover: a browser origin, an MCP server, a host, or the tool itself. */
export function approvalScopeKey(a: ApprovalRequest): string {
	// Each runbook is read on its own card: no batch folds it away or approves it with another.
	if (a.tool === "runbook_save") return `call:${a.id}`;
	if (a.browser?.origin) return `browser:${a.browser.origin}`;
	const server = /^mcp__(.+?)__/.exec(a.tool)?.[1];
	if (server) return `mcp:${server}`;
	return a.host ? `host:${a.host}` : `tool:${a.tool}`;
}

export type Row =
	| { kind: "user"; key: string; item: UserItem; itemId: string }
	| { kind: "assistant"; key: string; item: AssistantItem; itemId: string }
	| { kind: "notice"; key: string; item: NoticeItem; itemId: string }
	| { kind: "episode"; key: string; item: EpisodeFoldItem; itemId: string }
	| ToolRow
	| { kind: "streaming"; key: string; text: string; thinking?: string }
	| { kind: "outgoing"; key: string; msg: OutgoingMessage }
	| { kind: "approval"; key: string; approval: ApprovalRequest; batch?: readonly ApprovalRequest[] }
	| { kind: "failure"; key: string; failure: NonNullable<Live["failure"]> }
	| { kind: "summary_failed"; key: string };

export function buildRows(
	items: readonly Item[],
	live: Live | undefined,
	approvals: readonly ApprovalRequest[],
	outbox: readonly OutgoingMessage[],
): Row[] {
	let rows: Row[] = [];
	const results = new Map<string, ToolResultItem>();
	for (const it of items) if (it.type === "tool_result") results.set(it.callId, it);

	const liveTools = new Map<string, LiveToolCall>();
	for (const t of live?.tools ?? []) liveTools.set(t.callId, t);
	const approvalByCall = new Map<string, ApprovalRequest>();
	for (const a of approvals) approvalByCall.set(a.callId, a);

	const rendered = new Set<string>();

	const toolRow = (call: ToolCall, itemId: string | undefined, fromStreaming: boolean): ToolRow => {
		const result = results.get(call.callId);
		const lt = result ? undefined : liveTools.get(call.callId);
		const approval = result ? undefined : approvalByCall.get(call.callId);
		let phase: ToolPhase;
		if (result) phase = "done";
		else if (lt) phase = lt.state;
		else phase = fromStreaming ? "streaming" : "pending";
		if (approval && !result) phase = "sleeping";
		rendered.add(call.callId);
		return {
			kind: "tool",
			key: `tool:${call.callId}`,
			call: lt ? { callId: lt.callId, name: lt.name, arguments: lt.arguments } : call,
			host: result?.host ?? lt?.host ?? approval?.host,
			result,
			live: lt,
			approval,
			phase,
			depth: lt?.parentCallId ? 1 : 0,
			itemId,
		};
	};

	for (const it of items) {
		switch (it.type) {
			case "user":
				rows.push({ kind: "user", key: it.id, item: it, itemId: it.id });
				break;
			case "notice":
				rows.push({ kind: "notice", key: it.id, item: it, itemId: it.id });
				break;
			case "episode":
				rows.push({ kind: "episode", key: `ep:${it.id}`, item: it, itemId: it.id });
				break;
			case "assistant":
				if (it.text.trim() || it.thinking?.trim() || it.stop || it.errorText || it.toolCalls.length === 0) {
					rows.push({ kind: "assistant", key: it.id, item: it, itemId: it.id });
				}
				for (const call of it.toolCalls) {
					if (rendered.has(call.callId)) continue;
					rows.push(toolRow(call, it.id, false));
				}
				break;
			case "tool_result":
				if (!rendered.has(it.callId)) {
					// A result whose call we never saw (e.g. it is before the loaded window).
					rows.push(toolRow({ callId: it.callId, name: it.name, arguments: it.arguments }, it.id, false));
				}
				break;
		}
	}

	if (live) {
		const s = live.streaming;
		// A live frame can trail the items frame that committed the same answer: never show it twice.
		const last = items[items.length - 1];
		const committed = last?.type === "assistant" && !!s?.text && last.text === s.text;
		if (s && (s.text || s.thinking) && !committed) {
			rows.push({ kind: "streaming", key: "live:streaming", text: s.text, thinking: s.thinking });
		}
		// Live tools first (they are real), then calls the model is still writing.
		const ordered = [...live.tools].sort((a, b) => a.startedAt - b.startedAt);
		for (const t of ordered) {
			if (rendered.has(t.callId)) continue;
			rows.push(toolRow({ callId: t.callId, name: t.name, arguments: t.arguments }, undefined, false));
		}
		for (const call of s?.toolCalls ?? []) {
			if (rendered.has(call.callId)) continue;
			rows.push(toolRow(call, undefined, true));
		}
	}

	// Approvals whose call is not on screen still need a prompt.
	for (const a of approvals) {
		if (!rendered.has(a.callId)) rows.push({ kind: "approval", key: `approval:${a.id}`, approval: a });
	}

	rows = groupApprovals(rows);

	// Optimistic messages, until the transcript (or the queue) shows the real one with the same requestId.
	const shown = new Set<string>();
	for (const it of items) if (it.type === "user" && it.requestId) shown.add(it.requestId);
	for (const q of live?.queue ?? []) if (q.requestId) shown.add(q.requestId);
	for (const msg of outbox) if (!shown.has(msg.requestId)) rows.push({ kind: "outgoing", key: `out:${msg.requestId}`, msg });

	if (live?.summaryFailed) rows.push({ kind: "summary_failed", key: "live:summary-failed" });

	if (live?.failure && live.status !== "running") {
		// The failed answer above already shows the provider's error text; do not repeat it.
		const lastItem = items[items.length - 1];
		const shown = lastItem?.type === "assistant" && !!lastItem.errorText && lastItem.errorText.trim() === live.failure.detail?.trim();
		rows.push({ kind: "failure", key: "live:failure", failure: shown ? { ...live.failure, detail: undefined } : live.failure });
	}
	return rows;
}

/**
 * Index of the first row that shows item `id` (or -1). A tool result has no row of its own once its call is loaded: it
 * merges into the call's row, so that row also counts as showing the result's item.
 */
/** The zero-row pager's memory: which conversation, and how many empty pages it had when last looked at. */
export interface EmptyPagerMark {
	id: string | undefined;
	count: number;
}

/**
 * Whether to ask for the next older page: a page of the SAME conversation brought items but no visible row, and the
 * connection is up. A switch to another conversation only resets the mark; while offline the mark stays, so the page
 * is asked for once on reconnect instead of being lost.
 */
export function emptyPagerStep(mark: EmptyPagerMark, id: string | undefined, count: number, connected: boolean): { mark: EmptyPagerMark; loadEarlier: boolean } {
	if (mark.id !== id) return { mark: { id, count }, loadEarlier: false };
	if (!connected) return { mark, loadEarlier: false };
	return { mark: { id, count }, loadEarlier: count > mark.count };
}

export function rowIndexOfItem(rows: readonly Row[], id: string | undefined): number {
	if (!id) return -1;
	return rows.findIndex((r) => ("itemId" in r && r.itemId === id) || (r.kind === "tool" && r.result?.id === id));
}

/** Index of the row that shows approval `id` (its own card, a parked tool call's, or a batch card it belongs to), or -1. */
export function rowIndexOfApproval(rows: readonly Row[], id: string | undefined): number {
	if (!id) return -1;
	return rows.findIndex((r) => (r.kind === "approval" || r.kind === "tool") && (r.approval?.id === id || r.batch?.some((a) => a.id === id) === true));
}

/** Virtuoso's `firstItemIndex` of a freshly mounted list; each prepend lowers it by the rows it adds (`ConvState.prependedRows`). */
export const FIRST_ITEM_INDEX = 1_000_000;

/** Rows `items` render once committed (no live, approval or outgoing rows: those sit below the items). */
export function committedRowCount(items: readonly Item[]): number {
	return buildRows(items, undefined, [], []).length;
}

/**
 * Whether the transcript shows the list (rows) instead of the loading skeleton or the "can't reach" notice. A conversation
 * that has not loaded yet still shows what the person just typed: the outbox holds it and sends it on (re)connect, and
 * hiding it would make a message sent while the daemon is down look lost.
 */
/** The welcome panel replaces the list only for a conversation that really has nothing: an empty loaded page with older entries still behind it shows the "earlier" edge instead. */
export function showsWelcome(rowCount: number, detached: boolean, hasEarlier: boolean): boolean {
	return rowCount === 0 && !detached && !hasEarlier;
}

export function transcriptShowsList(conv: { loaded: boolean } | undefined, outbox: readonly OutgoingMessage[]): boolean {
	return conv !== undefined && (conv.loaded || outbox.length > 0);
}

// ------------------------------------------------------------------ episodes (inline dividers and the minimap)

export const EPISODE_LABELS: Record<EpisodeCategory, string> = { diagnosis: "Diagnosis", change: "Change", setup: "Setup", decision: "Decision", personal: "Personal", routine: "Routine" };

/** `Dec 15`, in the reader's locale. */
export function episodeDate(at: number): string {
	return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/**
 * Where each tick sits on a minimap track `height` px tall, top to bottom, for episodes sorted oldest first: half by rank
 * (an even spread), half by time (gaps read as gaps), then pushed apart to at least `minGap` px (less only when the track
 * cannot fit them all) so clustered milestones never share a pixel.
 */
export function episodeTicks(ats: readonly number[], height: number, minGap = 8): number[] {
	const n = ats.length;
	if (n === 0 || height <= 0) return ats.map(() => 0);
	if (n === 1) return [height / 2];
	const lo = ats[0]!;
	const span = ats[n - 1]! - lo;
	const y = ats.map((at, i) => (0.5 * (i / (n - 1)) + 0.5 * (span > 0 ? Math.min(1, Math.max(0, (at - lo) / span)) : i / (n - 1))) * height);
	const gap = Math.min(minGap, height / (n - 1));
	for (let i = 1; i < n; i++) y[i] = Math.max(y[i]!, y[i - 1]! + gap);
	y[n - 1] = Math.min(y[n - 1]!, height);
	for (let i = n - 2; i >= 0; i--) y[i] = Math.min(y[i]!, y[i + 1]! - gap);
	return y;
}

/** Index of the tick nearest to `y` (-1 without ticks). */
export function nearestTick(tops: readonly number[], y: number): number {
	let best = -1;
	for (let i = 0; i < tops.length; i++) if (best < 0 || Math.abs(tops[i]! - y) < Math.abs(tops[best]! - y)) best = i;
	return best;
}

/** The numeric entry ids the rows `start..end` (inclusive, row indexes) show; null when none is numeric. */
export function visibleEntryRange(rows: readonly Row[], start: number, end: number): { lo: number; hi: number } | null {
	let lo = Number.POSITIVE_INFINITY;
	let hi = Number.NEGATIVE_INFINITY;
	for (let i = Math.max(0, start); i <= Math.min(rows.length - 1, end); i++) {
		const r = rows[i]!;
		const n = "itemId" in r && r.itemId !== undefined ? Number(r.itemId) : Number.NaN;
		if (!Number.isFinite(n)) continue;
		lo = Math.min(lo, n);
		hi = Math.max(hi, n);
	}
	return lo <= hi ? { lo, hi } : null;
}

/** Ids of the episodes the visible entry range overlaps, else the one nearest to it. */
export function activeEpisodes(episodes: readonly EpisodeLandmark[], visible: { lo: number; hi: number } | null): Set<string> {
	if (!visible || episodes.length === 0) return new Set();
	const within = episodes.filter((e) => e.firstEntryId <= visible.hi && e.lastEntryId >= visible.lo);
	if (within.length > 0) return new Set(within.map((e) => e.id));
	const dist = (e: EpisodeLandmark) => (e.lastEntryId < visible.lo ? visible.lo - e.lastEntryId : e.firstEntryId - visible.hi);
	return new Set([episodes.reduce((a, b) => (dist(b) < dist(a) ? b : a)).id]);
}

/** Parked calls that one standing approval would cover share one card (on the first call); the others become one-line notes. */
function groupApprovals(rows: Row[]): Row[] {
	const groups = new Map<string, Row[]>();
	for (const r of rows) {
		const a = r.kind === "tool" ? (r.phase === "sleeping" ? r.approval : undefined) : r.kind === "approval" ? r.approval : undefined;
		if (!a || !isBatchableApproval(a)) continue;
		const key = approvalScopeKey(a);
		groups.set(key, [...(groups.get(key) ?? []), r]);
	}
	const dropped = new Set<Row>();
	for (const members of groups.values()) {
		if (members.length < 2) continue;
		const approvals = members.map((m) => (m.kind === "tool" ? m.approval! : (m as Extract<Row, { kind: "approval" }>).approval));
		const [first, ...rest] = members;
		(first as { batch?: readonly ApprovalRequest[] }).batch = approvals;
		for (const m of rest) {
			if (m.kind === "tool") m.batchedUnder = approvals[0]!.id;
			else dropped.add(m);
		}
	}
	return dropped.size === 0 ? rows : rows.filter((r) => !dropped.has(r));
}
