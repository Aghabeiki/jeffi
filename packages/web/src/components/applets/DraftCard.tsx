/**
 * The draft an `applet_draft` or `applet_edit` call saved, under that call, for an admin. Where it stands comes from the
 * applet as the server has it now, never from the chat's text; only the card of the draft that is there can be acted on.
 */
import type { AppletDetail, AppletSecretView, AppletVersion } from "@jeffi/shared/protocol";
import { useEffect, useMemo, useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import { compareBase } from "../../state/applets-state.ts";
import { Said } from "./CodeView.tsx";
import { ConfirmButton } from "../settings/ConfirmButton.tsx";
import { Warning, SecretStatus } from "./ReviewSheet.tsx";
import { approvedText, approveNote, BODIES, type CardState, cardState, codeStats, type DraftRef, lineCount, PLAIN, plainText, rejectQuestion, secretState, type SettingsGroup, type SettingsLine, settingsReview, SIGN } from "./review-lib.ts";
import "./draft.css";

/** A new applet's on one line; an update's unchanged ones on one dimmed line, each changed one on its own. */
function Group({ name, lines, update, between }: { name: SettingsGroup; lines: SettingsLine[]; update: boolean; between: string }) {
	const own = lines.filter((l) => l.group === name);
	if (own.length === 0) return null;
	const same = own.filter((l) => l.kind === "same");
	return (
		<div className="draft-field">
			<h4 className="side-h">{name}</h4>
			{same.length > 0 && <p className={update ? "dim draft-same" : undefined}><Said>{same.map((l) => l.text).join(between)}</Said></p>}
			{own
				.filter((l) => l.kind !== "same")
				.map((line, i) => (
					<p key={i} className={`draft-change diff-${line.kind}`}>
						<span aria-hidden="true">{SIGN[line.kind]} </span>
						<span className="sr-only">{line.kind === "add" ? "added: " : "removed: "}</span>
						<Said>{line.text}</Said>
					</p>
				))}
		</div>
	);
}

function Secrets({ version, list }: { version: AppletVersion; list: AppletSecretView[] | undefined }) {
	const names = version.settings.secrets;
	if (names.length === 0) return null;
	return (
		<div className="draft-field">
			<h4 className="side-h">Secrets</h4>
			{names.map((name) => (
				<p key={name}>
					<SecretStatus name={name} list={list} />
					{secretState(name, list) === "not set" && <span className="dim"> · add it in Settings, Applet secrets</span>}
				</p>
			))}
		</div>
	);
}

function Code({ version, base }: { version: AppletVersion; base: AppletVersion | undefined }) {
	const stats = useMemo(() => base && codeStats(version, base), [version, base]);
	const total = lineCount(version.run) + lineCount(version.forPerson);
	return (
		<div className="draft-field">
			<h4 className="side-h">Code</h4>
			<p>
				{total} {total === 1 ? "line" : "lines"} of code{" "}
				{stats ? (
					<>
						<span className="green">+{stats.added}</span> <span className="red">−{stats.removed}</span>
						{stats.bodies.length > 0 && <span className="dim"> in {stats.bodies.join(" and ")}</span>}
					</>
				) : (
					<span className="dim">{BODIES.flatMap(({ key }) => (version[key] === undefined ? [] : [`${key === "run" ? "run(ctx)" : key} ${lineCount(version[key])}`])).join(" · ")}</span>
				)}
			</p>
		</div>
	);
}

function Head({ kicker, chip, tone, name }: { kicker: string; chip?: string; tone?: string; name?: string }) {
	return (
		<>
			<div className="draft-head">
				<span className="side-h draft-kicker">{kicker}</span>
				{chip && <span className={`applet-chip ${tone ?? ""}`}>{chip}</span>}
			</div>
			{name !== undefined && <h3 className="draft-name"><Said>{name}</Said></h3>}
		</>
	);
}

function OpenButton({ detail, primary }: { detail: AppletDetail; primary?: boolean }) {
	const ctl = useController();
	return (
		<button type="button" className={`btn${primary ? " btn-primary" : ""}`} onClick={() => ctl.applets.show({ kind: "applet", id: detail.id })}>
			Open applet
		</button>
	);
}

function Needs({ detail, version }: { detail: AppletDetail; version: AppletVersion }) {
	const ctl = useController();
	const secrets = useAppState((s) => s.applets.secrets?.list);
	const busy = useAppState((s) => !!s.applets.busy?.includes(detail.id));
	// A refusal of this card's Reject shows here; the sheet shows its own.
	const [error, setError] = useState<string>();
	const base = compareBase(detail);
	const { lines } = useMemo(() => settingsReview(version, base, detail.slug), [version, base, detail.slug]);
	const update = base !== undefined;
	const reject = async () => {
		setError(undefined);
		const r = await ctl.applets.reject(detail.id);
		if (r && !r.ok) setError(r.error);
	};
	return (
		<>
			<Head kicker={base ? `Update · v${base.version} › v${version.version}` : `Applet draft · v${version.version}`} chip="needs approval" tone="chip-attention" name={version.settings.name} />
			{update && (
				<div className="draft-field">
					<h4 className="side-h">What changes</h4>
					<p><Said>{version.settings.change}</Said></p>
				</div>
			)}
			{!update && <Warning />}
			<Group name="Triggers" lines={lines} update={update} between=" · " />
			<Group name="Steps" lines={lines} update={update} between=" › " />
			{update && <Warning />}
			<Code version={version} base={base} />
			<Secrets version={version} list={secrets} />
			<div className="draft-actions">
				<button type="button" className="btn btn-primary" onClick={() => ctl.applets.openReview(detail.id)}>
					Review
				</button>
				<ConfirmButton className="btn btn-deny" triggerClassName="btn" question={rejectQuestion(detail, version.version)} verb="Yes, reject" disabled={busy} onConfirm={() => void reject()} testId="draft-reject">
					Reject
				</ConfirmButton>
				<span className="dim small">{approveNote(detail, version.version)}</span>
			</div>
			{error !== undefined && (
				<p className="red" role="alert">
					{error}
				</p>
			)}
		</>
	);
}

function Approved({ detail, version }: { detail: AppletDetail; version: AppletVersion }) {
	const secrets = useAppState((s) => s.applets.secrets?.list);
	const [title, hint] = approvedText(detail, version.version);
	return (
		<>
			<Head kicker={`Applet · v${version.version}`} chip="approved" tone="chip-ok" name={version.settings.name} />
			<p>
				<strong>{title}</strong>
				{hint && <span className="draft-hint dim">{hint}</span>}
			</p>
			<Warning />
			<Secrets version={version} list={secrets} />
			<div className="draft-actions">
				<OpenButton detail={detail} primary />
			</div>
		</>
	);
}

function Body({ draft, state }: { draft: DraftRef; state: CardState }) {
	if (state.kind === "needs") return <Needs detail={state.detail} version={state.version} />;
	if (state.kind === "approved") return <Approved detail={state.detail} version={state.version} />;
	const kicker = `Applet draft · v${draft.version}`;
	if (state.kind === "loading" || state.kind === "failed" || state.kind === "gone") {
		return (
			<>
				<Head kicker={kicker} chip={state.kind === "gone" ? "gone" : undefined} />
				<p className={state.kind === "failed" ? "red" : "dim"}>{state.kind === "loading" ? "Loading…" : state.kind === "failed" ? `Could not read the applet: ${state.error}` : state.text}</p>
			</>
		);
	}
	const [chip] = PLAIN[state.kind]!;
	const current = state.version ?? state.detail.versions[0];
	return (
		<>
			<Head kicker={kicker} chip={chip} name={current?.settings.name} />
			<p className="dim">{plainText(state.kind, state.version)}</p>
			<div className="draft-actions">
				<OpenButton detail={state.detail} />
			</div>
		</>
	);
}

export function DraftCard({ draft }: { draft: DraftRef }) {
	const ctl = useController();
	const watched = useAppState((s) => s.applets.watched?.[draft.id]);
	const listed = useAppState((s) => s.applets.secrets?.list !== undefined);
	const [since, setSince] = useState(Number.POSITIVE_INFINITY);
	useEffect(() => {
		const watch = ctl.applets.watch(draft.id);
		setSince(watch.since);
		return watch.release;
	}, [ctl, draft.id, draft.revision]);
	const state = cardState(draft, watched, since);
	const needsSecrets = (state.kind === "needs" || state.kind === "approved") && state.version.settings.secrets.length > 0;
	useEffect(() => {
		if (needsSecrets && !listed) void ctl.applets.readSecrets();
	}, [ctl, needsSecrets, listed]);
	return (
		<section className="draft-card" aria-label="Applet draft" tabIndex={-1} data-focus-home data-state={state.kind}>
			<Body draft={draft} state={state} />
		</section>
	);
}
