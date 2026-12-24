/** What the applet does, how its last run went, what Home Assistant has of it, and the admin's own part. */
import type { AppletDetail, AppletRunSummary } from "@jeffi/shared/protocol";
import { useController, useServerNow } from "../../hooks.ts";
import { lastRunOf, type OpenApplet } from "../../state/applets-state.ts";
import { lastRunText, valueText } from "./applets-lib.ts";
import { CallName, Elapsed, Failed, Loading, Status } from "./bits.tsx";
import { currentVersion } from "./header-lib.ts";
import { lastEndedView, overviewSteps } from "./overview-lib.ts";
import { PersonalForm } from "./PersonalForm.tsx";
import { ResultText } from "./ResultText.tsx";
import { aiText } from "./run-lib.ts";
import { runStatus } from "./runs-lib.ts";

function LastRun({ detail, open }: { detail: AppletDetail; open: OpenApplet }) {
	const ctl = useController();
	const now = useServerNow(30_000);
	const run: AppletRunSummary | undefined = open.runs && lastRunOf(open.runs.runs);
	return (
		<section>
			<div className="applet-section-head">
				<h2 className="side-h applet-label">Last run</h2>
				{run && <span className="dim small">{lastRunText(run, now)}</span>}
			</div>
			{!run ? (
				open.runsError !== undefined ? (
					<Failed error={open.runsError} />
				) : !open.runs || open.olderLoading ? (
					<Loading />
				) : (
					<div className="applet-box dim">Not run yet.</div>
				)
			) : (
				<div className="applet-box applet-last">
					<div className="applet-last-head">
						<Status status={runStatus(run)} />
						{run.test && <span className="applet-chip chip-home">test run</span>}
						{run.totalAiCalls > 0 && <span className="dim">· {aiText(run.totalAiCalls, run.totalAiTokens, "AI ")}</span>}
					</div>
					{run.finishedAt === undefined ? (
						<span className="dim">
							<Elapsed since={run.startedAt} /> so far.
						</span>
					) : !run.ok ? (
						<div className="result-text red applet-scroll">{run.error}</div>
					) : run.value === null ? (
						<span className="dim">No result.</span>
					) : (
						<div className="applet-scroll">
							<ResultText value={run.value} />
						</div>
					)}
					<button type="button" className="applet-link" onClick={() => ctl.applets.show({ kind: "run", id: detail.id, runId: run.id, tab: "overview" })}>
						Open run ›
					</button>
				</div>
			)}
		</section>
	);
}

export function Overview({ detail, open }: { detail: AppletDetail; open: OpenApplet }) {
	const version = currentVersion(detail);
	const { settings } = version;
	const steps = overviewSteps(version, lastEndedView(open));
	const active = detail.versions.find((v) => v.version === detail.activeVersion);
	return (
		<>
			<p className="applet-description">{settings.description}</p>
			<div className={steps.length ? "applet-overview" : undefined}>
				{steps.length > 0 && (
					<section>
						<h2 className="side-h applet-label applet-section-head">Steps</h2>
						<ol className="applet-box applet-steps">
							{steps.map((step, i) => (
								<li key={i}>
									<span className="dim" aria-hidden="true">
										{step.personal ? "└" : i + 1}
									</span>
									<span>{step.name}</span>
									<span className="applet-step-calls dim">
										{step.calls.map((name) => (
											<CallName key={name} name={name} />
										))}
									</span>
								</li>
							))}
						</ol>
					</section>
				)}
				<LastRun detail={detail} open={open} />
			</div>
			<section className="applet-section">
				<h2 className="side-h applet-label applet-section-head">Exposed to Home Assistant</h2>
				{settings.sensors.length === 0 ? (
					<div className="applet-box dim">No sensors.</div>
				) : (
					<ul className="applet-box applet-sensors">
						{settings.sensors.map((sensor) => {
							const id = `${sensor.kind}.applet_${detail.slug}_${sensor.key}`;
							const value = detail.entities.find((e) => e.id === id)?.value;
							return (
								<li key={id}>
									<span className="applet-entity">{id}</span>
									<span className="dim">{sensor.kind}</span>
									<span className="dim applet-value">{value === undefined ? "—" : valueText(value)}</span>
								</li>
							);
						})}
					</ul>
				)}
			</section>
			{active?.forPerson !== undefined && active.settings.personalFields.length > 0 && (
				<section className="applet-section">
					<h2 className="side-h applet-label applet-section-head">What it knows about you</h2>
					<PersonalForm appletId={detail.id} fields={active.settings.personalFields} saved={detail.ownFields} />
				</section>
			)}
		</>
	);
}
