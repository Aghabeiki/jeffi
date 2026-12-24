/**
 * The events on this machine: `<data>/logs/diagnostics-<UTC day>-<part>.jsonl`, 7 days, at most 50 MB in all, the oldest
 * removed first. Lines are appended one after the other without anyone waiting for the disk.
 */
import { appendFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";

const DAYS = 7;
const NAME = /^diagnostics-(\d{4}-\d{2}-\d{2})-(\d{4,})\.jsonl$/;

export type LogLimits = { maxBytes: number; partBytes: number };
const LIMITS: LogLimits = { maxBytes: 50 * 1024 * 1024, partBytes: 5 * 1024 * 1024 };

const logsDir = (dataDir: string): string => join(dataDir, "logs");
const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);
const fileName = (day: string, part: number): string => `diagnostics-${day}-${String(part).padStart(4, "0")}.jsonl`;

/** The log files, oldest first. */
async function logFiles(dir: string): Promise<{ name: string; day: string; part: number; bytes: number }[]> {
	const names = await readdir(dir).catch(() => []);
	const files = await Promise.all(
		names.map(async (name) => {
			const match = NAME.exec(name);
			return match === null ? [] : [{ name, day: match[1]!, part: Number(match[2]), bytes: (await stat(join(dir, name))).size }];
		}),
	);
	return files.flat().sort((a, b) => a.day.localeCompare(b.day) || a.part - b.part);
}

export class LogFiles {
	readonly #dir: string;
	readonly #limits: LogLimits;
	#open: { day: string; part: number; bytes: number } | undefined;
	#tail: Promise<void> = Promise.resolve();

	constructor(dataDir: string, limits: LogLimits = LIMITS) {
		this.#dir = logsDir(dataDir);
		this.#limits = limits;
	}

	append(at: number, line: string): void {
		this.#tail = this.#tail.then(() => this.#write(at, `${line}\n`)).catch((error: unknown) => {
			this.#open = undefined;
			// Not console: its errors are events, and this one could not be written either.
			process.stderr.write(`[diagnostics] log write failed: ${(error as NodeJS.ErrnoException).code ?? "unknown"}\n`);
		});
	}

	/** Resolves once everything appended so far is on disk. */
	flush(): Promise<void> {
		return this.#tail;
	}

	async #write(at: number, line: string): Promise<void> {
		const day = dayOf(at);
		const size = Buffer.byteLength(line);
		let open = this.#open;
		if (open === undefined || open.day !== day || open.bytes + size > this.#limits.partBytes) {
			await mkdir(this.#dir, { recursive: true, mode: 0o700 });
			const last = (await logFiles(this.#dir)).filter((file) => file.day === day).at(-1);
			open = last === undefined ? { day, part: 1, bytes: 0 } : last.bytes + size > this.#limits.partBytes ? { day, part: last.part + 1, bytes: 0 } : { day, part: last.part, bytes: last.bytes };
			await this.#prune(at, fileName(day, open.part));
			this.#open = open;
		}
		await appendFile(join(this.#dir, fileName(open.day, open.part)), line, { mode: 0o600 });
		open.bytes += size;
	}

	/** Drop files older than 7 days, then the oldest until the file about to grow still fits under the total. */
	async #prune(at: number, current: string): Promise<void> {
		const oldest = dayOf(at - (DAYS - 1) * 86_400_000);
		const files = (await logFiles(this.#dir)).filter((file) => file.name !== current);
		let total = files.reduce((sum, file) => sum + file.bytes, 0);
		for (const file of files) {
			if (file.day >= oldest && total <= this.#limits.maxBytes - this.#limits.partBytes) break;
			await rm(join(this.#dir, file.name), { force: true });
			total -= file.bytes;
		}
	}
}

/** **Download logs**: every file, oldest first, as one JSON Lines file. The caller has checked that an admin asks. */
export async function sendLogs(dataDir: string, res: ServerResponse): Promise<void> {
	const dir = logsDir(dataDir);
	const files = await logFiles(dir);
	res.writeHead(200, {
		"Content-Type": "application/x-ndjson; charset=utf-8",
		"Content-Disposition": `attachment; filename="jeffi-logs-${dayOf(Date.now())}.jsonl"`,
		"Cache-Control": "no-store",
	});
	// A file removed by the limits since the list was read is skipped.
	for (const file of files) res.write(await readFile(join(dir, file.name)).catch(() => ""));
	res.end();
}
