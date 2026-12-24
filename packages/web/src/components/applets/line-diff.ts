/**
 * What changed between two lists of lines, for the review of an update. Every line of both is in the result: nothing is
 * folded or left out. Where comparing would take too long, the whole old text is removed and the whole new one added.
 */

export interface DiffRow {
	kind: "same" | "add" | "del";
	/** The line in the old list and in the new one, from 0. */
	a?: number;
	b?: number;
}

export interface Diff {
	rows: DiffRow[];
	added: number;
	removed: number;
	/** Not compared line by line. */
	whole: boolean;
}

/** Cells of the table: about 2000 changed lines against 2000. */
const MAX_CELLS = 4_000_000;

/** A code's lines, each with the line end it has, split where `codeLines` splits. */
export function rawLines(code: string): string[] {
	const parts = code.split(/(\r\n|[\n\r\u2028\u2029])/);
	const lines: string[] = [];
	for (let i = 0; i < parts.length; i += 2) lines.push(parts[i]! + (parts[i + 1] ?? ""));
	// A last line end does not make one more line.
	if (lines.length > 1 && lines.at(-1) === "") lines.pop();
	return lines;
}

/** For each cell, how many lines `a` from `i` and `b` from `j` have in common. */
function common(a: Int32Array, b: Int32Array): Int32Array {
	const width = b.length + 1;
	const table = new Int32Array((a.length + 1) * width);
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
		}
	}
	return table;
}

export function diffLines(before: readonly string[], after: readonly string[]): Diff {
	let head = 0;
	while (head < before.length && head < after.length && before[head] === after[head]) head++;
	let tail = 0;
	while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
	const n = before.length - head - tail;
	const m = after.length - head - tail;
	const rows: DiffRow[] = [];
	const same = (a: number, b: number) => rows.push({ kind: "same", a, b });
	const del = (a: number) => rows.push({ kind: "del", a });
	const add = (b: number) => rows.push({ kind: "add", b });
	const whole = n > 0 && m > 0 && (n + 1) * (m + 1) > MAX_CELLS;
	if (whole) {
		before.forEach((_, a) => del(a));
		after.forEach((_, b) => add(b));
		return { rows, added: after.length, removed: before.length, whole };
	}
	for (let i = 0; i < head; i++) same(i, i);
	// Lines as numbers, so that long ones are read once, not once for each cell.
	const ids = new Map<string, number>();
	const idOf = (line: string) => ids.get(line) ?? ids.set(line, ids.size).size - 1;
	const a = Int32Array.from({ length: n }, (_, i) => idOf(before[head + i]!));
	const b = Int32Array.from({ length: m }, (_, i) => idOf(after[head + i]!));
	const table = common(a, b);
	const width = m + 1;
	let added = 0;
	let removed = 0;
	for (let i = 0, j = 0; i < n || j < m; ) {
		if (i < n && j < m && a[i] === b[j]) same(head + i++, head + j++);
		else if (i < n && (j === m || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) {
			del(head + i++);
			removed++;
		} else {
			add(head + j++);
			added++;
		}
	}
	for (let i = tail; i > 0; i--) same(before.length - i, after.length - i);
	return { rows, added, removed, whole };
}

const END = /(\r\n|[\n\r\u2028\u2029])$/;
const END_NAME: Record<string, string> = { "": "no line end", "\n": "LF", "\r\n": "CRLF", "\r": "CR", "\u2028": "U+2028", "\u2029": "U+2029" };

/**
 * The mark of each row whose line differs from a removed or added one only by how it ends, which would not show
 * otherwise. By the row's place.
 */
export function endMarks(rows: readonly DiffRow[], before: readonly string[], after: readonly string[]): Map<number, string> {
	const parts = (row: DiffRow) => {
		const line = row.kind === "del" ? before[row.a!]! : after[row.b!]!;
		const end = END.exec(line)?.[0] ?? "";
		return { text: line.slice(0, line.length - end.length), end };
	};
	/** The ends each removed and each added text has. */
	const ends = { del: new Map<string, Set<string>>(), add: new Map<string, Set<string>>() };
	for (const row of rows) {
		if (row.kind === "same") continue;
		const { text, end } = parts(row);
		ends[row.kind].set(text, (ends[row.kind].get(text) ?? new Set()).add(end));
	}
	const marks = new Map<number, string>();
	rows.forEach((row, i) => {
		if (row.kind === "same") return;
		const { text, end } = parts(row);
		const other = ends[row.kind === "del" ? "add" : "del"].get(text);
		if (other && !other.has(end)) marks.set(i, `⟨${END_NAME[end]}⟩`);
	});
	return marks;
}
