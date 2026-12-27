/**
 * What the owner is notified about, derived from the runtime: a new pending approval, a conversation whose run failed or reached its step limit,
 * a call newly parked on the locked vault ("vault unlock needed"), and an applet that reached its daily AI limit (failed
 * applet runs are not). Only summaries go out: the approval's redacted one-line summary, never tool output.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import { type ConversationSummary, runFailureWords } from "@jeffi/shared/protocol";
import { runFailureOf } from "../api/mapping.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import type { Notifier } from "./notifier.ts";

export function watchRuntime(runtime: AgentRuntime, notifier: Notifier): () => void {
	const seen = new Set(runtime.approvals.list().map((a) => a.id));
	const offApprovals = runtime.approvals.onChange(() => {
		const current = runtime.approvals.list();
		for (const approval of current) {
			if (seen.has(approval.id)) continue;
			seen.add(approval.id);
			const who = approval.subagent ? ` (${approval.subagent.role} subagent)` : "";
			const privileged = approval.identity?.kind === "privileged" ? " as privileged user" : "";
			notifier.notify({
				category: "approval",
				title: `Approval needed${approval.host ? ` on ${approval.host}` : ""}${who}`,
				body: `${approval.tool} (${approval.verdict.class})${privileged}: ${approval.summary}`,
				conversationId: approval.conversationId,
				...(approval.requestedBy === undefined ? {} : { userId: approval.requestedBy }),
			});
		}
		const ids = new Set(current.map((a) => a.id));
		for (const id of seen) if (!ids.has(id)) seen.delete(id);
	});

	// Calls parked until the owner unlocks the vault: one push per newly parked call (the notifier coalesces bursts).
	// Only the tool and host go out, never the call's arguments or anything read from the vault.
	const vault = runtime.vault;
	const seenWaits = new Set((vault?.status().waiting ?? []).map((w) => w.id));
	const offVault = vault?.onChange(() => {
		const waiting = vault.status().waiting;
		for (const wait of waiting) {
			if (seenWaits.has(wait.id)) continue;
			seenWaits.add(wait.id);
			notifyVaultUnlockNeeded(notifier, `${wait.tool}${wait.host ? ` on ${wait.host}` : ""} is waiting for the vault to be unlocked.`, wait.conversationId);
		}
		const ids = new Set(waiting.map((w) => w.id));
		for (const id of seenWaits) if (!ids.has(id)) seenWaits.delete(id);
	});

	const offApplets = runtime.applets.onDailyLimit(({ name, stopped }) => {
		notifier.notify({
			category: "applet",
			title: stopped ? `${name} stopped` : `${name}: daily AI limit`,
			body: "It reached its daily AI limit. It can be started tomorrow, or when the limit is raised.",
		});
	});

	/** A run that only stopped is no news, except at the step limit: the work is unfinished and nobody stopped it. */
	const notifyRunEnd = async (c: ConversationSummary) => {
		const id = Number(c.id) as ConversationId;
		const live = await runtime.harness.snapshot(LiveDoc, id, BACKGROUND_CONTEXT);
		const agent = await (await runtime.conversation(id))?.agent(BACKGROUND_CONTEXT);
		const failure = live && runFailureOf(live, agent?.model?.provider, runtime.guard);
		if (!failure) return;
		const words = runFailureWords(failure, false);
		if (!words.fault && failure.reason !== "turn_limit") return;
		notifier.notify({ category: "run_failed", title: words.title, body: c.title || `Conversation ${c.id}`, conversationId: c.id, ...(c.ownerUserId === undefined ? {} : { userId: c.ownerUserId }) });
	};

	let statuses = new Map<string, ConversationSummary["status"]>();
	let primed = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	const scan = async () => {
		timer = undefined;
		if (stopped) return;
		const list = await runtime.listConversations().catch(() => undefined);
		if (list === undefined) return;
		// The step limit leaves a chat idle, so every run seen going counts, and a failure also when its run was too short to be seen.
		const going = (status: ConversationSummary["status"] | undefined) => status === "running" || status === "waiting_approval";
		const ended = primed ? list.filter((c) => !going(c.status) && (going(statuses.get(c.id)) || (c.status === "failed" && statuses.get(c.id) !== "failed"))) : [];
		// Before any wait: a scan that starts meanwhile must not report the same ones again.
		statuses = new Map(list.map((c) => [c.id, c.status]));
		primed = true;
		for (const c of ended) await notifyRunEnd(c).catch((error) => console.warn(`[jeffi] could not notify about chat ${c.id}:`, error));
	};
	void scan();
	const observation = runtime.harness.observeCommits({
		advance: (publication) => {
			if (publication.changes.length > 0 && timer === undefined && !stopped) {
				timer = setTimeout(() => void scan(), 1000);
				timer.unref?.();
			}
		},
		end: () => undefined,
	});
	return () => {
		stopped = true;
		offApprovals();
		offVault?.();
		offApplets();
		observation.detach();
		if (timer !== undefined) clearTimeout(timer);
	};
}

/** Tell the owner the vault must be unlocked (a call is parked on it). `reason` must not carry secret content. */
export function notifyVaultUnlockNeeded(notifier: Notifier | undefined, reason = "A run needs a secret from the vault.", conversationId?: string): void {
	notifier?.notify({ category: "vault", title: "Vault unlock needed", body: reason, ...(conversationId === undefined ? {} : { conversationId }) });
}
