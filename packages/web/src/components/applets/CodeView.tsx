/**
 * Code as it is, to read before it is approved: numbered lines, a long one wrapped so that nothing is out of sight. The
 * numbers are drawn by CSS and a line's end is its own text, so a selection copies the code alone.
 */
import { type CodeToken, marked } from "./code-lib.ts";
import "./code.css";

export const Tokens = ({ tokens }: { tokens: CodeToken[] }) =>
	tokens.map((t, i) =>
		t.kind === "plain" ? (
			t.text
		) : (
			<span key={i} className={`code-${t.kind}`}>
				{t.text}
			</span>
		),
	);

/** A text the agent wrote, with what would not show marked as in the code. */
export const Said = ({ children }: { children: string }) => <Tokens tokens={marked({ kind: "plain", text: children })} />;

export function CodeView({ lines, label }: { lines: CodeToken[][]; label: string }) {
	return (
		<div className="code-view" role="region" aria-label={label} tabIndex={0}>
			<pre>
				<code>
					{lines.map((tokens, i) => (
						<span key={i} className="code-line" data-line={i + 1}>
							<Tokens tokens={tokens} />
							{i < lines.length - 1 && "\n"}
						</span>
					))}
				</code>
			</pre>
		</div>
	);
}
