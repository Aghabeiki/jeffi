/** The kept versions, what can be done with each, and the code of the one that is chosen. */
import type { AppletDetail, AppletVersion } from "@jeffi/shared/protocol";
import { useMemo, useState } from "react";
import { useController, useServerNow } from "../../hooks.ts";
import type { OpenApplet } from "../../state/applets-state.ts";
import { ConfirmButton } from "../settings/ConfirmButton.tsx";
import { whenText } from "./applets-lib.ts";
import { codeLines } from "./code-lib.ts";
import { CodeView } from "./CodeView.tsx";
import { currentVersion, headerOf } from "./header-lib.ts";
import { editPrompt, type VersionRow, versionRows } from "./versions-lib.ts";

/** Unpinning a version that only the pin keeps asks first. */
function PinSwitch({ detail, row, busy }: { detail: AppletDetail; row: VersionRow; busy: boolean }) {
	const ctl = useController();
	const { version: n, pinned } = row.version;
	const set = () => void ctl.applets.pin(detail.id, n, row.pinTo);
	const toggle = { role: "switch", "aria-checked": pinned, "aria-label": `Pin v${n}` };
	const label = (
		<>
			Pin <span className="version-pin-track" aria-hidden="true" />
		</>
	);
	if (row.unpinDeletes) {
		return (
			<ConfirmButton className="btn btn-small btn-deny" triggerClassName="version-pin" triggerProps={toggle} question={`Unpinning v${n} deletes it, unless a run or test still needs it.`} verb="Yes, unpin" disabled={busy} onConfirm={set} testId={`unpin-v${n}`}>
				{label}
			</ConfirmButton>
		);
	}
	return (
		<button type="button" className="version-pin" {...toggle} disabled={busy} onClick={set}>
			{label}
		</button>
	);
}

function Row({ detail, row, shown, busy, onShow, onRestored }: { detail: AppletDetail; row: VersionRow; shown: boolean; busy: boolean; onShow: () => void; onRestored: (version: number) => void }) {
	const ctl = useController();
	const now = useServerNow(30_000);
	const [error, setError] = useState<string>();
	const { version, state } = row;
	const n = version.version;
	const restore = async () => {
		setError(undefined);
		const r = await ctl.applets.restore(detail.id, n);
		if (r?.ok) onRestored((r.data as { version: number }).version);
		else if (r) setError(r.error);
	};
	const draft = detail.draftVersion;
	return (
		<li className={`version-row${shown ? " shown" : ""}`}>
			<button type="button" className="version-pick" aria-pressed={shown} onClick={onShow}>
				<strong>v{n}</strong>
				{version.approvedAt !== undefined && <span className="dim">{whenText(version.approvedAt, now)}</span>}
				{state === "active" ? (
					<span className="version-active">
						<span className="dot" aria-hidden="true" /> active
					</span>
				) : (
					<span className={`applet-chip${state === "approved" ? " chip-home" : ""}`}>{state}</span>
				)}
				<span className="version-change dim">
					{version.settings.change}
					{shown && " · shown below"}
				</span>
			</button>
			{state === "draft" && (
				<span className="version-actions">
					<button type="button" className="btn" aria-label={`Review v${n}`} onClick={() => ctl.applets.openReview(detail.id)}>
						Review
					</button>
				</span>
			)}
			{row.test && (
				<span className="version-actions">
					<PinSwitch detail={detail} row={row} busy={busy} />
					<button type="button" className="btn" aria-label={`Test run v${n}`} disabled={busy || row.test.disabled} onClick={() => void ctl.applets.testRun(detail.id, n)}>
						Test run
					</button>
					{row.start && (
						<button type="button" className="btn" disabled={busy} onClick={() => void ctl.applets.start(detail.id, n)}>
							Start v{n}
						</button>
					)}
					{row.restore &&
						(draft === undefined ? (
							<button type="button" className="btn" aria-label={`Restore v${n}`} disabled={busy} onClick={() => void restore()}>
								Restore
							</button>
						) : (
							<ConfirmButton className="btn btn-small btn-deny" triggerClassName="btn" question={`v${draft} is a draft. Restoring v${n} replaces it.`} verb="Yes, restore" disabled={busy} onConfirm={() => void restore()} testId={`restore-v${n}`}>
								Restore <span className="sr-only">v{n}</span>
							</ConfirmButton>
						))}
				</span>
			)}
			{error !== undefined && (
				<span className="red" role="alert">
					{error}
				</span>
			)}
		</li>
	);
}

function Body({ version, name, code, note }: { version: AppletVersion; name: string; code: string; note: string }) {
	const lines = useMemo(() => codeLines(code), [code]);
	return (
		<section className="code-box">
			<div className="code-box-head">
				<h3>{name}</h3>
				<span className="dim small">{note}</span>
				<span className="code-box-size dim small">
					{lines.length} {lines.length === 1 ? "line" : "lines"} · v{version.version}
				</span>
			</div>
			<CodeView lines={lines} label={`${name} of v${version.version}`} />
		</section>
	);
}

export function CodeTab({ detail, open, busy }: { detail: AppletDetail; open: OpenApplet; busy: boolean }) {
	const ctl = useController();
	const [picked, setPicked] = useState<number>();
	const [error, setError] = useState<string>();
	const shown = detail.versions.find((v) => v.version === picked) ?? currentVersion(detail);
	const edit = async () => {
		setError(undefined);
		setError(await ctl.applets.createWithAgent(editPrompt(detail)));
	};
	return (
		<>
			<div className="version-head">
				<h2 className="side-h applet-label">Versions</h2>
				<span className="dim small">last 3 kept, plus pinned ones · a test run makes real calls</span>
				<button type="button" className="btn" onClick={() => void edit()}>
					Edit with agent
				</button>
			</div>
			{error !== undefined && (
				<p className="red" role="alert">
					{error}
				</p>
			)}
			<ul className="version-list">
				{versionRows(detail, headerOf(detail, open)).map((row) => (
					<Row key={row.version.version} detail={detail} row={row} shown={row.version === shown} busy={busy} onShow={() => setPicked(row.version.version)} onRestored={setPicked} />
				))}
			</ul>
			<p className="dim small">The code can use: tools · ai · store · later · expose · secrets · step · log · ctx</p>
			<Body version={shown} name="run(ctx)" code={shown.run} note="required · every run" />
			{shown.forPerson !== undefined && <Body version={shown} name="forPerson(ctx, person, shared)" code={shown.forPerson} note="once for each person" />}
			<p className="dim small">Read-only. A change becomes a new draft.</p>
		</>
	);
}
