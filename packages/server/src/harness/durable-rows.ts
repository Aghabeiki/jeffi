/**
 * The SQL that removes conversations (and tasks) from pi-durable's `agent.sqlite`, shared by the owner's chat deletion
 * (src/api/conversation-delete.ts).
 * pi-durable has no delete API, so the rows go with plain SQL inside one transaction on the Harness's own connection.
 * Only what belongs to the removed records is touched: entries, submissions, tasks, the documents scoped to the conversations
 * or to their tasks (with their revisions), the `record_ids` of all of those, and the conversation records.
 */
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";

export type Executor = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/** A saved MCP result, in the shared directory or a person's `user-<id>/` one (src/mcp/outputs.ts). */
const MCP_OUTPUT = /outputs[\\/]+mcp[\\/]+((?:user-\d+[\\/]+)?mcp-(?:r-)?\d{13}-[0-9a-f]{12}\.txt)/g;

const IN = (column: string) => `${column} IN (SELECT value FROM json_each(?))`;

/** The ids of conversations and everything they own (sub-agents, and theirs), read from the database. */
export async function closure(db: Executor, roots: readonly number[]): Promise<number[]> {
	const rows = await db.all<{ id: number }>(
		`WITH RECURSIVE tree(id) AS (SELECT id FROM conversations WHERE ${IN("id")} UNION SELECT c.id FROM conversations c JOIN tree t ON c.owner_conversation_id = t.id) SELECT id FROM tree`,
		JSON.stringify(roots),
	);
	return rows.map((r) => Number(r.id));
}

/**
 * Names of the saved MCP outputs that only the transcripts of these conversations point at (read before the entries go).
 * A copy of a chat names the same files, and those stay.
 */
export async function savedOutputNames(db: Executor, conversationIds: readonly number[]): Promise<string[]> {
	const named = async (where: string) => {
		const names = new Set<string>();
		for (const row of await db.all<{ record: string }>(`SELECT record FROM entries WHERE ${where} AND record LIKE '%outputs%mcp%'`, JSON.stringify(conversationIds))) {
			for (const match of row.record.matchAll(MCP_OUTPUT)) names.add(match[1]!);
		}
		return names;
	};
	const own = await named(IN("conversation_id"));
	if (own.size === 0) return [];
	const others = await named(`NOT ${IN("conversation_id")}`);
	return [...own].filter((name) => !others.has(name));
}

/** Delete documents (and their revisions and record ids) matching `where`, a condition over the `documents` table. */
export async function deleteDocuments(db: Executor, where: string, ...params: string[]): Promise<void> {
	await db.run(`DELETE FROM document_revisions WHERE document_id IN (SELECT id FROM documents WHERE ${where})`, ...params);
	await db.run(`DELETE FROM record_ids WHERE id IN (SELECT id FROM documents WHERE ${where})`, ...params);
	await db.run(`DELETE FROM documents WHERE ${where}`, ...params);
}

/**
 * Delete `conversations` with their entries, submissions, tasks and documents, and `tasks` (with their documents) that
 * live elsewhere. Tasks go before the conversations they ran in, so no task is left pointing at a missing one.
 */
export async function deleteRecords(db: Executor, records: { conversations: readonly number[]; tasks?: readonly number[] }): Promise<void> {
	const conversations = JSON.stringify(records.conversations);
	const tasks = JSON.stringify([...(records.tasks ?? []), ...(await db.all<{ id: number }>(`SELECT id FROM tasks WHERE ${IN("conversation_id")}`, conversations)).map((t) => Number(t.id))]);
	await deleteDocuments(db, `(scope_kind = 'task' AND ${IN("owner_id")}) OR (scope_kind = 'conversation' AND ${IN("owner_id")})`, tasks, conversations);
	await db.run(`DELETE FROM record_ids WHERE ${IN("id")}`, tasks);
	await db.run(`DELETE FROM tasks WHERE ${IN("id")}`, tasks);
	for (const table of ["entries", "submissions"]) {
		await db.run(`DELETE FROM record_ids WHERE id IN (SELECT id FROM ${table} WHERE ${IN("conversation_id")})`, conversations);
		await db.run(`DELETE FROM ${table} WHERE ${IN("conversation_id")}`, conversations);
	}
	await db.run(`DELETE FROM record_ids WHERE ${IN("id")}`, conversations);
	await db.run(`DELETE FROM conversations WHERE ${IN("id")}`, conversations);
}
