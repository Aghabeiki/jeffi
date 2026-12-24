import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Every file under `dir` (recursively) as text: sqlite and its -wal, audit JSONL, known_hosts... `skip`: subtrees left
 * out, e.g. <data>/bw, where the fake `bw` keeps its own plaintext state (the real bw's store there is encrypted).
 */
export function allFilesText(dir: string, skip: string[] = [], skipFile: (name: string) => boolean = () => false): string {
	let out = "";
	for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
		if (!entry.isFile() || skipFile(entry.name)) continue;
		if (skip.some((s) => entry.parentPath === s || entry.parentPath.startsWith(`${s}/`))) continue;
		try {
			out += readFileSync(join(entry.parentPath, entry.name)).toString("latin1");
		} catch {
			/* vanished */
		}
	}
	return out;
}

/** The fake `bw` test double keeps its own fixture state (which holds the test password) beside the server's bw data; skip only those. */
export const fakeBwFile = (name: string): boolean => name.startsWith("fake-bw");
