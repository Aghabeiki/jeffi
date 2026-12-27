import type { ApprovalChange, ApprovalRequest } from "@jeffi/shared/protocol";
import { useEffect, useRef, useState } from "react";
import { TOGGLE_ATTR } from "../lib/focus.ts";
import { diffLines, rawLines } from "./applets/line-diff.ts";

const SIGN = { same: " ", add: "+", del: "-" } as const;
const KIND = { same: "ctx", add: "add", del: "del" } as const;

/** The lines of one change: what goes, what comes, with the lines both have between them. */
function rows({ before, after, unchanged }: ApprovalChange): { kind: keyof typeof SIGN; text: string }[] {
	const lines = (text: string | undefined) => (text === undefined ? [] : rawLines(text).map((l) => l.replace(/\r?\n$/, "")));
	const old = lines(before);
	const now = lines(after);
	if (unchanged === true) return now.map((text) => ({ kind: "same" as const, text }));
	// Two hidden values read the same: it still is a change, so both sides are shown.
	if (before === after) return [...old.map((text) => ({ kind: "del" as const, text })), ...now.map((text) => ({ kind: "add" as const, text }))];
	return diffLines(old, now).rows.map((row) => ({ kind: row.kind, text: row.kind === "add" ? now[row.b!]! : old[row.a!]! }));
}

interface More {
	below: boolean;
	long: boolean;
}

/** What one observation of the mark at the end of the list says. A list that is not laid out (a hidden card) says nothing. */
export function observed(was: More, entry: { isIntersecting: boolean; rootBounds: { height: number } | null }): More {
	if (!entry.rootBounds?.height) return was;
	const below = !entry.isIntersecting;
	return { below, long: was.long || below };
}

/**
 * Whether a scrolling list goes on below what is in sight (`below`), and whether it ever did (`long`), told by an observer
 * of the mark at its end.
 */
function useMoreBelow() {
	const list = useRef<HTMLOListElement>(null);
	const end = useRef<HTMLLIElement>(null);
	const [state, setState] = useState({ below: false, long: false });
	useEffect(() => {
		if (typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver(
			// The last one is how it is now.
			(entries) => setState((was) => observed(was, entries.at(-1)!)),
			{ root: list.current },
		);
		observer.observe(end.current!);
		return () => observer.disconnect();
	}, []);
	return { list, end, ...state };
}

/**
 * What a call changes, place by place. Long lists scroll inside and say that they go on; `cut` says that a long text is
 * shortened.
 */
export function ApprovalChanges({ changes, cut }: { changes: NonNullable<ApprovalRequest["changes"]>; cut: boolean }) {
	const { list, end, below, long } = useMoreBelow();
	const places = changes.map(rows);
	const lines = places.reduce((sum, place) => sum + place.length, 0);
	return (
		<div className="approval-changes" data-testid="approval-changes">
			{/* Focusable to scroll by keyboard; the card's own keys leave it alone. */}
			<ol ref={list} className={`changes-list${below ? " changes-more" : ""}`} tabIndex={0} aria-label={`${changes.length} ${changes.length === 1 ? "change" : "changes"}`} {...{ [TOGGLE_ATTR]: "" }}>
				{changes.map((change, i) => (
					<li key={i}>
						<div className="change-where">{change.where}</div>
						<div className="diff change-lines">
							{places[i]!.map((row, n) => (
								<div key={n} className={`diff-line diff-${KIND[row.kind]}`}>
									<span className="diff-sign" aria-label={row.kind === "add" ? "added" : row.kind === "del" ? "removed" : undefined}>
										{SIGN[row.kind]}
									</span>
									<span className="diff-text">{row.text || "\u200b"}</span>
								</div>
							))}
						</div>
					</li>
				))}
				<li ref={end} className="changes-end" aria-hidden="true" />
			</ol>
			{/* Keeps its place once the end is reached, so nothing moves. */}
			{long && <div className={`changes-length dim small${below ? "" : " changes-read"}`}>{lines} lines, scroll to read all</div>}
			{cut && <div className="changes-cut amber small">Some long texts are shortened on this card.</div>}
		</div>
	);
}
