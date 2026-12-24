/**
 * What a secret must never reach, read straight from disk: the guard's audit log files (`<data>/audit`), every table of
 * `jeffi.sqlite` except the secret store itself, and, once a secret was removed, the raw bytes of the database and its WAL.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

function readAuditFiles(dataDir: string): string {
	const dir = join(dataDir, "audit");
	if (!existsSync(dir)) return "";
	return readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isFile())
		.map((e) => readFileSync(join(dir, e.name)).toString("latin1"))
		.join("\n");
}

/**
 * Every file of the guard's audit log, as text. The log is written in the background, so this waits: for `expected` to
 * appear, or (without it) for the text to stop changing, so a "never contains" check does not pass on a log that is
 * not on disk yet.
 */
export async function auditFilesText(dataDir: string, expected?: string): Promise<string> {
	const deadline = Date.now() + 3000;
	let text = readAuditFiles(dataDir);
	let steady = 0;
	while (Date.now() < deadline) {
		if (expected !== undefined ? text.includes(expected) : steady >= 3) return text;
		await new Promise((resolve) => setTimeout(resolve, 25));
		const next = readAuditFiles(dataDir);
		steady = next === text ? steady + 1 : 0;
		text = next;
	}
	return text;
}

/** Every row of every table except `secrets` (the one place a secret is held while it is set). */
export function tablesTextWithoutSecrets(db: DatabaseSync): string {
	const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name).filter((n) => n !== "secrets");
	return tables.map((name) => `${name}: ${JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all(), (_k, v: unknown) => (typeof v === "bigint" ? Number(v) : v))}`).join("\n");
}

/** The raw bytes of the database file and its WAL (a removed secret must be gone from them too). */
export function databaseBytes(dataDir: string): string {
	return ["jeffi.sqlite", "jeffi.sqlite-wal"]
		.map((name) => join(dataDir, name))
		.filter((path) => existsSync(path))
		.map((path) => readFileSync(path).toString("latin1"))
		.join("\n");
}

/** Where a secret that is still set must not be: the guard audit log and every table but `secrets`. */
export async function everywhereButSecrets(dataDir: string, db: DatabaseSync): Promise<string> {
	return `${await auditFilesText(dataDir)}\n${tablesTextWithoutSecrets(db)}`;
}

/** Where a secret that was removed must not be: all of the above and the raw database bytes. */
export async function everywhereAfterRemoval(dataDir: string, db: DatabaseSync): Promise<string> {
	return `${await everywhereButSecrets(dataDir, db)}\n${databaseBytes(dataDir)}`;
}
