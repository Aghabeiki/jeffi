/**
 * Permanent deletion of conversations (`conversation_delete`, owner only).
 *
 * pi-durable has no delete API, so the rows go with plain SQL on the connection the Harness itself uses
 * (`runtime.durableDb`): one transaction, ordered with pi-durable's own commits. Only what belongs to the deleted
 * conversations is touched: their entries, submissions, tasks, the documents scoped to them or to their tasks (and
 * those documents' revisions), the `record_ids` of all of those, and the conversation records. Session-scoped
 * documents and the id counter stay. A conversation that others fork from is refused (a fork reads its source's
 * entries), and so is a conversation with any live task, and a primary chat (Main, a member's Home).
 *
 * pi-durable keeps hot records in memory, which a delete cannot reach: a tombstone (`runtime.deletedConversations`)
 * keeps them from being served again.
 *
 * Beside agent.sqlite: the owner's rename/archive row, the browser's files and screenshots of those conversations,
 * saved long MCP results their transcripts point at, and the review-queue entries they proposed. Incidents and notes
 * stay (they are the owner's knowledge); their conversation id then points at nothing, which the UI tolerates.
 * Of the deletion the audit log gets who, when, title and id, never content. What it recorded while the chat ran stays,
 * among it the calls the guard judged (commands and arguments, redacted).
 *
 * The connection runs with `secure_delete` all its life (harness/runtime.ts), so what earlier updates freed is already
 * overwritten, not only the rows removed here. SQLite can still keep old copies of rows in the unused part of pages that
 * are in use, so once per request VACUUM rewrites the file, and then the WAL, which holds older page images, is emptied.
 * VACUUM is synchronous: every other request and write waits for it, longer the larger the file. If it fails (a full
 * disk), or another process is reading the database so the WAL cannot be emptied, the chats stay deleted: it is reported
 * (audit log, server log) and happens again at the next delete (the WAL also at the next stop or start).
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationSummary, DeleteChatsAck } from "@jeffi/shared/protocol";
import { removeSavedOutputs } from "../mcp/outputs.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import { StandingGrantsDoc } from "../harness/docs.ts";
import { closure, deleteRecords, type Executor, savedOutputNames } from "../harness/durable-rows.ts";
import { reportProblem } from "../diagnostics/problem.ts";

export class ConversationDeleteError extends Error {}

/** Refusals that depend on the stored state: forks from the set, and live tasks anywhere that touch it. */
async function check(db: Executor, ids: readonly number[]): Promise<void> {
	const json = JSON.stringify(ids);
	const fork = await db.get<{ id: number }>(
		`SELECT id FROM conversations WHERE id NOT IN (SELECT value FROM json_each(?)) AND json_extract(record, '$.parent.conversationId') IN (SELECT value FROM json_each(?)) LIMIT 1`,
		json,
		json,
	);
	if (fork !== undefined) throw new ConversationDeleteError("Another conversation was forked from this one and still reads its history, so it can't be deleted.");
	const live = await db.all<{ id: number; conversation_id: number; record: string }>(`SELECT id, conversation_id, record FROM tasks WHERE status <> 'terminal'`);
	const set = new Set(ids);
	for (const task of live) {
		let touches = set.has(Number(task.conversation_id));
		if (!touches) {
			try {
				const record = JSON.parse(task.record) as { input?: { conversationId?: unknown }; state?: { checkpoint?: { conversationId?: unknown } } };
				touches = set.has(Number(record.input?.conversationId)) || set.has(Number(record.state?.checkpoint?.conversationId));
			} catch {
				/* not ours to read */
			}
		}
		if (touches) throw new ConversationDeleteError("Stop the run first: this chat still has work in progress (a run, a background task or a timer).");
	}
}

/** The first of `group` that blocks an archive or a delete (a pending approval, a run, a live browser session), and what blocks it. */
export function firstBusy(runtime: AgentRuntime, group: readonly ConversationSummary[]): { conversation: ConversationSummary; reason: "approval" | "running" | "browser" } | undefined {
	const sessions = new Set((runtime.browser?.status().sessions ?? []).map((s) => s.conversationId));
	for (const c of group) {
		if (c.status === "waiting_approval" || runtime.approvals.list(c.id).length > 0) return { conversation: c, reason: "approval" };
		if (c.status === "running") return { conversation: c, reason: "running" };
		if (sessions.has(c.id)) return { conversation: c, reason: "browser" };
	}
	return undefined;
}

/** The same checks the archive makes, for the conversation and each of its sub-agents. */
function checkIdle(runtime: AgentRuntime, group: readonly ConversationSummary[], root: ConversationSummary): void {
	const busy = firstBusy(runtime, group);
	if (busy === undefined) return;
	const subject = busy.conversation.id === root.id ? "this chat" : `its sub-agent “${busy.conversation.title}”`;
	if (busy.reason === "approval") throw new ConversationDeleteError(`Stop the run first: ${subject} has a pending approval. Answer or deny it, then delete.`);
	if (busy.reason === "running") throw new ConversationDeleteError(`Stop the run first: ${subject} is still running.`);
	throw new ConversationDeleteError(`Stop the run first: ${subject} has a live browser session. Stop the browser, then delete.`);
}

export type DeleteHooks = {
	/** Before the rows go: let go of what the server holds for these conversations (live watches, subscriptions). */
	release?(ids: readonly string[]): Promise<void>;
	/** Which chats the person asking may delete (default: all). A chat they may not delete is reported as unknown. */
	allow?(summary: ConversationSummary): boolean;
};

/** Delete one conversation (a chat or run, with its sub-agents), or every archived one (`allArchived`). */
export async function deleteConversations(
	runtime: AgentRuntime,
	frame: { conversationId?: unknown; allArchived?: unknown },
	hooks: DeleteHooks = {},
): Promise<DeleteChatsAck> {
	const list = await runtime.listConversations();
	const rootId = String(runtime.rootId);
	const result: DeleteChatsAck = { deleted: [], skipped: [] };
	if (frame.allArchived === true) {
		const targets = list.filter((c) => c.archived === true && c.kind !== "subagent" && c.id !== rootId && c.isPrimary !== true && (hooks.allow?.(c) ?? true));
		try {
			for (const c of targets) {
				try {
					result.deleted.push(...(await deleteOne(runtime, list, c, hooks)));
				} catch (error) {
					if (!(error instanceof ConversationDeleteError)) throw error;
					result.skipped.push({ id: c.id, title: c.title, reason: error.message });
				}
			}
		} finally {
			// Also when a later chat fails: the earlier ones are gone.
			if (result.deleted.length > 0) await dropDeletedText(runtime);
		}
		return result;
	}
	const id = typeof frame.conversationId === "string" ? frame.conversationId : "";
	const summary = list.find((c) => c.id === id);
	if (summary === undefined) throw new ConversationDeleteError(`unknown conversation ${id}`);
	if (id === rootId) throw new ConversationDeleteError("Main can't be deleted: it is the owner's primary chat");
	// Access first (primary aside), so a chat the person may not touch stays unknown; then the primary refusal, said plainly.
	if (hooks.allow?.({ ...summary, isPrimary: false }) === false) throw new ConversationDeleteError(`unknown conversation ${id}`);
	if (summary.isPrimary === true) throw new ConversationDeleteError("This is a primary chat (a member's Home, with its episodes): it can't be deleted");
	if (summary.kind === "subagent") throw new ConversationDeleteError("A sub-agent chat is deleted together with the chat that started it");
	result.deleted.push(...(await deleteOne(runtime, list, summary, hooks)));
	await dropDeletedText(runtime);
	return result;
}

/** Steps after rows are already gone: a failure is noted for the report and never undoes the delete. */
function bestEffort(problems: string[]) {
	return async (what: string, fn: () => void | Promise<void>) => {
		try {
			await fn();
		} catch (error) {
			problems.push(`${what}: ${(error as Error).message}`);
		}
	};
}

function auditDelete(runtime: AgentRuntime, conversationId: string, note: string): void {
	runtime.guard.audit({ kind: "approval", at: Date.now(), callId: "", conversationId, decision: "allow_once", note });
}

/** VACUUM, then the WAL: see the head of this file. */
async function dropDeletedText(runtime: AgentRuntime): Promise<void> {
	const problems: string[] = [];
	const attempt = bestEffort(problems);
	await attempt("database compaction", () => runtime.durableDb.exec("VACUUM"));
	await attempt("database log", () => emptyLog(runtime.durableDb));
	if (problems.length === 0) return;
	auditDelete(runtime, "", `deleted chats may have left text behind; cleanup problems: ${problems.join("; ")}`);
	reportProblem("warn", "chat_cleanup_failed", { count: problems.length }, `[jeffi] after deleting chats, cleanup problems: ${problems.join("; ")}`);
}

async function deleteOne(runtime: AgentRuntime, list: readonly ConversationSummary[], summary: ConversationSummary, hooks: DeleteHooks): Promise<string[]> {
	// The one place that decides whether a chat may go, for the single and the bulk delete alike (admins included).
	if (summary.locked === true) throw new ConversationDeleteError("This chat is locked. Unlock it first, then delete.");
	const db = runtime.durableDb;
	// What the owner sees (statuses, approvals, browser) first, then what only the database knows.
	const seen = [summary, ...list.filter((c) => c.parentId === summary.id)];
	checkIdle(runtime, seen, summary);
	const ids = await closure(db, [Number(summary.id)]);
	if (ids.length === 0) throw new ConversationDeleteError(`unknown conversation ${summary.id}`);
	await check(db, ids);
	const strings = ids.map(String);
	const titles = new Map(list.map((c) => [c.id, c.title]));

	// From here the conversations are gone for everything that asks.
	for (const id of ids) runtime.deletedConversations.add(id);
	const undo = () => {
		for (const id of ids) runtime.deletedConversations.delete(id);
	};
	let outputs: string[];
	try {
		await hooks.release?.(strings);
		outputs = await removeRows(runtime, ids);
	} catch (error) {
		undo();
		throw error;
	}

	// The rest is bookkeeping around rows that are already gone; a failure here must not undo the delete.
	const problems: string[] = [];
	const attempt = bestEffort(problems);
	await attempt("approvals", () => forgetGrants(runtime, ids));
	for (const id of strings) runtime.conversationPrefs.remove(id);
	for (const id of strings) await attempt("browser files", () => rm(join(runtime.config.dataDir, "browser", id), { recursive: true, force: true }));
	await attempt("saved output", async () => {
		const failed = await removeSavedOutputs(runtime.config.dataDir, outputs);
		if (failed.length > 0) throw new Error(failed.join("; "));
	});
	await attempt("review queue", () => {
		const queue = runtime.brain?.quarantine;
		if (queue === undefined) return;
		for (const item of queue.list()) if (item.conversationId !== undefined && strings.includes(item.conversationId)) queue.act(item.id, "discard");
	});
	const subs = ids.length - 1;
	const title = runtime.guard.redact(titles.get(summary.id) ?? summary.title);
	auditDelete(runtime, summary.id, `owner deleted chat ${summary.id} “${title}”${subs > 0 ? ` with ${subs} sub-agent chat${subs === 1 ? "" : "s"}` : ""}${problems.length > 0 ? `; cleanup problems: ${problems.join("; ")}` : ""}`);
	if (problems.length > 0) reportProblem("warn", "chat_cleanup_failed", { chatId: summary.id, count: problems.length }, `[jeffi] deleted chat ${summary.id}, with cleanup problems: ${problems.join("; ")}`);
	return strings;
}

/** The transaction. Returns the names of saved MCP outputs only the deleted transcripts pointed at. */
async function removeRows(runtime: AgentRuntime, ids: readonly number[]): Promise<string[]> {
	const outputs: string[] = [];
	await runtime.durableDb.transaction(async (tx) => {
		// Again inside the transaction: nothing may have started since the first look.
		const now = await closure(tx, [ids[0]!]);
		if (now.length !== ids.length || !now.every((id) => ids.includes(id))) throw new ConversationDeleteError("The chat changed while it was being deleted; try again.");
		await check(tx, ids);
		outputs.push(...(await savedOutputNames(tx, ids)));
		await deleteRecords(tx, { conversations: ids });
	});
	return outputs;
}

/** Move the WAL into the main file and empty it, so deleted content does not wait there. SQLite reports a busy log as a row, not an error. */
async function emptyLog(db: Executor): Promise<void> {
	const row = await db.get<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)");
	if (Number(row?.busy) !== 0) throw new Error("another process is reading agent.sqlite, so agent.sqlite-wal still holds deleted text until the next delete, stop or start");
}

/** Standing approvals the owner gave in a deleted conversation. */
async function forgetGrants(runtime: AgentRuntime, ids: readonly number[]): Promise<void> {
	const set = new Set(ids);
	await runtime.harness.commit(async (tx) => {
		const doc = await tx.doc(StandingGrantsDoc);
		doc.grants = doc.grants.filter((g) => !set.has(g.conversationId));
		for (const id of ids) delete doc.activity[String(id)];
	}, BACKGROUND_CONTEXT);
}
