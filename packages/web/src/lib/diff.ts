/** Unified diff parsing for display: files → hunks → numbered lines. */

export interface DiffLine {
	kind: "add" | "del" | "ctx" | "note";
	text: string;
	oldNo?: number;
	newNo?: number;
}

export interface DiffHunk {
	header: string;
	/** Text after the second @@, e.g. the enclosing function. */
	section: string;
	lines: DiffLine[];
}

export interface DiffFile {
	oldPath?: string;
	newPath?: string;
	hunks: DiffHunk[];
	added: number;
	removed: number;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

function cleanPath(p: string): string | undefined {
	const s = p.replace(/\t.*$/, "").trim();
	if (s === "/dev/null") return undefined;
	return s.replace(/^[ab]\//, "");
}

export function parseUnifiedDiff(diff: string): DiffFile[] {
	const files: DiffFile[] = [];
	let file: DiffFile | undefined;
	let hunk: DiffHunk | undefined;
	let oldNo = 0;
	let newNo = 0;
	// Lines the current hunk header announced and that have not been seen yet.
	let oldLeft = 0;
	let newLeft = 0;

	const startFile = () => {
		file = { hunks: [], added: 0, removed: 0 };
		files.push(file);
		hunk = undefined;
		return file;
	};

	const lines = diff.replace(/\r\n/g, "\n").split("\n");
	if (lines[lines.length - 1] === "") lines.pop();

	for (const raw of lines) {
		const inHunk = hunk !== undefined && (oldLeft > 0 || newLeft > 0);
		if (!inHunk) {
			if (raw.startsWith("diff --git ") || raw.startsWith("Index: ")) {
				startFile();
				continue;
			}
			if (raw.startsWith("--- ")) {
				const f = !file || file.hunks.length > 0 || file.oldPath !== undefined ? startFile() : file;
				f.oldPath = cleanPath(raw.slice(4)) ?? "/dev/null";
				continue;
			}
			if (raw.startsWith("+++ ") && file && file.hunks.length === 0) {
				file.newPath = cleanPath(raw.slice(4));
				if (file.oldPath === "/dev/null") file.oldPath = undefined;
				continue;
			}
			const m = HUNK.exec(raw);
			if (m) {
				oldNo = Number(m[1]);
				newNo = Number(m[3]);
				oldLeft = m[2] === undefined ? 1 : Number(m[2]);
				newLeft = m[4] === undefined ? 1 : Number(m[4]);
				hunk = { header: raw, section: m[5] ?? "", lines: [] };
				(file ?? startFile()).hunks.push(hunk);
				continue;
			}
			if (hunk && raw.startsWith("\\")) hunk.lines.push({ kind: "note", text: raw });
			continue; // preamble: index lines, mode lines…
		}
		const h = hunk!;
		const f = file!;
		const tag = raw[0];
		const text = raw.slice(1);
		if (tag === "+") {
			h.lines.push({ kind: "add", text, newNo: newNo++ });
			newLeft--;
			f.added++;
		} else if (tag === "-") {
			h.lines.push({ kind: "del", text, oldNo: oldNo++ });
			oldLeft--;
			f.removed++;
		} else if (tag === "\\") {
			h.lines.push({ kind: "note", text: raw });
		} else {
			h.lines.push({ kind: "ctx", text: tag === " " ? text : raw, oldNo: oldNo++, newNo: newNo++ });
			oldLeft--;
			newLeft--;
		}
	}
	return files;
}

export function diffStats(files: DiffFile[]): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const f of files) {
		added += f.added;
		removed += f.removed;
	}
	return { added, removed };
}
