import { useAppState, useServerNow } from "../hooks.ts";
import { formatElapsed, formatTokens } from "../lib/format.ts";
import { useAuth } from "../state/auth.ts";
import { approvalWait, runAccess } from "../state/store.ts";
import { Kbd, Spinner } from "./bits.tsx";

const VERBS = ["Thinking", "Checking", "Working", "Inspecting", "Tracing", "Looking", "Pondering"];

function verbFor(seed: number): string {
	return VERBS[Math.abs(Math.floor(seed / 997)) % VERBS.length]!;
}

/** The live line above the input: glyph, verb, elapsed, tokens, how to interrupt. */
export function StatusLine() {
	const live = useAppState((s) => s.conv?.live);
	const status = live?.status ?? "idle";
	const busy = status === "running" || status === "waiting_approval" || !!live?.compacting;
	const now = useServerNow(250, busy);
	const auth = useAuth();
	// The hint is Esc's: it stops the run only for the person who may.
	const mayStop = runAccess(live?.runOwner, auth.role).stop;

	if (!live || !busy) return <div className="statusline statusline-idle" aria-hidden="true" />;

	const elapsed = live.startedAt ? formatElapsed(now - live.startedAt) : null;
	// Tokens of this run, from the server (survives a reload mid-run).
	const tokens = live.runUsage?.outputTokens ?? 0;

	if (live.compacting) {
		return (
			<div className="statusline" role="status">
				<Spinner className="accent" />
				<span className="status-verb">Compacting conversation…</span>
			</div>
		);
	}

	if (status === "waiting_approval") {
		const wait = approvalWait(live.approvals);
		const hasStanding = live.approvals.some((a) => a.grant !== undefined && a.vault?.perUse !== true && !a.firstContact);
		return (
			<div className="statusline" role="status">
				<span className="amber status-glyph" aria-hidden="true">
					⚠
				</span>
				<span className="status-verb amber">{wait.text}</span>
				<span className={`status-meta${elapsed ? "" : " hide-narrow"}`}>
					({elapsed ?? ""}
					{wait.answerable && (
						<span className="hide-narrow">
							{elapsed ? " · " : ""}
							<Kbd>1</Kbd>/{hasStanding ? <><Kbd>2</Kbd>/</> : null}<Kbd>3</Kbd> to answer
						</span>
					)}
					)
				</span>
			</div>
		);
	}

	if (live.retry) {
		const inS = Math.max(0, Math.ceil((live.retry.at - now) / 1000));
		return (
			<div className="statusline" role="status" data-testid="statusline-retry">
				<Spinner className="amber" />
				<span className="status-verb amber">{inS > 0 ? `Retrying in ${inS}s` : "Retrying…"}</span>
				<span className="status-meta">
					(attempt {live.retry.attempt}
					{live.retry.error ? ` · ${live.retry.error}` : ""}
					{mayStop && (
						<span className="hide-narrow">
							{" · "}
							<Kbd>esc</Kbd> to interrupt
						</span>
					)}
					)
				</span>
			</div>
		);
	}

	const runningTool = live.tools.find((t) => t.state === "running");
	return (
		<div className="statusline" role="status" aria-live="off">
			<Spinner className="accent" />
			<span className="status-verb accent">{verbFor(live.startedAt ?? 0)}…</span>
			<span className="status-meta">
				({elapsed}
				{tokens > 0 ? ` · ↓ ${formatTokens(tokens)} tokens` : ""}
				{runningTool ? ` · ${runningTool.name}${runningTool.host ? `@${runningTool.host}` : ""}` : ""}
				{mayStop && (
					<span className="hide-narrow">
						{" · "}
						<Kbd>esc</Kbd> to interrupt
					</span>
				)}
				)
			</span>
		</div>
	);
}
