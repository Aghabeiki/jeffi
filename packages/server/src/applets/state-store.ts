/**
 * The SQL of what an applet keeps between and about its runs: the store, follow-ups, input and entity values, personal
 * fields, and the runs with each person's part (src/store/migrations.ts).
 */
import type { DatabaseSync } from "node:sqlite";
import type { AppletCall, AppletRun, AppletRunSummary, AppletStep, Json } from "@jeffi/shared/protocol";

const RUNS_KEPT = 200;
const FAILURES_KEPT = 20;
/**
 * `test_version` of a real run's follow-up, and `user_id` of what `run` keeps for everyone. Both are part of a key, where
 * SQLite would treat two NULLs as different. No account has the id 0.
 */
const REAL = 0;
const SHARED = 0;
/** A run of a person's follow-up, in which `run` was not executed: its record names the follow-up and has no `data`. */
const PERSONAL_RUN = "(trigger_kind = 'follow_up' AND json_type(trigger_data, '$.data') IS NULL)";
/** A part whose result its person is shown: it worked, was not a test, and was not a follow-up that returned nothing. */
const OWN_RESULT = "p.ok = 1 AND r.test = 0 AND NOT (r.trigger_kind = 'follow_up' AND p.value = 'null')";

export type RunOutcome = Pick<AppletRun, "error" | "value" | "steps" | "calls" | "callsLeftOut" | "log" | "aiCalls" | "aiTokens"> & { ok: boolean };

/** One entry of a store: its value as JSON text. */
export interface StoredEntry {
	key: string;
	json: string;
	expiresAt?: number;
}

export interface FollowUp {
	appletId: number;
	key: string;
	dueAt: number;
	data: Json;
	/** Set on the follow-up of a test run: it runs that version, as a test. */
	testVersion?: number;
	/** Set on the follow-up of a person's part: it runs only `forPerson`, for them. */
	userId?: number;
}

/** Which follow-ups of one key: those of real runs or of one tested version, those of `run` or of one person. */
export type FollowUpScope = Pick<FollowUp, "testVersion" | "userId">;

/** A finished run that was no test and no person's follow-up. */
export interface OrdinaryRun {
	runId: number;
	appletId: number;
	ok: boolean;
	error?: string;
	result: Json;
}

const ORDINARY = `test = 0 AND finished_at IS NOT NULL AND NOT ${PERSONAL_RUN}`;
type OrdinaryRow = { id: number; applet_id: number; ok: number; error: string | null; value: string };
const ordinaryOf = (row: OrdinaryRow | undefined): OrdinaryRun | undefined =>
	row === undefined ? undefined : { runId: row.id, appletId: row.applet_id, ok: row.ok === 1, ...(row.error === null ? {} : { error: row.error }), result: JSON.parse(row.value) as Json };

/** One person's `forPerson`. */
export interface RunPart extends RunOutcome {
	userId: number;
	ms: number;
}

type OutcomeRow = { ok: number | null; error: string | null; value: string; steps: string; calls: string; calls_left_out: number; log: string; ai_calls: number; ai_tokens: number };
type RunRow = OutcomeRow & { id: number; applet_id: number; version: number; trigger_kind: string; trigger_data: string; test: number; started_at: number; finished_at: number | null };
type PartRow = OutcomeRow & { user_id: number; ms: number };
type SummaryRow = Omit<RunRow, "steps" | "calls" | "calls_left_out" | "log"> & { step_count: number; people: number; failed: number; part_calls: number; part_tokens: number };

const outcomeOf = (row: OutcomeRow) => ({
	...(row.error === null ? {} : { error: row.error }),
	value: JSON.parse(row.value) as Json,
	steps: JSON.parse(row.steps) as AppletStep[],
	calls: JSON.parse(row.calls) as AppletCall[],
	callsLeftOut: row.calls_left_out,
	log: JSON.parse(row.log) as string[],
	aiCalls: row.ai_calls,
	aiTokens: row.ai_tokens,
});

const runOf = (row: RunRow): AppletRun => ({
	id: row.id,
	appletId: row.applet_id,
	version: row.version,
	trigger: { kind: row.trigger_kind, data: JSON.parse(row.trigger_data) as Json },
	test: row.test === 1,
	startedAt: row.started_at,
	...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
	...(row.ok === null ? {} : { ok: row.ok === 1 }),
	...outcomeOf(row),
});

export class AppletStateStore {
	readonly #db: DatabaseSync;
	readonly #now: () => number;

	constructor(db: DatabaseSync, now: () => number) {
		this.#db = db;
		this.#now = now;
	}

	// ---- store ----
	// Without `userId`: what `run` keeps. With it: what that person's part keeps, which only that part reads.

	/** The stored JSON text; an expired key is not there. */
	getValue(id: number, key: string, userId = SHARED): string | undefined {
		const row = this.#db.prepare("SELECT value FROM applet_kv WHERE applet_id = ? AND user_id = ? AND key = ? AND (expires_at IS NULL OR expires_at > ?)").get(id, userId, key, this.#now()) as
			| { value: string }
			| undefined;
		return row?.value;
	}

	/** Every live key with the bytes it takes (key and value). */
	keys(id: number, userId = SHARED): { key: string; bytes: number; expiresAt?: number }[] {
		const rows = this.#db
			.prepare("SELECT key, length(CAST(key AS BLOB)) + length(CAST(value AS BLOB)) AS bytes, expires_at FROM applet_kv WHERE applet_id = ? AND user_id = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY key")
			.all(id, userId, this.#now()) as { key: string; bytes: number; expires_at: number | null }[];
		return rows.map(({ key, bytes, expires_at }) => ({ key, bytes, ...(expires_at === null ? {} : { expiresAt: expires_at }) }));
	}

	/** The bytes of every live entry but `key`'s. */
	bytesBeside(id: number, key: string, userId = SHARED): number {
		const row = this.#db
			.prepare("SELECT coalesce(sum(length(CAST(key AS BLOB)) + length(CAST(value AS BLOB))), 0) AS bytes FROM applet_kv WHERE applet_id = ? AND user_id = ? AND key <> ? AND (expires_at IS NULL OR expires_at > ?)")
			.get(id, userId, key, this.#now()) as { bytes: number };
		return row.bytes;
	}

	/** Every live entry: its key and stored JSON text. */
	values(id: number, userId = SHARED): Map<string, string> {
		const rows = this.#db.prepare("SELECT key, value FROM applet_kv WHERE applet_id = ? AND user_id = ? AND (expires_at IS NULL OR expires_at > ?)").all(id, userId, this.#now()) as { key: string; value: string }[];
		return new Map(rows.map((row) => [row.key, row.value]));
	}

	/** Every live entry that `run` keeps, with when it expires. Never people's own. */
	entries(id: number): StoredEntry[] {
		const rows = this.#db
			.prepare("SELECT key, value, expires_at FROM applet_kv WHERE applet_id = ? AND user_id = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY key")
			.all(id, SHARED, this.#now()) as { key: string; value: string; expires_at: number | null }[];
		return rows.map(({ key, value, expires_at }) => ({ key, json: value, ...(expires_at === null ? {} : { expiresAt: expires_at }) }));
	}

	/** Put these in as they are, where the key is free: unlike `setValue`, it looks at nothing else, so many go fast. */
	load(id: number, entries: readonly StoredEntry[]): void {
		const add = this.#db.prepare("INSERT INTO applet_kv (applet_id, user_id, key, value, expires_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(applet_id, user_id, key) DO NOTHING");
		for (const { key, json, expiresAt } of entries) add.run(id, SHARED, key, json, expiresAt ?? null);
	}

	/** How many people have live entries of their own, and the bytes of all of those. */
	personalStore(id: number): { people: number; bytes: number } {
		const row = this.#db
			.prepare("SELECT count(DISTINCT user_id) AS people, coalesce(sum(length(CAST(key AS BLOB)) + length(CAST(value AS BLOB))), 0) AS bytes FROM applet_kv WHERE applet_id = ? AND user_id <> ? AND (expires_at IS NULL OR expires_at > ?)")
			.get(id, SHARED, this.#now()) as { people: number; bytes: number };
		return { people: row.people, bytes: row.bytes };
	}

	setValue(id: number, key: string, json: string, expiresAt: number | undefined, userId = SHARED): void {
		this.#db.prepare("DELETE FROM applet_kv WHERE applet_id = ? AND expires_at <= ?").run(id, this.#now());
		this.#db
			.prepare("INSERT INTO applet_kv (applet_id, user_id, key, value, expires_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(applet_id, user_id, key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at")
			.run(id, userId, key, json, expiresAt ?? null);
	}

	/** Everything `run` stored, expired or not. People's own entries stay. */
	clearValues(id: number): void {
		this.#db.prepare("DELETE FROM applet_kv WHERE applet_id = ? AND user_id = ?").run(id, SHARED);
	}

	deleteValue(id: number, key: string, userId = SHARED): void {
		this.#db.prepare("DELETE FROM applet_kv WHERE applet_id = ? AND user_id = ? AND key = ?").run(id, userId, key);
	}

	// ---- follow-ups ----

	followUps(id: number): FollowUp[] {
		return this.allFollowUps().filter((f) => f.appletId === id);
	}

	/** Of every applet, the earliest first. */
	allFollowUps(): FollowUp[] {
		const rows = this.#db.prepare("SELECT * FROM applet_followups ORDER BY due_at, applet_id, key, test_version, user_id").all() as { applet_id: number; user_id: number; key: string; due_at: number; data: string; test_version: number }[];
		return rows.map((row) => ({
			appletId: row.applet_id,
			key: row.key,
			dueAt: row.due_at,
			data: JSON.parse(row.data) as Json,
			...(row.test_version === REAL ? {} : { testVersion: row.test_version }),
			...(row.user_id === SHARED ? {} : { userId: row.user_id }),
		}));
	}

	setFollowUp(id: number, key: string, dueAt: number, data: unknown, { testVersion = REAL, userId = SHARED }: FollowUpScope = {}): void {
		this.#db
			.prepare(
				"INSERT INTO applet_followups (applet_id, user_id, key, due_at, data, test_version) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(applet_id, user_id, key, test_version) DO UPDATE SET due_at = excluded.due_at, data = excluded.data",
			)
			.run(id, userId, key, dueAt, JSON.stringify(data ?? null), testVersion);
	}

	/** Remove the follow-up that was due then; false if it was replaced or cancelled since. */
	takeFollowUp(id: number, { key, dueAt, testVersion = REAL, userId = SHARED }: Pick<FollowUp, "key" | "dueAt"> & FollowUpScope): boolean {
		return Number(this.#db.prepare("DELETE FROM applet_followups WHERE applet_id = ? AND user_id = ? AND key = ? AND due_at = ? AND test_version = ?").run(id, userId, key, dueAt, testVersion).changes) > 0;
	}

	cancelFollowUp(id: number, key: string, { testVersion = REAL, userId = SHARED }: FollowUpScope = {}): boolean {
		return Number(this.#db.prepare("DELETE FROM applet_followups WHERE applet_id = ? AND user_id = ? AND key = ? AND test_version = ?").run(id, userId, key, testVersion).changes) > 0;
	}

	/**
	 * Cancel the follow-ups of real runs whose key is not in `keep`, and those of people's parts when there is no part any
	 * more; those of tests stay.
	 */
	keepFollowUps(id: number, keep: readonly string[], personal: boolean): void {
		this.#db
			.prepare("DELETE FROM applet_followups WHERE applet_id = ? AND test_version = ? AND (key NOT IN (SELECT value FROM json_each(?)) OR (user_id <> ? AND ?))")
			.run(id, REAL, JSON.stringify(keep), SHARED, personal ? 0 : 1);
	}

	cancelFollowUps(id: number): void {
		this.#db.prepare("DELETE FROM applet_followups WHERE applet_id = ?").run(id);
	}

	// ---- inputs and entities ----

	inputs(id: number): Map<string, Json> {
		const rows = this.#db.prepare("SELECT key, value FROM applet_inputs WHERE applet_id = ?").all(id) as { key: string; value: string }[];
		return new Map(rows.map((row) => [row.key, JSON.parse(row.value) as Json]));
	}

	setInput(id: number, key: string, value: unknown): void {
		this.#db.prepare("INSERT INTO applet_inputs (applet_id, key, value) VALUES (?, ?, ?) ON CONFLICT(applet_id, key) DO UPDATE SET value = excluded.value").run(id, key, JSON.stringify(value));
	}

	/** By `<domain>/<key>`. */
	entities(id: number): Map<string, { value: Json; attributes: Json; at: number }> {
		const rows = this.#db.prepare("SELECT domain, key, value, attributes, updated_at FROM applet_entities WHERE applet_id = ?").all(id) as { domain: string; key: string; value: string; attributes: string; updated_at: number }[];
		return new Map(rows.map((row) => [`${row.domain}/${row.key}`, { value: JSON.parse(row.value) as Json, attributes: JSON.parse(row.attributes) as Json, at: row.updated_at }]));
	}

	setEntity(id: number, domain: string, key: string, value: unknown, attributes: unknown): void {
		this.#db
			.prepare("INSERT INTO applet_entities (applet_id, domain, key, value, attributes, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(applet_id, domain, key) DO UPDATE SET value = excluded.value, attributes = excluded.attributes, updated_at = excluded.updated_at")
			.run(id, domain, key, JSON.stringify(value ?? null), JSON.stringify(attributes ?? {}), this.#now());
	}

	// ---- personal fields ----

	fields(id: number, userId: number): Record<string, Json> {
		const row = this.#db.prepare("SELECT fields FROM applet_personal WHERE applet_id = ? AND user_id = ?").get(id, userId) as { fields: string } | undefined;
		return row === undefined ? {} : (JSON.parse(row.fields) as Record<string, Json>);
	}

	setFields(id: number, userId: number, fields: Record<string, unknown>): void {
		this.#db.prepare("INSERT INTO applet_personal (applet_id, user_id, fields) VALUES (?, ?, ?) ON CONFLICT(applet_id, user_id) DO UPDATE SET fields = excluded.fields").run(id, userId, JSON.stringify(fields));
	}

	/** How many people have a field filled in: an empty text or an empty list is not one. */
	filledIn(id: number): number {
		const row = this.#db
			.prepare("SELECT count(*) AS n FROM applet_personal p WHERE applet_id = ? AND EXISTS (SELECT 1 FROM json_each(p.fields) WHERE value NOT IN ('', '[]'))")
			.get(id) as { n: number };
		return row.n;
	}

	// ---- runs ----

	startRun(run: { appletId: number; version: number; trigger: { kind: string; data: unknown }; test: boolean }): number {
		const result = this.#db
			.prepare("INSERT INTO applet_runs (applet_id, version, trigger_kind, trigger_data, test, started_at) VALUES (?, ?, ?, ?, ?, ?)")
			.run(run.appletId, run.version, run.trigger.kind, JSON.stringify(run.trigger.data ?? null), run.test ? 1 : 0, this.#now());
		return Number(result.lastInsertRowid);
	}

	/**
	 * Store how a run ended, and drop the applet's runs beyond the last 200 and the last 20 failures. The last run and
	 * those with a result a person is shown stay.
	 */
	finishRun(runId: number, outcome: RunOutcome, parts: readonly RunPart[]): void {
		const run = this.run(runId);
		if (run === undefined) return; // the applet was deleted while it ran
		this.#db
			.prepare("UPDATE applet_runs SET finished_at = ?, ok = ?, error = ?, value = ?, steps = ?, calls = ?, calls_left_out = ?, log = ?, ai_calls = ?, ai_tokens = ? WHERE id = ?")
			.run(this.#now(), outcome.ok ? 1 : 0, outcome.error ?? null, JSON.stringify(outcome.value), JSON.stringify(outcome.steps), JSON.stringify(outcome.calls), outcome.callsLeftOut, JSON.stringify(outcome.log), outcome.aiCalls, outcome.aiTokens, runId);
		const add = this.#db.prepare("INSERT INTO applet_run_parts (run_id, user_id, ms, ok, error, value, steps, calls, calls_left_out, log, ai_calls, ai_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
		for (const part of parts) add.run(runId, part.userId, part.ms, part.ok ? 1 : 0, part.error ?? null, JSON.stringify(part.value), JSON.stringify(part.steps), JSON.stringify(part.calls), part.callsLeftOut, JSON.stringify(part.log), part.aiCalls, part.aiTokens);
		this.#db
			.prepare(
				`DELETE FROM applet_runs WHERE applet_id = ?1
				AND id NOT IN (SELECT id FROM applet_runs WHERE applet_id = ?1 ORDER BY id DESC LIMIT ${RUNS_KEPT})
				AND id NOT IN (SELECT id FROM applet_runs WHERE applet_id = ?1 AND ok = 0 ORDER BY id DESC LIMIT ${FAILURES_KEPT})
				AND id NOT IN (SELECT max(id) FROM applet_runs WHERE applet_id = ?1 AND NOT ${PERSONAL_RUN})
				AND id NOT IN (SELECT max(r.id) FROM applet_run_parts p JOIN applet_runs r ON r.id = p.run_id WHERE r.applet_id = ?1 AND ${OWN_RESULT} GROUP BY p.user_id)`,
			)
			.run(run.appletId);
	}

	failUnfinished(error: string): void {
		this.#db.prepare("UPDATE applet_runs SET finished_at = ?, ok = 0, error = ? WHERE finished_at IS NULL").run(this.#now(), error);
	}

	run(runId: number): AppletRun | undefined {
		const row = this.#db.prepare("SELECT * FROM applet_runs WHERE id = ?").get(runId) as RunRow | undefined;
		return row === undefined ? undefined : runOf(row);
	}

	/** A person's follow-up does not count: it says nothing about `run`. */
	lastRun(id: number): Pick<AppletRun, "startedAt" | "finishedAt" | "ok"> | undefined {
		const row = this.#db.prepare(`SELECT started_at, finished_at, ok FROM applet_runs WHERE applet_id = ? AND NOT ${PERSONAL_RUN} ORDER BY id DESC LIMIT 1`).get(id) as Pick<RunRow, "started_at" | "finished_at" | "ok"> | undefined;
		if (row === undefined) return undefined;
		return { startedAt: row.started_at, ...(row.finished_at === null ? {} : { finishedAt: row.finished_at, ok: row.ok === 1 }) };
	}

	ordinaryRun(runId: number): OrdinaryRun | undefined {
		return ordinaryOf(this.#db.prepare(`SELECT id, applet_id, ok, error, value FROM applet_runs WHERE id = ? AND ${ORDINARY}`).get(runId) as OrdinaryRow | undefined);
	}

	lastOrdinaryRun(id: number): OrdinaryRun | undefined {
		return ordinaryOf(this.#db.prepare(`SELECT id, applet_id, ok, error, value FROM applet_runs WHERE applet_id = ? AND ${ORDINARY} ORDER BY id DESC LIMIT 1`).get(id) as OrdinaryRow | undefined);
	}

	/** The newest first, older than the run `before`. The steps, calls and logs are not read. */
	runSummaries(id: number, before: number | undefined, limit: number): AppletRunSummary[] {
		const rows = this.#db
			.prepare(
				`SELECT r.id, r.applet_id, r.version, r.trigger_kind, r.trigger_data, r.test, r.started_at, r.finished_at, r.ok, r.error, r.value, r.ai_calls, r.ai_tokens,
					json_array_length(r.steps) AS step_count, count(p.run_id) AS people, count(CASE WHEN p.ok = 0 THEN 1 END) AS failed,
					coalesce(sum(p.ai_calls), 0) AS part_calls, coalesce(sum(p.ai_tokens), 0) AS part_tokens
				FROM applet_runs r LEFT JOIN applet_run_parts p ON p.run_id = r.id
				WHERE r.applet_id = ? AND r.id < ? GROUP BY r.id ORDER BY r.id DESC LIMIT ?`,
			)
			.all(id, before ?? Number.MAX_SAFE_INTEGER, limit) as SummaryRow[];
		return rows.map((row) => {
			const { steps: _steps, calls: _calls, callsLeftOut: _leftOut, log: _log, aiCalls, aiTokens, ...run } = runOf({ ...row, steps: "[]", calls: "[]", calls_left_out: 0, log: "[]" });
			return { ...run, stepCount: row.step_count, parts: { total: row.people, failed: row.failed }, totalAiCalls: aiCalls + row.part_calls, totalAiTokens: aiTokens + row.part_tokens };
		});
	}

	/** In the order they ran. */
	parts(runId: number): RunPart[] {
		const rows = this.#db.prepare("SELECT * FROM applet_run_parts WHERE run_id = ? ORDER BY rowid").all(runId) as PartRow[];
		return rows.map((row) => ({ userId: row.user_id, ms: row.ms, ok: row.ok === 1, ...outcomeOf(row) }));
	}

	/** What the person is shown, see `OWN_RESULT`. */
	ownResult(id: number, userId: number): { value: Json; at: number } | undefined {
		const row = this.#db
			.prepare(
				`SELECT p.value, r.started_at FROM applet_run_parts p JOIN applet_runs r ON r.id = p.run_id WHERE r.applet_id = ? AND p.user_id = ? AND ${OWN_RESULT} ORDER BY r.id DESC LIMIT 1`,
			)
			.get(id, userId) as { value: string; started_at: number } | undefined;
		return row === undefined ? undefined : { value: JSON.parse(row.value) as Json, at: row.started_at };
	}
}
