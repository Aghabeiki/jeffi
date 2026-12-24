/** A run's steps with their calls, in time order; a test run's calls with what they sent and got. */
import type { AppletCall } from "@jeffi/shared/protocol";
import { runTime } from "./applets-lib.ts";
import { CallName } from "./bits.tsx";
import { type LogStep, type RunPeople, stepLog } from "./run-lib.ts";
import { preciseClockText } from "./runs-lib.ts";

/** Folded when long, so that 200 calls stay usable. */
function Content({ label, text }: { label: string; text: string }) {
	if (text.length <= 100 && !text.includes("\n")) {
		return (
			<span className="call-content dim">
				<span aria-label={label}>{label === "Sent" ? "→" : "←"}</span> {text}
			</span>
		);
	}
	return (
		<details className="call-content">
			<summary className="dim">{label}</summary>
			<pre className="applet-pre">{text}</pre>
		</details>
	);
}

/** `timed`: its time is not the row's. */
function Call({ call, timed }: { call: AppletCall; timed: boolean }) {
	return (
		<span className="step-call">
			<span>
				<CallName name={call.name} />
				{!call.ok && <span className="red"> failed</span>}
				{timed && <span className="dim"> {runTime(call.ms)}</span>}
			</span>
			{call.sent !== undefined && <Content label="Sent" text={call.sent} />}
			{call.answer !== undefined && <Content label="Answer" text={call.answer} />}
		</span>
	);
}

const MARKS = { ok: "✓", failed: "▲", skipped: "·" };

function Row({ row, startedAt, nested }: { row: LogStep; startedAt: number; nested?: boolean }) {
	const { step } = row;
	return (
		<li className={`step-row${step ? "" : " loose"}${step?.status === "failed" ? " failing" : ""}${nested ? " nested" : ""}`}>
			<span className="step-time dim">{preciseClockText(startedAt + row.at)}</span>
			<span className={`step-mark mark-${step?.status ?? "none"}`} role={step ? "img" : undefined} aria-label={step?.status}>
				{step && MARKS[step.status]}
			</span>
			<span className="step-name">{step?.name}</span>
			<span className="step-calls">
				{row.calls.map((call, i) => (
					<Call key={i} call={call} timed={!!step && row.calls.length > 1} />
				))}
				{step?.detail !== undefined && <span className={step.status === "failed" ? "red result-text" : "dim result-text"}>{step.status === "skipped" ? `skipped: ${step.detail}` : step.detail}</span>}
			</span>
			<span className="step-ms dim">{!step ? row.calls.map((c) => runTime(c.ms)).join(" ") : step.status !== "skipped" ? runTime(step.ms) : ""}</span>
		</li>
	);
}

export function StepLog({ rows, people, startedAt, notRun }: { rows: LogStep[]; people: RunPeople; startedAt: number; notRun: string[] }) {
	const { own, others, total } = people;
	const ownRows = own ? stepLog(own.part) : [];
	const loose = ownRows.flatMap((row) => (row.step ? [] : row.calls));
	const person = (number: number, ok: boolean, text: string) => (
		<li key={number} className="step-row step-person">
			<span className="step-time" />
			<span className={`step-mark mark-${ok ? "ok" : "failed"}`} aria-hidden="true">
				{ok ? "✓" : "▲"}
			</span>
			<span className="step-other dim">{text}</span>
		</li>
	);
	return (
		<ol className="applet-box step-log">
			{rows.map((row, i) => (
				<Row key={i} row={row} startedAt={startedAt} />
			))}
			{notRun.map((name, i) => (
				<li key={i} className="step-row step-not-run">
					<span className="step-time" />
					<span className="step-mark" aria-hidden="true">
						·
					</span>
					<span className="step-name dim">{name}</span>
					<span className="step-calls dim">not run</span>
				</li>
			))}
			{others.filter((o) => !own || o.number < own.number).map((o) => person(o.number, o.ok, o.text))}
			{own && (
				<>
					<li className="step-row">
						<span className="step-time" />
						<span className={`step-mark mark-${own.part.ok ? "ok" : "failed"}`} aria-hidden="true">
							{own.part.ok ? "✓" : "▲"}
						</span>
						<span className="step-name">
							└ Your part ({own.number} of {total})
						</span>
						<span className="step-calls">
							{loose.map((call, i) => (
								<Call key={i} call={call} timed={loose.length > 1} />
							))}
							{!own.part.ok && <span className="red">failed</span>}
						</span>
						<span className="step-ms dim">{runTime(own.part.ms)}</span>
					</li>
					{ownRows.filter((row) => row.step).map((row, i) => (
						<Row key={i} row={row} startedAt={startedAt} nested />
					))}
				</>
			)}
			{others.filter((o) => own && o.number > own.number).map((o) => person(o.number, o.ok, o.text))}
		</ol>
	);
}
