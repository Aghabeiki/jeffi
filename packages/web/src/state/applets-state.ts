/**
 * Where the applets are in the app, and what was last read about them. `page` set: the main pane shows the applets
 * instead of the chat. Which answer is the newest is decided by `applets-rpc.ts`; this only keeps what it is handed,
 * and turns away what belongs to another applet or run than the open one.
 */
import type { UploadedAttachment } from "@jeffi/shared/protocol";
import type { AppletDetail, AppletRunSummary, AppletRunView, AppletSecretView, AppletSummary, AppletVersion, MemberApplet, RemovedApplet } from "@jeffi/shared/protocol";

export type AppletTab = "overview" | "runs" | "code" | "settings";

/** `tab`: the applet page's; on a run's page it is where "back" leads. `at`: the field the page opens on. */
export type AppletPage = { kind: "list" } | { kind: "applet"; id: number; tab?: AppletTab; at?: "limit" } | { kind: "run"; id: number; runId: number; tab?: AppletTab };

/** One level up: run, applet, list, then the chat (undefined). */
export function pageAbove(page: AppletPage): AppletPage | undefined {
	if (page.kind === "run") return { kind: "applet", id: page.id, tab: page.tab };
	return page.kind === "applet" ? { kind: "list" } : undefined;
}

export type ListedApplet = AppletSummary | MemberApplet;

export const isAdminDetail = (detail: AppletDetail | MemberApplet): detail is AppletDetail => "versions" in detail;

/** The record of a person's follow-up names only the follow-up: it has no `data` (server `state-store.ts`). */
export function isPersonalFollowUp({ trigger }: Pick<AppletRunSummary, "trigger">): boolean {
	const data = trigger.data;
	return trigger.kind === "follow_up" && !(data !== null && typeof data === "object" && !Array.isArray(data) && "data" in data);
}

/** The newest run that says something about `run`. */
export const lastRunOf = <T extends Pick<AppletRunSummary, "trigger">>(runs: readonly T[]): T | undefined => runs.find((run) => !isPersonalFollowUp(run));

/** The newest run that says something about `run` and has ended: its calls are all there. */
export const lastEndedRunOf = <T extends Pick<AppletRunSummary, "trigger" | "finishedAt">>(runs: readonly T[]): T | undefined => lastRunOf(runs.filter((run) => run.finishedAt !== undefined));

/** The newest first, without gaps between the newest and the oldest. */
export interface RunList {
	runs: AppletRunSummary[];
	more: boolean;
}

/** Why the last thing asked of an applet did not happen, in the server's words. */
export interface AppletNotice {
	text: string;
	/** Set when a start was refused while a run went or waited: the version that can be started after it. */
	after?: number;
}

export interface OpenApplet {
	id: number;
	detail?: AppletDetail | MemberApplet;
	error?: string;
	runs?: RunList;
	runsError?: string;
	olderLoading?: boolean;
	/** The one run that is read in full: the run page's, or the overview's last run. */
	run?: { runId: number; view?: AppletRunView; error?: string };
	notice?: AppletNotice;
	/** A version switch was asked for while runs waited: they were dropped. */
	droppedWaiting?: boolean;
}

/** Settings → Applet secrets: names and whether they are set, never a value. */
export interface AppletSecrets {
	/** Absent until the first answer. */
	list?: AppletSecretView[];
	error?: string;
	/** The names something was asked of and not yet answered. */
	busy?: string[];
}

/** The admin's "Recently removed". */
export interface RemovedApplets {
	/** Absent until the first answer. */
	list?: RemovedApplet[];
	error?: string;
}

/** An applet a draft card or the review sheet shows, wherever the app is. `seq`: of the read that brought it. */
export interface WatchedApplet {
	seq: number;
	detail?: AppletDetail;
	gone?: boolean;
	/** The last read failed: what was read before stays. */
	error?: string;
}

/** The server's words for a draft that is not the one that was read (server `service.ts`). */
export const DRAFT_CHANGED = "The agent changed this draft while you were reading it. Read the new one.";

export const draftOf = (detail: Pick<AppletDetail, "versions">): AppletVersion | undefined => detail.versions.find((v) => v.approvedAt === undefined);

/** What a draft is compared with: the active version, else the newest approved one. Undefined: there is none. */
export function compareBase(detail: Pick<AppletDetail, "versions" | "activeVersion">): AppletVersion | undefined {
	const approved = detail.versions.filter((v) => v.approvedAt !== undefined);
	return approved.find((v) => v.version === detail.activeVersion) ?? approved.sort((a, b) => b.version - a.version)[0];
}

/** What the review sheet shows: it changes only with a bar that says so. */
export interface ReviewedDraft {
	version: AppletVersion;
	base?: AppletVersion;
	slug: string;
}

export interface Review {
	id: number;
	shown?: ReviewedDraft;
	/** Why the draft on screen is another one now, or why it was not approved. */
	bar?: string;
	/** Grows each time the sheet has to go back to its top. */
	top: number;
	error?: string;
	/** There is nothing left to approve. */
	over?: "gone" | "decided";
}

/** The sheet after the applet was read again. A draft that is not the one on screen is shown under the bar, never silently. */
export function reviewAfter(review: Review, watched: WatchedApplet): Review {
	if (watched.gone) return { ...review, over: "gone" };
	const { detail } = watched;
	if (!detail) return watched.error === undefined || review.shown ? review : { ...review, error: watched.error };
	const draft = draftOf(detail);
	if (!draft) return { ...review, over: "decided" };
	const read = review.shown?.version;
	if (read && read.revision === draft.revision && read.hash === draft.hash) return { ...review, over: undefined };
	const shown = { version: draft, base: compareBase(detail), slug: detail.slug };
	const changed = read ? { bar: DRAFT_CHANGED, top: review.top + 1 } : {};
	return { ...review, ...changed, shown, over: undefined, error: undefined };
}

export interface AppletsState {
	secrets?: AppletSecrets;
	removed?: RemovedApplets;
	/** By applet. */
	watched?: Record<number, WatchedApplet>;
	review?: Review;
	page?: AppletPage;
	/** Absent until the first answer. */
	list?: ListedApplet[];
	listError?: string;
	/** The applet of the open page. */
	open?: OpenApplet;
	/** The applets something was asked of and not yet answered. */
	busy?: number[];
	/** A prompt for the composer of one chat: filled in, never sent. */
	/** `attachments`: files the server already holds for that chat (a rewound message's). */
	prefill?: { conversationId: string; text: string; attachments?: (UploadedAttachment & { preview?: string })[] };
	/** A version that waited for a run was not started; `n` makes each one new. */
	switchFailed?: { n: number; text: string };
}

export type AppletsAction =
	| { type: "watched"; id: number; watched: WatchedApplet }
	| { type: "watch_failed"; id: number; error: string }
	| { type: "review"; id: number | undefined }
	| { type: "review_refused"; id: number; error: string | undefined }
	| { type: "removed"; list: RemovedApplet[] }
	| { type: "removed_failed"; error: string }
	/** It was brought back or deleted for good. */
	| { type: "removed_gone"; id: number }
	| { type: "secrets"; list: AppletSecretView[] }
	| { type: "secrets_failed"; error: string | undefined }
	| { type: "secret_busy"; name: string; busy: boolean }
	| { type: "page"; page: AppletPage | undefined }
	| { type: "list"; list: ListedApplet[] }
	| { type: "list_failed"; error: string }
	| { type: "list_retry" }
	| { type: "detail"; id: number; detail: AppletDetail | MemberApplet }
	| { type: "detail_failed"; id: number; error: string }
	| { type: "detail_retry" }
	/** Every run from the newest down to `floor`, the oldest that was there when they were asked for. */
	| { type: "runs"; id: number; runs: RunList; floor?: number }
	| { type: "runs_older"; id: number; before: number; runs: RunList }
	| { type: "runs_loading"; id: number }
	| { type: "runs_failed"; id: number; error: string }
	| { type: "run_wanted"; id: number; runId: number }
	| { type: "run"; id: number; view: AppletRunView }
	| { type: "run_failed"; id: number; runId: number; error: string }
	| { type: "busy"; id: number; busy: boolean }
	| { type: "notice"; id: number; notice: AppletNotice | undefined }
	| { type: "dropped_waiting"; id: number }
	| { type: "prefill"; prefill: AppletsState["prefill"] }
	| { type: "switch_failed"; text: string };

/** Change the open applet, unless another one is open by now. */
function inOpen(state: AppletsState, id: number, change: (open: OpenApplet) => OpenApplet): AppletsState {
	if (state.open?.id !== id) return state;
	const open = change(state.open);
	return open === state.open ? state : { ...state, open };
}

/** A refusal because a run went, and a switch that waited for it, are over once the applet says so: they never come back. */
function settled(open: OpenApplet): OpenApplet {
	const { detail, notice } = open;
	if (!detail || !isAdminDetail(detail)) return open;
	const idle = !detail.running && detail.waiting === 0;
	return {
		...open,
		...(notice?.after !== undefined && idle ? { notice: undefined } : {}),
		...(open.droppedWaiting && detail.nextVersion === undefined ? { droppedWaiting: false } : {}),
	};
}

/** `fresh` holds everything from the newest down to `floor`; what an older page added below that meanwhile stays. */
function mergeNewest(kept: RunList | undefined, fresh: RunList, floor: number | undefined): RunList {
	const below = floor === undefined ? [] : (kept?.runs.filter((r) => r.id < floor) ?? []);
	return below.length ? { runs: [...fresh.runs, ...below], more: kept!.more } : fresh;
}

export function reduceApplets(state: AppletsState, action: AppletsAction): AppletsState {
	switch (action.type) {
		case "watched": {
			const review = state.review?.id === action.id ? reviewAfter(state.review, action.watched) : state.review;
			return { ...state, watched: { ...state.watched, [action.id]: action.watched }, review };
		}
		case "watch_failed": {
			// The read number stays: what was read before is no newer for this.
			const watched = { seq: 0, ...state.watched?.[action.id], error: action.error };
			const review = state.review?.id === action.id ? reviewAfter(state.review, watched) : state.review;
			return { ...state, watched: { ...state.watched, [action.id]: watched }, review };
		}
		case "review": {
			if (action.id === undefined) return { ...state, review: undefined };
			const opened: Review = { id: action.id, top: 0 };
			// What is known opens at once; a failure that is older than the sheet does not.
			const known = state.watched?.[action.id];
			return { ...state, review: known?.detail ? reviewAfter(opened, { ...known, error: undefined }) : opened };
		}
		case "review_refused": {
			const review = state.review;
			if (review?.id !== action.id) return state;
			if (action.error !== DRAFT_CHANGED) return { ...state, review: { ...review, error: action.error } };
			return review.bar === DRAFT_CHANGED ? state : { ...state, review: { ...review, bar: DRAFT_CHANGED, top: review.top + 1 } };
		}
		case "removed":
			return { ...state, removed: { list: action.list } };
		case "removed_failed":
			return { ...state, removed: { ...state.removed, error: action.error } };
		case "removed_gone":
			return { ...state, removed: { list: state.removed?.list?.filter((a) => a.id !== action.id) } };
		case "secrets":
			return { ...state, secrets: { ...state.secrets, list: action.list, error: undefined } };
		case "secrets_failed":
			return { ...state, secrets: { ...state.secrets, error: action.error } };
		case "secret_busy": {
			const others = (state.secrets?.busy ?? []).filter((name) => name !== action.name);
			return { ...state, secrets: { ...state.secrets, busy: action.busy ? [...others, action.name] : others } };
		}
		case "page": {
			const page = action.page;
			const id = page && page.kind !== "list" ? page.id : undefined;
			const open = id === undefined ? undefined : state.open?.id === id ? state.open : { id };
			return { ...state, page, open };
		}
		case "list":
			return { ...state, list: action.list, listError: undefined };
		// What was read before stays on screen beside the error.
		case "list_failed":
			return { ...state, listError: action.error };
		case "list_retry":
			return { ...state, listError: undefined };
		case "detail":
			return inOpen(state, action.id, (open) => settled({ ...open, detail: action.detail, error: undefined }));
		case "detail_failed":
			return inOpen(state, action.id, (open) => ({ ...open, error: action.error }));
		case "detail_retry":
			return state.open ? { ...state, open: { ...state.open, error: undefined, runsError: undefined, run: state.open.run?.error === undefined ? state.open.run : undefined } } : state;
		case "runs":
			return inOpen(state, action.id, (open) => ({ ...open, runs: mergeNewest(open.runs, action.runs, action.floor), runsError: undefined }));
		case "runs_older":
			return inOpen(state, action.id, (open) => {
				// Only the page that continues what is there.
				if (open.runs?.runs.at(-1)?.id !== action.before) return { ...open, olderLoading: false };
				return { ...open, olderLoading: false, runsError: undefined, runs: { runs: [...open.runs.runs, ...action.runs.runs], more: action.runs.more } };
			});
		case "runs_loading":
			return inOpen(state, action.id, (open) => ({ ...open, olderLoading: true, runsError: undefined }));
		case "runs_failed":
			return inOpen(state, action.id, (open) => ({ ...open, olderLoading: false, runsError: action.error }));
		case "run_wanted":
			return inOpen(state, action.id, (open) => (open.run?.runId === action.runId ? open : { ...open, run: { runId: action.runId } }));
		case "run":
			return inOpen(state, action.id, (open) => {
				if (open.run?.runId !== action.view.id) return open;
				// A late answer from while it still went never replaces how it ended.
				if (open.run.view?.finishedAt !== undefined && action.view.finishedAt === undefined) return open;
				return { ...open, run: { runId: action.view.id, view: action.view } };
			});
		case "run_failed":
			return inOpen(state, action.id, (open) => (open.run?.runId === action.runId ? { ...open, run: { ...open.run, error: action.error } } : open));
		case "busy": {
			const others = (state.busy ?? []).filter((id) => id !== action.id);
			return { ...state, busy: action.busy ? [...others, action.id] : others };
		}
		case "notice":
			return inOpen(state, action.id, (open) => ({ ...open, notice: action.notice, droppedWaiting: false }));
		case "dropped_waiting":
			return inOpen(state, action.id, (open) => ({ ...open, droppedWaiting: true }));
		case "prefill":
			return { ...state, prefill: action.prefill };
		case "switch_failed":
			return { ...state, switchFailed: { n: (state.switchFailed?.n ?? 0) + 1, text: action.text } };
	}
}
