import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { type AnsiLine, clipLines, parseAnsi } from "../lib/ansi.ts";
import { type DiffFile, diffStats, parseUnifiedDiff } from "../lib/diff.ts";

function Line({ line }: { line: AnsiLine }) {
	if (line.length === 0) return <span className="out-line">{"​"}</span>;
	return (
		<span className="out-line">
			{line.map((s, i) => {
				if (!s.style) return <span key={i}>{s.text}</span>;
				const st = s.style;
				const fg = st.inverse ? (st.bg ?? "var(--bg)") : st.fg;
				const bg = st.inverse ? (st.fg ?? "var(--text)") : st.bg;
				return (
					<span
						key={i}
						style={{
							color: fg,
							backgroundColor: bg,
							fontWeight: st.bold ? 650 : undefined,
							opacity: st.dim ? 0.65 : undefined,
							fontStyle: st.italic ? "italic" : undefined,
							textDecoration: st.underline ? "underline" : undefined,
						}}
					>
						{s.text}
					</span>
				);
			})}
		</span>
	);
}

/** Trim trailing empty lines (a final newline is not an extra line). */
function trimEnd(lines: AnsiLine[]): AnsiLine[] {
	let n = lines.length;
	while (n > 0 && lines[n - 1]!.every((s) => s.text.trim() === "")) n--;
	return n === lines.length ? lines : lines.slice(0, n);
}

export interface OutputBlockProps {
	text: string;
	/** Rows on the screen shown before "… +N lines": a long line that wraps counts as many. */
	preview?: number;
	/** Show the tail instead of the head (live output). */
	tail?: boolean;
	error?: boolean;
	empty?: string;
}

/** How many of the lines in `pre` show whole in `rows` rows; undefined when all of them take at most `fits`. */
function wholeLines(pre: HTMLElement, rows: number, fits: number, tail: boolean): number | undefined {
	const row = Number.parseFloat(getComputedStyle(pre).lineHeight);
	const heights = [...pre.children].map((line) => Math.round(line.getBoundingClientRect().height / row));
	if (heights.reduce((sum, h) => sum + h, 0) <= fits) return undefined;
	let whole = 0;
	let used = 0;
	for (const h of tail ? heights.toReversed() : heights) {
		used += h;
		if (used > rows) break;
		whole++;
	}
	return whole;
}

/** Tool output: ANSI-aware, collapsed to a few rows whatever the width, expandable. */
export const OutputBlock = memo(function OutputBlock({ text, preview = 4, tail = false, error = false, empty = "(no output)" }: OutputBlockProps) {
	const lines = useMemo(() => trimEnd(parseAnsi(text)), [text]);
	const clip = useMemo(() => clipLines(lines, preview, tail), [lines, preview, tail]);
	const [open, setOpen] = useState(false);
	// Before it is measured, only what the text itself says: more lines than fit.
	const [whole, setWhole] = useState<number | undefined>(clip === lines ? undefined : clip.length);
	const pre = useRef<HTMLPreElement>(null);

	// Measured before it is painted, and again when the width changes.
	useLayoutEffect(() => {
		const el = pre.current;
		if (!el || open) return;
		// One row over is shown, unless there is a button already.
		const measure = () => setWhole(clip === lines ? wholeLines(el, preview, preview + 1, tail) : (wholeLines(el, preview, preview, tail) ?? clip.length));
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, [clip, lines, open, preview, tail]);

	if (lines.length === 0) return <div className="out out-empty">{empty}</div>;
	const collapsible = whole !== undefined;
	const hidden = lines.length - (whole ?? lines.length);
	const toggle = () => {
		flushSync(() => setOpen(!open));
		// Collapsed from far down: back to the call, not to wherever the chat now happens to be.
		if (open) pre.current?.closest(".tool")?.scrollIntoView({ block: "nearest" });
	};
	// One long line has no number of lines to tell.
	const count = whole === 0 || hidden < 2 ? `${lines.reduce((n, l) => n + l.reduce((m, s) => m + s.text.length, 0), 0).toLocaleString("en-US")} characters` : `+${hidden} lines`;
	return (
		<div className={`out ${error ? "out-error" : ""}`}>
			{collapsible && tail && !open && <div className="out-more out-more-top">… {whole === 0 || hidden < 2 ? count : `${hidden} earlier lines`}</div>}
			<pre ref={pre} className={`out-pre${collapsible && !open ? ` out-clip${tail ? " out-clip-tail" : ""}` : ""}`} style={{ "--rows": preview } as React.CSSProperties}>
				{(open ? lines : clip).map((l, i) => (
					<Line key={i} line={l} />
				))}
			</pre>
			{collapsible && (
				<button type="button" className={`out-more${open ? " out-less" : ""}`} onClick={toggle} aria-expanded={open}>
					{open ? "collapse" : tail ? "show all" : `… ${count}`}
					<span className="out-more-hint">{open ? "" : " (click to expand)"}</span>
				</button>
			)}
		</div>
	);
});

function DiffFileView({ file, maxLines }: { file: DiffFile; maxLines: number }) {
	const [open, setOpen] = useState(false);
	const all = file.hunks.flatMap((h, hi) => [
		...(hi > 0 ? [{ kind: "gap" as const, key: `g${hi}` }] : []),
		...h.lines.map((l, li) => ({ ...l, key: `${hi}:${li}` })),
	]);
	const hidden = all.length - maxLines;
	const shown = open || hidden <= 2 ? all : all.slice(0, maxLines);
	const width = String(Math.max(...file.hunks.flatMap((h) => h.lines.map((l) => Math.max(l.oldNo ?? 0, l.newNo ?? 0))), 1)).length;
	return (
		<div className="diff-file">
			<div className="diff-table" role="table" aria-label={`Diff of ${file.newPath ?? file.oldPath ?? "file"}`} style={{ "--ln-w": `${width + 1}ch` } as React.CSSProperties}>
				{shown.map((l) =>
					l.kind === "gap" ? (
						<div key={l.key} className="diff-gap" role="row">
							⋮
						</div>
					) : (
						<div key={l.key} className={`diff-line diff-${l.kind}`} role="row">
							<span className="diff-ln" aria-hidden="true">
								{l.kind === "add" ? l.newNo : l.kind === "del" ? l.oldNo : l.kind === "ctx" ? l.newNo : ""}
							</span>
							<span className="diff-sign" aria-label={l.kind === "add" ? "added" : l.kind === "del" ? "removed" : undefined}>
								{l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}
							</span>
							<span className="diff-text">{l.text || "​"}</span>
						</div>
					),
				)}
			</div>
			{hidden > 2 && (
				<button type="button" className="out-more" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
					{open ? "collapse" : `… +${hidden} lines`}
				</button>
			)}
		</div>
	);
}

export const DiffView = memo(function DiffView({ diff, maxLines = 24 }: { diff: string; maxLines?: number }) {
	const files = useMemo(() => parseUnifiedDiff(diff), [diff]);
	if (files.length === 0) return <OutputBlock text={diff} />;
	return (
		<div className="diff">
			{files.map((f, i) => (
				<DiffFileView key={i} file={f} maxLines={maxLines} />
			))}
		</div>
	);
});

export function diffSummary(diff: string): { path?: string; added: number; removed: number } {
	const files = parseUnifiedDiff(diff);
	const { added, removed } = diffStats(files);
	return { path: files[0]?.newPath ?? files[0]?.oldPath, added, removed };
}
