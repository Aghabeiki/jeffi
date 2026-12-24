/**
 * A body as it changes: every line of the old and the new one, a removed line marked − and an added one +. Lines wrap,
 * numbers and signs are drawn by CSS as in `CodeView`, and the colours of the words are only a guess.
 */
import { useMemo } from "react";
import { codeLines } from "./code-lib.ts";
import { Tokens } from "./CodeView.tsx";
import { diffLines, endMarks, rawLines } from "./line-diff.ts";
import { SIGN } from "./review-lib.ts";
import "./code.css";

export function DiffCode({ before, after, label }: { before: string | undefined; after: string | undefined; label: string }) {
	const { diff, marks, old, now } = useMemo(() => {
		const a = before === undefined ? [] : rawLines(before);
		const b = after === undefined ? [] : rawLines(after);
		const diff = diffLines(a, b);
		// Each body is read as a whole, so that a string or comment over several lines keeps its colour.
		return { diff, marks: endMarks(diff.rows, a, b), old: codeLines(before ?? ""), now: codeLines(after ?? "") };
	}, [before, after]);
	return (
		<>
			{diff.whole && <p className="diff-whole amber small">Too long to compare line by line: the whole old text, then the whole new one.</p>}
			<div className="code-view diff-view" role="region" aria-label={label} tabIndex={0}>
				<pre>
					<code>
						{diff.rows.map((row, i) => (
							<span key={i} className={`code-line diff-${row.kind}`} data-old={row.a === undefined ? "" : row.a + 1} data-new={row.b === undefined ? "" : row.b + 1} data-sign={SIGN[row.kind] || " "}>
								{row.kind !== "same" && <span className="sr-only diff-word">{row.kind === "add" ? "added: " : "removed: "}</span>}
								<Tokens tokens={row.b === undefined ? old[row.a!]! : now[row.b]!} />
								{marks.has(i) && <span className="code-mark">{marks.get(i)}</span>}
								{i < diff.rows.length - 1 && "\n"}
							</span>
						))}
					</code>
				</pre>
			</div>
		</>
	);
}
