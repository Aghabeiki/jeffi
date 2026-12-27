/**
 * Pending approvals, derived from durable state: every live `pi.tool` task sleeping on the approval signal, with the
 * request the gate memoized in that task. Rebuilt from the task graph on every change, so a restart finds the same
 * approvals; answering delivers the signal (and, for `allow_conversation`, the grant) in one commit.
 */
import { randomUUID } from "node:crypto";
import type { ApprovalDecision, ApprovalRequest, GrantInfo, UserRole } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, SignalResult, TaskGraph, TaskId, WatchHandle } from "@earendil-works/pi-durable";
import type { Guard } from "../guard/types.ts";
import { defaultGuardSettings } from "../guard/index.ts";
import { grantCovers, grantDeadline, type StandingGrant, StandingGrantsDoc } from "../harness/docs.ts";
import { APPROVAL_KEY, ApprovalSignal, type StoredApprovalRequest } from "./gate.ts";
import { CALL_MEMO } from "./call-context.ts";
import { LivePrompts } from "./live.ts";

export class ApprovalNotFound extends Error {
	override name = "ApprovalNotFound";
}

/** Who answers: a household user and their role. Absent (internal callers): no check. */
export type ApprovalActor = { userId: number; role: UserRole };

/** Only the person whose run asked may answer; an admin may always deny; a request without a requester is admin-only. */
export function mayAnswer(requestedBy: number | undefined, decision: ApprovalDecision, actor: ApprovalActor): boolean {
	if (requestedBy === undefined) return actor.role === "admin";
	return requestedBy === actor.userId || (actor.role === "admin" && decision === "deny");
}

const activityKey = (conversationId: number, userId: number | undefined): string => (userId === undefined ? String(conversationId) : `${conversationId}:${userId}`);

export class ApprovalRegistry {
	/** Approvals that are not tool calls (a page asking for a passkey): in memory, answered through the same `answer`. */
	readonly live: LivePrompts;
	readonly #harness: Harness;
	readonly #guard: Guard;
	readonly #pending = new Map<number, ApprovalRequest>();
	readonly #stored = new Map<number, StoredApprovalRequest>();
	readonly #listeners = new Set<() => void>();
	readonly #now: () => number;
	#watch: WatchHandle<TaskGraph> | undefined;
	#refresh: Promise<void> = Promise.resolve();
	#grants: GrantInfo[] = [];
	#timer: ReturnType<typeof setInterval> | undefined;

	constructor(harness: Harness, guard: Guard, now: () => number = Date.now, approvalTimeoutMs: () => number = () => 10 * 60_000) {
		this.#harness = harness;
		this.#guard = guard;
		this.#now = now;
		this.live = new LivePrompts({ now, ttlMs: approvalTimeoutMs, redact: (text) => guard.redact(text), audit: (record) => guard.audit(record) });
		this.live.onChange(() => this.#emit());
	}

	#idleMs(): number {
		return (this.#guard.settings?.() ?? defaultGuardSettings()).grants.idleMinutes * 60_000;
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async start(context: Context = BACKGROUND_CONTEXT): Promise<void> {
		const watch = await this.#harness.watchTaskGraph(context);
		this.#watch = watch;
		await this.#sync(watch.value, context);
		await this.#loadGrants(context);
		// Grants run out by time: drop them from the list (and the store) as they do.
		this.#timer = setInterval(() => {
			const now = this.#now();
			if (this.#grants.some((g) => g.expiresAt <= now)) void this.#prune(BACKGROUND_CONTEXT).catch(() => undefined);
		}, 10_000);
		this.#timer.unref?.();
		watch.start(async (call) => {
			if (call.kind !== "value") return;
			this.#refresh = this.#sync(call.value, context);
			await this.#refresh;
		});
	}

	/** Resolves once the newest graph value has been applied. */
	settled(): Promise<void> {
		return this.#refresh;
	}

	list(conversationId?: string): ApprovalRequest[] {
		const all = [...this.#pending.values(), ...this.live.list()].sort((a, b) => a.createdAt - b.createdAt);
		return conversationId === undefined ? all : all.filter((request) => request.conversationId === conversationId);
	}

	get(id: string): ApprovalRequest | undefined {
		if (LivePrompts.owns(id)) return this.live.get(id);
		return this.#pending.get(Number(id));
	}

	/** Standing approvals in force, soonest to end first. */
	grants(): GrantInfo[] {
		const now = this.#now();
		return this.#grants.filter((g) => g.expiresAt > now);
	}

	/**
	 * Deliver the owner's answer. "Don't ask again" (`allow_conversation`) stores a bounded standing grant in the same
	 * commit as the signal, only where the request offered one (else it counts as once). The gate audits the approval
	 * when it reads the answer. Any answer counts as the owner being active in that conversation.
	 */
	async answer(id: string, decision: ApprovalDecision, note: string | undefined, context: Context = BACKGROUND_CONTEXT, choice?: string, actor?: ApprovalActor): Promise<SignalResult> {
		if (LivePrompts.owns(id)) return this.#answerLive(id, decision, note, choice, actor);
		const taskId = Number(id);
		let request = this.#pending.get(taskId);
		let stored = this.#stored.get(taskId);
		if (request === undefined || stored === undefined) {
			// Not seen yet (a graph change still being applied): read the task itself.
			stored = await this.#loadStored(taskId, context);
			request = stored === undefined ? undefined : this.#toRequest(taskId, stored);
		}
		if (request === undefined || stored === undefined) throw new ApprovalNotFound(`No pending approval ${id}`);
		if (actor !== undefined && !mayAnswer(request.requestedBy ?? stored.requestedBy, decision, actor)) throw new ApprovalNotFound(`No pending approval ${id}`);
		const offer = stored.grant;
		if (decision === "allow_conversation" && (offer === undefined || request.vault?.perUse === true)) decision = "allow_once";
		const now = this.#now();
		// A credential pick counts only on a first-contact card, and only as one of the card's own choices.
		const picked = decision !== "deny" && choice !== undefined && stored.firstContact?.choices?.some((c) => c.id === choice) === true ? choice : undefined;
		const value = { decision, at: now, ...(note === undefined || note === "" ? {} : { note: this.#guard.redact(note) }), ...(picked === undefined ? {} : { choice: picked }) };
		const conversationId = Number(request.conversationId) as ConversationId;
		// The grant and the calls it covers are worked out first: a transaction may not read after it has written.
		let grant: StandingGrant | undefined;
		if (decision === "allow_conversation" && offer !== undefined) {
			const made: StandingGrant = {
				id: randomUUID(),
				conversationId: conversationId as number,
				tool: stored.tool,
				host: stored.scope ?? stored.host ?? null,
				class: stored.verdict.class,
				at: now,
				expiresAt: now + offer.minutes * 60_000,
				callId: stored.callId,
				...(stored.requestedBy === undefined ? {} : { grantedBy: stored.requestedBy }),
				...(offer.scope === "run" && stored.run !== undefined ? { run: stored.run.entry } : {}),
			};
			// A run-limited grant whose run is unknown would cover nothing: do not store it.
			if (offer.scope === "timed" || made.run !== undefined) grant = made;
		}
		const covered = grant === undefined ? [] : this.#coveredBy(grant, taskId, grantDeadline(grant, { [activityKey(conversationId, grant.grantedBy)]: now }, this.#idleMs()), now);
		const result = await this.#harness.commit(async (tx) => {
			// Calls the same grant covers, stacked in the same turn, flow on in this commit instead of asking again. The
			// signals start together: a transaction may not start one after another has staged its write.
			const [delivered] = await Promise.all([
				tx.signal(taskId as TaskId, ApprovalSignal, APPROVAL_KEY, value),
				...covered.map((other) => tx.signal(other as TaskId, ApprovalSignal, APPROVAL_KEY, { decision: "allow_conversation" as const, at: now, note: `standing approval ${grant!.id}` })),
			]);
			if (delivered !== "delivered") return delivered;
			const doc = await tx.doc(StandingGrantsDoc);
			if (actor === undefined || actor.userId === stored.requestedBy) doc.activity[activityKey(conversationId, stored.requestedBy)] = now;
			if (grant !== undefined) doc.grants.push(grant);
			doc.grants = doc.grants.filter((g) => grantDeadline(g, doc.activity, this.#idleMs()) > now);
			return delivered;
		}, context);
		if (result !== "delivered") {
			this.#pending.delete(taskId);
			this.#stored.delete(taskId);
			this.#emit();
		} else await this.#loadGrants(context);
		return result;
	}

	/** A live approval has no task to signal: the answer settles the page guard's wait. Never a standing grant (it is per use). */
	#answerLive(id: string, decision: ApprovalDecision, note: string | undefined, choice: string | undefined, actor: ApprovalActor | undefined): SignalResult {
		const request = this.live.get(id);
		if (request === undefined || (actor !== undefined && !mayAnswer(request.requestedBy, decision, actor))) throw new ApprovalNotFound(`No pending approval ${id}`);
		return this.live.answer(id, decision, note, choice) ? "delivered" : "closed";
	}

	/** Answer several pending approvals with one decision. "delivered" when at least one took; else the last status. */
	async answerMany(ids: readonly string[], decision: ApprovalDecision, note: string | undefined, context: Context = BACKGROUND_CONTEXT, choice?: string, actor?: ApprovalActor): Promise<SignalResult> {
		const unique = [...new Set(ids)];
		if (unique.length === 0) throw new ApprovalNotFound("No pending approval given");
		if (unique.length === 1) return this.answer(unique[0]!, decision, note, context, choice, actor);
		let result: SignalResult | undefined;
		for (const id of unique) {
			try {
				const one = await this.answer(id, decision, note, context, choice, actor);
				if (result !== "delivered") result = one;
			} catch (error) {
				if (!(error instanceof ApprovalNotFound)) throw error;
			}
		}
		if (result === undefined) throw new ApprovalNotFound("No pending approval among the given ids");
		return result;
	}

	/** The other parked calls a new standing grant covers (never destructive, per-use vault or first-contact calls). */
	#coveredBy(grant: StandingGrant, taskId: number, deadline: number, now: number): number[] {
		const out: number[] = [];
		for (const [otherTaskId, other] of this.#stored.entries()) {
			if (otherTaskId === taskId || (other.requestedBy ?? null) !== (grant.grantedBy ?? null)) continue;
			if (other.grant === undefined || other.vault?.perUse === true || other.firstContact !== undefined) continue;
			if (other.identity?.kind === "privileged" && grant.run !== other.run?.entry) continue;
			const call = {
				conversationId: other.conversationId,
				...(other.subagent ? { parentConversationId: Number(other.subagent.parentConversationId) } : {}),
				tool: other.tool,
				host: other.scope ?? other.host,
				class: other.verdict.class,
				run: other.run ?? { entry: 0 },
			};
			if (grantCovers(grant, call, now, deadline)) out.push(otherTaskId);
		}
		return out;
	}

	/** The owner is active in a conversation (a message they sent): keeps its grants from running out as idle. */
	async ownerActive(conversationId: string | number, context: Context = BACKGROUND_CONTEXT, userId?: number): Promise<void> {
		const now = this.#now();
		await this.#harness.commit(async (tx) => {
			(await tx.doc(StandingGrantsDoc)).activity[activityKey(Number(conversationId), userId)] = now;
		}, context);
		await this.#loadGrants(context);
	}

	/** Revoke a standing approval at once. False when there is no such grant (already ended or revoked). */
	async revoke(grantId: string, context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
		const removed = await this.#harness.commit(async (tx) => {
			const doc = await tx.doc(StandingGrantsDoc);
			const before = doc.grants.length;
			doc.grants = doc.grants.filter((g) => g.id !== grantId);
			return doc.grants.length < before;
		}, context);
		if (removed) this.#guard.audit({ kind: "approval", at: this.#now(), callId: "", conversationId: "", decision: "deny", note: `revoked standing approval ${grantId}` });
		await this.#loadGrants(context);
		return removed;
	}

	async #prune(context: Context): Promise<void> {
		const now = this.#now();
		await this.#harness.commit(async (tx) => {
			const doc = await tx.doc(StandingGrantsDoc);
			const kept = doc.grants.filter((g) => grantDeadline(g, doc.activity, this.#idleMs()) > now);
			if (kept.length !== doc.grants.length) doc.grants = kept;
		}, context);
		await this.#loadGrants(context);
	}

	async #loadGrants(context: Context): Promise<void> {
		const doc = await this.#harness.snapshot(StandingGrantsDoc, context);
		const idle = this.#idleMs();
		const next: GrantInfo[] = (doc?.grants ?? [])
			.map((g) => ({
				id: g.id,
				conversationId: String(g.conversationId),
				tool: g.tool,
				...(g.host === null ? {} : { host: g.host }),
				class: g.class,
				createdAt: g.at,
				expiresAt: grantDeadline(g, doc!.activity, idle),
				limitAt: g.expiresAt,
				idleMinutes: idle / 60_000,
				...(g.run === undefined ? {} : { runOnly: true }),
				...(g.grantedBy === undefined ? {} : { grantedBy: g.grantedBy }),
			}))
			.filter((g) => g.expiresAt > this.#now())
			.sort((a, b) => a.expiresAt - b.expiresAt);
		if (JSON.stringify(next) !== JSON.stringify(this.#grants)) {
			this.#grants = next;
			this.#emit();
		}
	}

	async stop(): Promise<void> {
		if (this.#timer !== undefined) clearInterval(this.#timer);
		this.live.close();
		await this.#watch?.stop();
		this.#watch = undefined;
		this.#listeners.clear();
	}

	async #sync(graph: TaskGraph, context: Context): Promise<void> {
		const parked = new Set<number>();
		for (const node of Object.values(graph.tasks)) {
			if (node.kind !== "pi.tool" || node.state.status !== "sleeping") continue;
			if (!node.state.signals?.some((s) => s.signal === ApprovalSignal.name && s.key === APPROVAL_KEY)) continue;
			parked.add(node.id as number);
		}
		let changed = false;
		for (const id of new Set([...this.#pending.keys(), ...this.#stored.keys()])) {
			if (!parked.has(id)) {
				this.#pending.delete(id);
				this.#stored.delete(id);
				changed = true;
			}
		}
		for (const id of parked) {
			if (this.#pending.has(id)) continue;
			const request = await this.#load(id, context);
			if (request !== undefined) {
				this.#pending.set(id, request);
				changed = true;
			}
		}
		if (changed) this.#emit();
	}

	async #loadStored(id: number, context: Context): Promise<StoredApprovalRequest | undefined> {
		const record = await this.#harness.getTask(id as TaskId, context).catch(() => undefined);
		if (record === undefined || record.state.status !== "sleeping") return undefined;
		return record.memos?.[CALL_MEMO.request] as unknown as StoredApprovalRequest | undefined;
	}

	async #load(id: number, context: Context): Promise<ApprovalRequest | undefined> {
		const stored = await this.#loadStored(id, context);
		if (stored === undefined) return undefined;
		this.#stored.set(id, stored);
		return this.#toRequest(id, stored);
	}

	#toRequest(id: number, stored: StoredApprovalRequest): ApprovalRequest {
		return {
			id: String(id),
			conversationId: String(stored.conversationId),
			callId: stored.callId,
			tool: stored.tool,
			...(stored.host === undefined ? {} : { host: stored.host }),
			...(stored.tier === undefined ? {} : { tier: stored.tier }),
			summary: this.#guard.redact(stored.summary),
			...(stored.formatted === undefined ? {} : { formatted: stored.formatted }),
			...(stored.home === undefined ? {} : { home: stored.home.line === undefined ? stored.home : { ...stored.home, line: this.#guard.redact(stored.home.line) } }),
			...(stored.changes === undefined ? {} : { changes: stored.changes }),
			...(stored.changesCut === undefined ? {} : { changesCut: stored.changesCut }),
			arguments: stored.arguments,
			verdict: stored.verdict,
			createdAt: stored.createdAt,
			expiresAt: stored.expiresAt,
			...(stored.requestedBy === undefined ? {} : { requestedBy: stored.requestedBy }),
			...(stored.vault === undefined ? {} : { vault: stored.vault }),
			...(stored.subagent === undefined ? {} : { subagent: stored.subagent }),
			...(stored.identity === undefined ? {} : { identity: stored.identity }),
			...(stored.grant === undefined ? {} : { grant: stored.grant }),
			...(stored.browser === undefined ? {} : { browser: stored.browser }),
			...(stored.firstContact === undefined ? {} : { firstContact: stored.firstContact }),
		};
	}

	#emit(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				console.error("approvals listener failed:", error);
			}
		}
	}
}
