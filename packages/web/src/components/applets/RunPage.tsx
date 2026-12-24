/** One run with everything that is kept of it. All its text is shown as plain text. */
import type { AppletDetail, AppletRunView } from "@jeffi/shared/protocol";
import { useState } from "react";
import { useController, useServerNow } from "../../hooks.ts";
import { NO_SUCH_RUN } from "../../state/applets-rpc.ts";
import { isPersonalFollowUp, type OpenApplet } from "../../state/applets-state.ts";
import { runTime, valueText, whenText } from "./applets-lib.ts";
import { Elapsed, Failed, Loading } from "./bits.tsx";
import { ResultText } from "./ResultText.tsx";
import { aiText, failureOf, fixPrompt, limitText, runPeople, settingsOf, stepLog, stepsNotRun, writtenEntities } from "./run-lib.ts";
import { clockText, runStatus, STATUS_TEXT, triggerText } from "./runs-lib.ts";
import { StepLog } from "./StepLog.tsx";
import "./applet-page.css";
import "./run-page.css";

function Facts({ detail, run }: { detail: AppletDetail; run: AppletRunView }) {
	const now = useServerNow(30_000);
	const settings = settingsOf(detail.versions, run.version);
	const day = whenText(run.startedAt, now).replace(/ \d\d:\d\d$/, "");
	const schedules = settings?.triggers.filter((t) => t.kind === "schedule") ?? [];
	const hint = run.trigger.kind === "schedule" && schedules.length === 1 ? (schedules[0]!.at ? `daily ${schedules[0]!.at}` : `every ${schedules[0]!.every}`) : undefined;
	const facts: [string, React.ReactNode, string?][] = [
		["Started", `${day} ${clockText(run.startedAt)}`],
		["Trigger", triggerText(run.trigger, settings), hint],
		["Duration", run.finishedAt === undefined ? <Elapsed since={run.startedAt} /> : runTime(run.finishedAt - run.startedAt), settings && `limit ${limitText(settings.limits.timeoutMs)}`],
		["Version", `v${run.version}`],
		// The limits are of `run`; with people's parts the totals are more than that.
		["AI", aiText(run.totalAiCalls, run.totalAiTokens), settings && run.totalAiCalls > 0 && run.parts.length === 0 ? `of ${settings.limits.aiCalls} · ${settings.limits.aiTokens / 1000}k` : undefined],
	];
	return (
		<dl className="applet-box run-facts">
			{facts.map(([label, value, more]) => (
				<div key={label}>
					<dt className="side-h applet-label">{label}</dt>
					<dd>
						{value}
						{more && <span className="dim"> {more}</span>}
					</dd>
				</div>
			))}
		</dl>
	);
}

function Block({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
	return (
		<section className="applet-section">
			<div className="applet-section-head">
				<h2 className="side-h applet-label">{title}</h2>
				{note && <span className="dim small">{note}</span>}
			</div>
			{children}
		</section>
	);
}

/** The log lines, in one block that scrolls inside. */
const Log = ({ title, lines }: { title: string; lines: string[] }) =>
	lines.length === 0 ? null : (
		<Block title={title}>
			<pre className="applet-pre run-log" tabIndex={0}>
				{lines.join("\n")}
			</pre>
		</Block>
	);

function FixButton({ detail, run }: { detail: AppletDetail; run: AppletRunView }) {
	const ctl = useController();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const fix = async () => {
		setBusy(true);
		setError(await ctl.applets.createWithAgent(fixPrompt(detail, run)));
		setBusy(false);
	};
	return (
		<span className="applet-actions">
			{error !== undefined && (
				<span className="red" role="alert">
					Could not open a chat: {error}
				</span>
			)}
			<button type="button" className="btn" disabled={busy} onClick={() => void fix()}>
				Fix with agent
			</button>
		</span>
	);
}

function Results({ run }: { run: AppletRunView }) {
	const { own } = runPeople(run);
	const general = run.ok && !isPersonalFollowUp(run);
	const result = general && <Block title={run.parts.length ? "General result" : "Return value"}>{run.value === null ? <div className="applet-box dim">No result.</div> : <ResultBox value={run.value} />}</Block>;
	if (!own) return result || null;
	return (
		<div className={result ? "run-pair" : undefined}>
			{result}
			<Block title="Your part" note="only you see this">
				<div className="applet-box run-own applet-scroll">
					{!own.part.ok ? <div className="red result-text">{own.part.error}</div> : own.part.value === null ? <span className="dim">No result.</span> : <ResultText value={own.part.value} />}
				</div>
			</Block>
		</div>
	);
}

const ResultBox = ({ value }: { value: AppletRunView["value"] }) => (
	<div className="applet-box applet-scroll">
		<ResultText value={value} />
	</div>
);

function Body({ detail, run }: { detail: AppletDetail; run: AppletRunView }) {
	const settings = settingsOf(detail.versions, run.version);
	const status = runStatus(run);
	const failure = failureOf(run, settings);
	const notRun = stepsNotRun(run, settings);
	const rows = stepLog(run);
	const people = runPeople(run);
	const written = writtenEntities(run, detail);
	const ran = run.steps.filter((s) => s.status !== "skipped").length;
	const note = notRun.length
		? `${ran} of ${run.steps.length + notRun.length} steps ran`
		: run.steps.length
			? `${run.steps.length} ${run.steps.length === 1 ? "step" : "steps"}${run.steps.every((s) => s.status === "ok") ? " · all ok" : ""}`
			: undefined;
	const given = run.trigger.data;
	// Of a follow-up only what the applet gave it: which one it is stands under Trigger.
	const data = run.trigger.kind !== "follow_up" ? given : given !== null && typeof given === "object" && !Array.isArray(given) ? (given.data ?? null) : null;
	const hasData = data !== null && !(typeof data === "object" && Object.keys(data).length === 0);
	return (
		<>
			<div className="run-head">
				<h1 className="applet-title">Run {clockText(run.startedAt)}</h1>
				{run.test && <span className="applet-chip chip-home">TEST RUN</span>}
				<span className={`applet-chip run-badge run-${status === "ok" || status === "running" ? status : "failed"}`}>{STATUS_TEXT[status]}</span>
				{(status === "failed" || status === "timeout" || status === "memory") && <FixButton detail={detail} run={run} />}
			</div>
			<Facts detail={detail} run={run} />
			{hasData && (
				<div className="applet-box run-data">
					<span className="side-h applet-label">{run.trigger.kind === "event" ? "Event data" : "Trigger data"}</span>
					<code className="applet-scroll">{valueText(data)}</code>
				</div>
			)}
			{status === "running" && (
				<div className="applet-bar bar-info">
					<span className="applet-bar-text">
						<strong role="status">In progress.</strong> <Elapsed since={run.startedAt} /> so far. The page updates by itself.
					</span>
				</div>
			)}
			{failure && (
				<div className="applet-bar bar-error" role="alert">
					<span className="applet-bar-text applet-scroll">
						{failure.where && <span className="side-h applet-label red">▲ {failure.where}</span>}
						<strong>{failure.title}</strong>
						{failure.detail && <span className="dim">{failure.detail}</span>}
					</span>
				</div>
			)}
			{(rows.length > 0 || notRun.length > 0 || run.parts.length > 0) && (
				<Block title="Step log" note={note}>
					<StepLog rows={rows} people={people} startedAt={run.startedAt} notRun={notRun} />
					{run.callsLeftOut + (people.own?.part.callsLeftOut ?? 0) > 0 && <p className="dim">{run.callsLeftOut + (people.own?.part.callsLeftOut ?? 0)} more calls are not listed.</p>}
				</Block>
			)}
			<Log title="Log" lines={run.log} />
			<Log title="Log of your part" lines={people.own?.part.log ?? []} />
			<Results run={run} />
			{written.length > 0 && (
				<Block title="Outputs">
					<ul className="applet-box applet-sensors">
						{written.map((entity) => (
							<li key={entity.id}>
								<span className="applet-entity">{entity.id}</span>
								{entity.value !== undefined && <span className="dim applet-value">{entity.value}</span>}
							</li>
						))}
					</ul>
				</Block>
			)}
		</>
	);
}

export function RunPage({ detail, open, runId }: { detail: AppletDetail; open: OpenApplet; runId: number }) {
	const ctl = useController();
	const read = open.run?.runId === runId ? open.run : undefined;
	const view = read?.view;
	if (read?.error === NO_SUCH_RUN || (view && view.appletId !== detail.id)) {
		return (
			<div className="applet-failure">
				<span>This run is no longer kept.</span>
				<button type="button" className="btn btn-small" onClick={() => ctl.applets.up()}>
					Back to the applet
				</button>
			</div>
		);
	}
	return (
		<article>
			{read?.error !== undefined && <Failed error={read.error} />}
			{view ? <Body detail={detail} run={view} /> : read?.error === undefined && <Loading />}
		</article>
	);
}
