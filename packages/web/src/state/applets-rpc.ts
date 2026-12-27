/**
 * What the app asks about applets, and where it is among them. The list is read on `hello` and on `applets_changed`,
 * the open applet with it, and of an admin's also its runs and the one run on screen; an answer older than one already
 * applied is dropped. Every action on an applet goes through here: one at a time per applet, and per secret. A secret's
 * value is only ever an argument on its way into a frame: it is never kept, dispatched or put into a text.
 */

import type { AppletDetail, AppletRunPage, AppletRunSummary, AppletRunView, AppletSecretView, ClientFrame, Json, ModelPick, RemovedApplet, ServerFrame, ModelThinkingLevel } from "@jeffi/shared/protocol";
import type { AckResult, Client } from "./client.ts";
import { type AppletPage, type AppletsAction, isAdminDetail, lastEndedRunOf, pageAbove } from "./applets-state.ts";
import type { Store } from "./store.ts";

/** The server's words for a run that is gone (server `applets/api.ts`). */
export const NO_SUCH_RUN = "there is no such run";
/** And for an applet that is gone (server `applets/service.ts`). */
export const NO_SUCH_APPLET = "there is no such applet";
const PAGE_MAX = 100;
/** No notice in the header. */
const quiet = (): undefined => undefined;

export class AppletsRpc {
	readonly #client: Client;
	readonly #store: Store;
	readonly #newChat: () => Promise<{ ok: true; conversationId: string } | { ok: false; error: string }>;
	#seq = 0;
	#listApplied = 0;
	#detailApplied = 0;
	#runsApplied = 0;
	#secretsApplied = 0;
	#removedApplied = 0;
	/** How many cards and sheets show each applet, and the newest answer about it. */
	readonly #watchers = new Map<number, number>();
	readonly #watchApplied = new Map<number, number>();
	#reviewing: (() => void) | undefined;

	constructor(client: Client, store: Store, newChat: () => Promise<{ ok: true; conversationId: string } | { ok: false; error: string }>) {
		this.#client = client;
		this.#store = store;
		this.#newChat = newChat;
	}

	/** Frames about applets; every other frame is left alone. */
	onFrame(frame: ServerFrame): void {
		if (frame.type === "hello" || frame.type === "applets_changed") this.refresh();
		else if (frame.type === "applet_switch_failed") this.#dispatch({ type: "switch_failed", text: `${frame.name}: ${frame.message}` });
	}

	refresh(): void {
		void this.#readList();
		void this.#readOpen();
		for (const id of this.#watchers.keys()) void this.#readWatched(id);
		// Only where they were asked for once: they are an admin's.
		if (this.#store.get().applets.secrets) void this.readSecrets();
		if (this.#store.get().applets.removed) void this.readRemoved();
	}

	/**
	 * Keep reading an applet for as long as something shows it. `since`: an answer with this number or a later one was
	 * asked for after this call. An admin's only.
	 */
	watch(id: number): { since: number; release: () => void } {
		this.#watchers.set(id, (this.#watchers.get(id) ?? 0) + 1);
		const since = this.#seq + 1;
		void this.#readWatched(id);
		let held = true;
		return {
			since,
			release: () => {
				if (!held) return;
				held = false;
				const left = this.#watchers.get(id)! - 1;
				if (left) this.#watchers.set(id, left);
				else this.#watchers.delete(id);
			},
		};
	}

	/** The review sheet on the draft of an applet. */
	openReview(id: number): void {
		this.#reviewing?.();
		this.#dispatch({ type: "review", id });
		this.#reviewing = this.watch(id).release;
		void this.readSecrets();
	}

	closeReview(): void {
		this.#reviewing?.();
		this.#reviewing = undefined;
		this.#dispatch({ type: "review", id: undefined });
	}

	/** Approve exactly the draft the sheet shows. */
	async approve(read: number): Promise<void> {
		const review = this.#store.get().applets.review;
		if (!review?.shown || review.over || review.shown.version.revision !== read) return;
		const { id } = review;
		const { revision, hash } = review.shown.version;
		this.#dispatch({ type: "review_refused", id, error: undefined });
		const r = await this.#act(id, { type: "applet_approve", id, revision, hash }, quiet);
		if (r?.ok) this.#closeReviewOf(id);
		else if (r) this.#dispatch({ type: "review_refused", id, error: r.error });
	}

	/** Discard the draft; an applet that has nothing else goes with it. */
	async reject(id: number): Promise<AckResult | undefined> {
		const r = await this.#act(id, { type: "applet_reject", id }, quiet);
		if (r?.ok) {
			this.#closeReviewOf(id);
			const { page, watched } = this.#store.get().applets;
			if (watched?.[id]?.gone && page && page.kind !== "list" && page.id === id) this.show({ kind: "list" });
		} else if (r) this.#dispatch({ type: "review_refused", id, error: r.error });
		return r;
	}

	#closeReviewOf(id: number): void {
		if (this.#store.get().applets.review?.id === id) this.closeReview();
	}

	/** The next older page of the open applet's runs. */
	async loadOlder(): Promise<void> {
		const open = this.#store.get().applets.open;
		const before = open?.runs?.more ? open.runs.runs.at(-1)?.id : undefined;
		if (open === undefined || before === undefined || open.olderLoading) return;
		const id = open.id;
		this.#dispatch({ type: "runs_loading", id });
		const r = await this.#client.request({ type: "applet_runs", id, before });
		if (r.ok) this.#dispatch({ type: "runs_older", id, before, runs: r.data as unknown as AppletRunPage });
		else this.#dispatch({ type: "runs_failed", id, error: r.error });
		await this.#readRun();
	}

	/** Make `version` the active one and turn the applet on. */
	async start(id: number, version: number): Promise<void> {
		await this.#act(id, { type: "applet_start", id, version }, (error) => {
			const open = this.#store.get().applets.open;
			const detail = open?.id === id ? open.detail : undefined;
			const busy = detail !== undefined && isAdminDetail(detail) && (detail.running || detail.waiting > 0);
			return { text: error, ...(busy ? { after: version } : {}) };
		});
	}

	/** Drop what waits and start `version` when the run that goes ends. */
	async switchTo(id: number, version: number): Promise<void> {
		const detail = this.#store.get().applets.open?.detail;
		const waited = detail !== undefined && isAdminDetail(detail) && detail.waiting > 0;
		await this.#act(id, { type: "applet_switch", id, version }, undefined, waited ? { type: "dropped_waiting", id } : undefined);
	}

	async stop(id: number): Promise<AckResult | undefined> {
		return this.#act(id, { type: "applet_stop", id });
	}

	/** "Run now" and "Test run". */
	async testRun(id: number, version: number): Promise<void> {
		const r = await this.#act(id, { type: "applet_test", id, version });
		if (r?.ok && (r.data as { requested?: string } | undefined)?.requested === "dropped") this.#dispatch({ type: "notice", id, notice: { text: "Not run: too many runs are waiting." } });
	}

	/** Delete the applet and go to the list. */
	async remove(id: number): Promise<AckResult | undefined> {
		const r = await this.#act(id, { type: "applet_delete", id });
		const page = this.#store.get().applets.page;
		if (r?.ok && page && page.kind !== "list" && page.id === id) this.show({ kind: "list" });
		return r;
	}

	async readRemoved(): Promise<void> {
		const seq = ++this.#seq;
		const r = await this.#client.request({ type: "applet_removed_list" });
		if (seq < this.#removedApplied) return;
		this.#removedApplied = seq;
		if (r.ok) this.#dispatch({ type: "removed", list: r.data as unknown as RemovedApplet[] });
		else this.#dispatch({ type: "removed_failed", error: r.error });
	}

	/** Bring a removed applet back; the answer names its new slug if it has one. */
	undelete(id: number): Promise<AckResult | undefined> {
		return this.#act(id, { type: "applet_undelete", id }, quiet, { type: "removed_gone", id });
	}

	/** Delete a removed applet for good. */
	purge(id: number): Promise<AckResult | undefined> {
		return this.#act(id, { type: "applet_purge", id }, quiet, { type: "removed_gone", id });
	}

	async pin(id: number, version: number, pinned: boolean): Promise<void> {
		await this.#act(id, { type: "applet_pin", id, version, pinned });
	}

	// The next ones hand their refusal back, for whoever asked to show it beside what was asked.

	/** An old version as a new draft; the answer names it. */
	restore(id: number, version: number): Promise<AckResult | undefined> {
		return this.#act(id, { type: "applet_restore", id, version }, quiet);
	}

	clearStore(id: number): Promise<AckResult | undefined> {
		return this.#act(id, { type: "applet_clear_store", id }, quiet);
	}

	setModel(id: number, change: { model?: ModelPick | null; thinking?: ModelThinkingLevel | null }): Promise<AckResult | undefined> {
		return this.#act(id, { type: "applet_model", id, ...change }, quiet);
	}

	setLimit(id: number, dailyAiTokens: number): Promise<AckResult | undefined> {
		return this.#act(id, { type: "applet_limit", id, dailyAiTokens }, quiet);
	}

	async readSecrets(): Promise<void> {
		if (!this.#store.get().applets.secrets) this.#dispatch({ type: "secrets_failed", error: undefined });
		const seq = ++this.#seq;
		const r = await this.#client.request({ type: "applet_secret_list" });
		if (seq < this.#secretsApplied) return;
		this.#secretsApplied = seq;
		if (r.ok) this.#dispatch({ type: "secrets", list: r.data as unknown as AppletSecretView[] });
		else this.#dispatch({ type: "secrets_failed", error: r.error });
	}

	setSecret(name: string, value: string): Promise<AckResult | undefined> {
		return this.#secretAct(name, { type: "applet_secret_set", name, value });
	}

	deleteSecret(name: string): Promise<AckResult | undefined> {
		return this.#secretAct(name, { type: "applet_secret_delete", name });
	}

	/** Undefined: not sent, one is going for this name. */
	async #secretAct(name: string, frame: Extract<ClientFrame, { type: "applet_secret_set" | "applet_secret_delete" }>): Promise<AckResult | undefined> {
		if (this.#store.get().applets.secrets?.busy?.includes(name)) return undefined;
		this.#dispatch({ type: "secret_busy", name, busy: true });
		try {
			const r = await this.#client.request(frame);
			await this.readSecrets();
			return r;
		} finally {
			this.#dispatch({ type: "secret_busy", name, busy: false });
		}
	}

	dismissNotice(id: number): void {
		this.#dispatch({ type: "notice", id, notice: undefined });
	}

	retry(): void {
		this.#dispatch({ type: "list_retry" });
		this.#dispatch({ type: "detail_retry" });
		this.refresh();
	}

	show(page: AppletPage): void {
		this.#dispatch({ type: "page", page });
		this.refresh();
	}

	/** One level up (browser Back). */
	up(): void {
		const page = this.#store.get().applets.page;
		if (!page) return;
		const above = pageAbove(page);
		if (above) this.show(above);
		else this.leave();
	}

	/** Back to the chat. */
	leave(): void {
		this.#dispatch({ type: "page", page: undefined });
	}

	/** A new chat with `text` in its composer, not sent. Resolves to the error when no chat could be made. */
	async createWithAgent(text: string): Promise<string | undefined> {
		const r = await this.#newChat();
		if (!r.ok) return r.error;
		this.#dispatch({ type: "prefill", prefill: { conversationId: r.conversationId, text } });
		return undefined;
	}

	prefillTaken(): void {
		this.#dispatch({ type: "prefill", prefill: undefined });
	}

	/** The sender's own personal fields. */
	async saveFields(id: number, fields: Record<string, Json>): Promise<AckResult> {
		return this.#client.request({ type: "applet_fields", id, fields });
	}

	/**
	 * One action on one applet; a second one while it goes is not sent. It is over once the applet was read again, so that
	 * a button never acts twice on what is no longer there. Undefined: not sent.
	 */
	async #act(id: number, frame: ClientFrame, refused: (error: string) => { text: string; after?: number } | undefined = (text) => ({ text }), done?: AppletsAction): Promise<AckResult | undefined> {
		if (this.#store.get().applets.busy?.includes(id)) return undefined;
		this.#dispatch({ type: "busy", id, busy: true });
		this.#dispatch({ type: "notice", id, notice: undefined });
		try {
			const r = await this.#client.request(frame as Parameters<Client["request"]>[0]);
			if (r.ok && done) this.#dispatch(done);
			// There is nothing left to read of a deleted applet.
			const read = !(r.ok && frame.type === "applet_delete") && (await this.#readDetail());
			if (this.#watchers.has(id)) await this.#readWatched(id);
			// A refusal is judged by the applet as it is now, and does not wait for its runs.
			if (!r.ok) this.#dispatch({ type: "notice", id, notice: refused(r.error) });
			if (read) await this.#readShownRuns();
			return r;
		} finally {
			this.#dispatch({ type: "busy", id, busy: false });
		}
	}

	#dispatch(action: AppletsAction): void {
		this.#store.dispatch({ type: "applets", action });
	}

	async #readList(): Promise<void> {
		const seq = ++this.#seq;
		const r = await this.#client.request({ type: "applet_list" });
		if (seq < this.#listApplied) return;
		this.#listApplied = seq;
		if (r.ok) this.#dispatch({ type: "list", list: r.data });
		else this.#dispatch({ type: "list_failed", error: r.error });
	}

	/** An applet a card or the sheet shows. */
	async #readWatched(id: number): Promise<void> {
		const seq = ++this.#seq;
		const r = await this.#client.request({ type: "applet_read", id });
		if (seq < (this.#watchApplied.get(id) ?? 0)) return;
		this.#watchApplied.set(id, seq);
		if (!r.ok) {
			this.#dispatch(r.error === NO_SUCH_APPLET ? { type: "watched", id, watched: { seq, gone: true } } : { type: "watch_failed", id, error: r.error });
			return;
		}
		const detail = r.data as unknown as AppletDetail;
		// A member's shape says nothing about drafts.
		if (isAdminDetail(detail)) this.#dispatch({ type: "watched", id, watched: { seq, detail } });
	}

	async #readOpen(): Promise<void> {
		if (await this.#readDetail()) await this.#readShownRuns();
	}

	async #readShownRuns(): Promise<void> {
		await this.#readRuns();
		await this.#readRun();
	}

	/** The open applet itself. True when this answer is the one shown now. */
	async #readDetail(): Promise<boolean> {
		const id = this.#store.get().applets.open?.id;
		if (id === undefined) return false;
		const seq = ++this.#seq;
		const r = await this.#client.request({ type: "applet_read", id });
		// Another applet's answer is turned away by the reducer, which knows which one is open.
		if (seq < this.#detailApplied) return false;
		this.#detailApplied = seq;
		if (!r.ok) this.#dispatch({ type: "detail_failed", id, error: r.error });
		else this.#dispatch({ type: "detail", id, detail: r.data as unknown as AppletDetail });
		return r.ok;
	}

	/** Every run from the newest down to the oldest that is shown: a page on top of it would leave a gap or repeat one. */
	async #readRuns(): Promise<void> {
		const { page, open } = this.#store.get().applets;
		// A run's page shows nothing of the list.
		if (page?.kind === "run" || !open?.detail || !isAdminDetail(open.detail)) return;
		const id = open.id;
		const floor = open.runs?.runs.at(-1)?.id;
		const seq = ++this.#seq;
		const runs: AppletRunSummary[] = [];
		let more = true;
		let before: number | undefined;
		do {
			const r = await this.#client.request({ type: "applet_runs", id, ...(before === undefined ? {} : { before, limit: PAGE_MAX }) });
			if (!r.ok) return this.#dispatch({ type: "runs_failed", id, error: r.error });
			const page = r.data as unknown as AppletRunPage;
			runs.push(...page.runs);
			more = page.more && page.runs.length > 0;
			before = page.runs.at(-1)?.id;
		} while (more && floor !== undefined && before! > floor);
		if (seq < this.#runsApplied) return;
		this.#runsApplied = seq;
		const shown = floor === undefined ? runs : runs.filter((run) => run.id >= floor);
		this.#dispatch({ type: "runs", id, floor, runs: { runs: shown, more: more || shown.length < runs.length } });
	}

	/** The run on screen: the run page's, or the last one that ended for the overview. A run that ended is read once. */
	async #readRun(): Promise<void> {
		const { page, open } = this.#store.get().applets;
		if (!page || page.kind === "list" || !open?.detail || !isAdminDetail(open.detail)) return;
		const onOverview = page.kind === "applet" && (page.tab ?? "overview") === "overview";
		const last = onOverview && open.runs ? lastEndedRunOf(open.runs.runs) : undefined;
		// Only follow-ups of people among the newest: look further back.
		if (onOverview && open.runs && !last && open.runs.more && !open.olderLoading && open.runsError === undefined) return this.loadOlder();
		const runId = page.kind === "run" ? page.runId : last?.id;
		if (runId === undefined) return;
		if (open.run?.runId === runId && open.run.view?.finishedAt !== undefined) return;
		const id = open.id;
		this.#dispatch({ type: "run_wanted", id, runId });
		const r = await this.#client.request({ type: "applet_run", runId });
		if (r.ok) this.#dispatch({ type: "run", id, view: r.data as unknown as AppletRunView });
		else this.#dispatch({ type: "run_failed", id, runId, error: r.error });
	}
}
