/** The applet's runs, the newest first, by day. */
import type { AppletDetail, AppletRunSummary } from "@jeffi/shared/protocol";
import { useController, useServerNow } from "../../hooks.ts";
import { formatTokens } from "../../lib/format.ts";
import type { OpenApplet } from "../../state/applets-state.ts";
import { runTime } from "./applets-lib.ts";
import { Elapsed, Failed, Loading, Status } from "./bits.tsx";
import { settingsOf } from "./run-lib.ts";
import { clockText, groupByDay, listResult, runStatus, triggerText } from "./runs-lib.ts";

function Row({ detail, run }: { detail: AppletDetail; run: AppletRunSummary }) {
	const ctl = useController();
	const status = runStatus(run);
	const failed = run.finishedAt !== undefined && !run.ok;
	return (
		<li>
			<button type="button" className={`run-row${failed ? " failing" : ""}`} onClick={() => ctl.applets.show({ kind: "run", id: detail.id, runId: run.id, tab: "runs" })}>
				<span className="run-time dim">{clockText(run.startedAt)}</span>
				<span className="run-trigger">
					{triggerText(run.trigger, settingsOf(detail.versions, run.version))}
					{run.test && <span className="applet-chip chip-home">test</span>}
				</span>
				<span className="run-state">
					<Status status={status} />
				</span>
				<span className={`run-result ${failed ? "red" : "dim"}`}>{listResult(run)}</span>
				<span className="run-duration dim">{run.finishedAt === undefined ? <Elapsed since={run.startedAt} /> : runTime(run.finishedAt - run.startedAt)}</span>
				<span className="run-tokens dim">{run.totalAiTokens ? formatTokens(run.totalAiTokens) : "—"}</span>
				<span className="applet-chevron" aria-hidden="true">
					›
				</span>
			</button>
		</li>
	);
}

export function Runs({ detail, open }: { detail: AppletDetail; open: OpenApplet }) {
	const ctl = useController();
	const now = useServerNow(60_000);
	const { runs, runsError, olderLoading } = open;
	return (
		<>
			<p className="dim applet-runs-note">
				<span>last 200 runs kept, plus the last 20 failures</span>
				{!detail.ai && <span>no AI · no tokens</span>}
			</p>
			{runsError !== undefined && <Failed error={runsError} />}
			{detail.dropped > 0 && (
				<div className="applet-bar bar-warn" role="status">
					<span className="applet-bar-text">
						<strong>{detail.dropped} dropped (queue full)</strong> <span className="dim">counted since Jeffi started · not run</span>
					</span>
				</div>
			)}
			{!runs ? (
				runsError === undefined && <Loading />
			) : runs.runs.length === 0 ? (
				<div className="applet-box dim">Not run yet.</div>
			) : (
				<div className="run-table">
					<div className="run-row run-row-head side-h" aria-hidden="true">
						<span>Time</span>
						<span>Trigger</span>
						<span>Status</span>
						<span>Result</span>
						<span>Duration</span>
						<span>AI tokens</span>
					</div>
					{groupByDay(runs.runs, now).map((group) => (
						<section key={group.day}>
							<h2 className="side-h run-day">{group.day}</h2>
							<ul className="applet-cards">
								{group.runs.map((run) => (
									<Row key={run.id} detail={detail} run={run} />
								))}
							</ul>
						</section>
					))}
				</div>
			)}
			{runs?.more && (
				<div className="run-older">
					<button type="button" className="applet-link" disabled={olderLoading} onClick={() => void ctl.applets.loadOlder()}>
						{olderLoading ? "Loading…" : "Load older ›"}
					</button>
				</div>
			)}
		</>
	);
}
