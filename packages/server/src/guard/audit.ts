// Redacted JSONL audit log: one file per UTC day (`audit-YYYY-MM-DD.jsonl`) in the directory given.
// Lines are redacted when the record is handed over and appended asynchronously, one after the other in the order the
// records came (the daemon's event loop never waits for the disk). `flush()` resolves when everything handed over is on
// disk. Never throws.
import { appendFile, mkdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Json } from "@jeffi/shared/protocol";
import { redactJson } from "./redact.ts";
import type { AuditRecord } from "./types.ts";
import { reportProblem } from "../diagnostics/problem.ts";

export function auditFileName(at: number): string {
	const d = new Date(Number.isFinite(at) ? at : Date.now());
	return `audit-${(Number.isNaN(d.getTime()) ? new Date() : d).toISOString().slice(0, 10)}.jsonl`;
}

/**
 * mkdir -p, one level at a time. Node's `mkdir(..., { recursive: true })` never returns for some
 * paths (e.g. under /proc), and an audit write must never hang the agent.
 */
async function ensureDir(dir: string): Promise<void> {
	const missing: string[] = [];
	let d = resolve(dir);
	for (let i = 0; i < 64; i++) {
		try {
			if (!(await stat(d)).isDirectory()) throw new Error(`${d} is not a directory`);
			break;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
			missing.push(d);
			const up = dirname(d);
			if (up === d) break;
			d = up;
		}
	}
	for (const m of missing.reverse()) {
		try {
			await mkdir(m, { mode: 0o700 });
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
		}
	}
}

export type AuditWriter = ((record: AuditRecord) => void) & { flush: () => Promise<void> };

export function createAuditWriter(dir: string, onError: (message: string, error: unknown) => void = (m, e) => reportProblem("error", "audit_write_failed", {}, m, e)): AuditWriter {
	let made = false;
	let tail: Promise<void> = Promise.resolve();
	const fail = (e: unknown) => {
		try {
			onError(`[guard] audit write failed: ${e instanceof Error ? e.message : String(e)}`, e);
		} catch {
			// nothing left to report to
		}
	};
	const write = (record: AuditRecord): void => {
		let line: string;
		try {
			line = `${JSON.stringify(redactJson(record as unknown as Json))}\n`;
		} catch (e) {
			fail(e);
			return;
		}
		const file = join(dir, auditFileName(record.at));
		tail = tail.then(async () => {
			try {
				if (!made) {
					await ensureDir(dir);
					made = true;
				}
				await appendFile(file, line, { mode: 0o600 });
			} catch (e) {
				made = false;
				fail(e);
			}
		});
	};
	return Object.assign(write, { flush: () => tail });
}
