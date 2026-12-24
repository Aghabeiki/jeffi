/** The messages queued behind a running turn, each withdrawable by the person who may steer the run. */
import type { Live } from "@jeffi/shared/protocol";

export function ComposerQueue({ queue, canWithdraw, onWithdraw }: { queue: Live["queue"]; canWithdraw: boolean; onWithdraw: (id: string) => void }) {
	return (
		<ul className="queue" aria-label="Queued messages">
			{queue.map((q) => (
				<li key={q.id} className="queued">
					<span className="queued-tag">{q.mode === "steer" ? "steer" : "queued"}</span>
					<span className="queued-text">{q.text}</span>
					{canWithdraw && (
						<button type="button" className="queued-x" aria-label={`Withdraw queued message: ${q.text}`} onClick={() => onWithdraw(q.id)}>
							withdraw ✕
						</button>
					)}
				</li>
			))}
		</ul>
	);
}
