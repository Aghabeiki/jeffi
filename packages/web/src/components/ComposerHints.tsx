/** The key hints under the composer, and the steer / follow-up toggle while a run is busy. */
export function ComposerHints({ locked, busy, mayStop, steer, coarse, onToggleSteer }: { locked: boolean; busy: boolean; mayStop: boolean; steer: boolean; coarse: boolean; onToggleSteer: () => void }) {
	return (
		<div className="composer-hints">
			{locked ? (
				<span>{mayStop ? "Someone else's turn is running · you can stop it" : "Someone else's turn is running · you can write once it finishes"}</span>
			) : busy ? (
				<button type="button" className={`mode-toggle ${steer ? "on" : ""}`} aria-pressed={steer} onClick={onToggleSteer} title="Steer changes the current run; follow-up waits for it to finish">
					{steer ? "→ steer the current run" : "▸ follow up after this run"}
				</button>
			) : coarse ? (
				<span>
					<b>⏎</b> newline
				</span>
			) : (
				<span>
					<b>⏎</b> send
				</span>
			)}
			{!coarse && !locked && (
				<span className="hide-narrow">
					<b>⇧⏎</b> newline
				</span>
			)}
			<span className="hide-narrow">
				<b>/</b> commands
			</span>
			<span className="hide-narrow">
				<b>↑</b> history
			</span>
			{busy && mayStop && (
				<span className="hide-narrow">
					<b>esc</b> interrupt
				</span>
			)}
		</div>
	);
}
