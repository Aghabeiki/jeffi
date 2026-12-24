import type { FormattedShell } from "@jeffi/shared/protocol";
import { useId, useState } from "react";
import { TOGGLE_ATTR } from "../lib/focus.ts";

/** Lines shown before the "Show all" toggle appears. */
const COLLAPSED_LINES = 3;

/** The formatted lines when there is more than one; a one-line command keeps the plain markup. */
export function multiLine(formatted: FormattedShell | undefined): FormattedShell | undefined {
	return formatted && formatted.lines.length > 1 ? formatted : undefined;
}

function Lines({ formatted, count }: { formatted: FormattedShell; count: number }) {
	return (
		<>
			{formatted.lines.slice(0, count).map((line, i) => (
				<code key={i} className="sh-line">
					{line.map((t, j) => (t.kind === "plain" ? t.text : <span key={j} className={`sh-${t.kind}`}>{t.text}</span>))}
				</code>
			))}
		</>
	);
}

/** The command of an approval card: the formatted lines (3 shown, the rest behind a toggle), or the raw text. */
export function ShellCommand({ command, formatted }: { command: string; formatted?: FormattedShell }) {
	const [open, setOpen] = useState(false);
	const id = useId();
	const multi = multiLine(formatted);
	if (!multi) {
		return (
			<pre className="approval-cmd">
				<code>{command}</code>
			</pre>
		);
	}
	const total = multi.lines.length;
	const long = total > COLLAPSED_LINES;
	const shown = long && !open ? COLLAPSED_LINES : total;
	return (
		<div className="approval-cmd approval-cmd-fmt" data-testid="approval-cmd-lines">
			<div id={id} className={`sh-lines ${open ? "sh-open" : ""}`} data-lines={shown}>
				<Lines formatted={multi} count={shown} />
			</div>
			{long && (
				<div className="sh-foot">
					<button type="button" className="sh-toggle" {...{ [TOGGLE_ATTR]: "" }} aria-expanded={open} aria-controls={id} onClick={() => setOpen((x) => !x)}>
						{open ? "Show fewer lines" : `Show all ${total} lines`}
					</button>
					{open && <span className="sh-count dim">{total} lines</span>}
				</div>
			)}
		</div>
	);
}

/** One batch row's formatted command, shown under the row when its toggle is open. */
export function RowCommand({ formatted, id }: { formatted: FormattedShell; id?: string }) {
	return (
		<div id={id} className="approval-cmd approval-cmd-fmt batch-cmd" data-testid="batch-row-cmd">
			<div className="sh-lines sh-open">
				<Lines formatted={formatted} count={formatted.lines.length} />
			</div>
			<div className="sh-foot"><span className="sh-count dim">{formatted.lines.length} lines</span></div>
		</div>
	);
}
