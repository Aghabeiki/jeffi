/**
 * What an admin reads before approving a draft: every setting and all of the code, for an update against what it
 * replaces. A side sheet; the whole screen on a phone. Approve sends the draft it was drawn from.
 */
import type { AppletDetail, AppletSecretView } from "@jeffi/shared/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAppState, useBackLayer, useController, useModalKeys } from "../../hooks.ts";
import type { Review, ReviewedDraft } from "../../state/applets-state.ts";
import { useAuth } from "../../state/auth.ts";
import { ConfirmButton } from "../settings/ConfirmButton.tsx";
import { Failed, Loading } from "./bits.tsx";
import { codeLines } from "./code-lib.ts";
import { CodeView, Said } from "./CodeView.tsx";
import { DiffCode } from "./DiffCode.tsx";
import { approveNote, BODIES, codeStats, linesBelow, pressCounts, readyAfter, rejectQuestion, secretState, type SettingsLine, settingsReview, SIGN } from "./review-lib.ts";
import "./draft.css";

export const RUNS_ALONE = "This applet runs code on its own, without asking.";

export function Warning() {
	return (
		<div className="review-warning">
			<p>
				<span aria-hidden="true">▲ </span>
				{RUNS_ALONE}
			</p>
			<p>Approved code can send a secret or a person's fields anywhere, also through Home Assistant or HTTP.</p>
		</div>
	);
}

export function SecretStatus({ name, list }: { name: string; list: AppletSecretView[] | undefined }) {
	const state = secretState(name, list);
	return (
		<>
			<Said>{name}</Said> {state && <span className={state === "set" ? "green" : "amber"}>{state}</span>}
		</>
	);
}

function Settings({ lines, update, secrets }: { lines: SettingsLine[]; update: boolean; secrets: AppletSecretView[] | undefined }) {
	// Of a new applet the steps read as one line, in their order.
	const steps = update ? [] : lines.filter((l) => l.group === "Steps");
	const shown = update ? lines : lines.flatMap((l) => (l.group !== "Steps" ? [l] : l === steps[0] ? [{ ...l, text: steps.map((s) => s.text).join(" › ") }] : []));
	return (
		<ul className={`review-settings${update ? " update" : ""}`}>
			{shown.map((line, i) => {
				const first = shown[i - 1]?.group !== line.group;
				return (
					<li key={i} className={`review-row diff-${line.kind}${first ? " first" : ""}`}>
						{update && (
							<span className="review-sign" aria-hidden="true">
								{SIGN[line.kind]}
							</span>
						)}
						{line.kind !== "same" && <span className="sr-only">{line.kind === "add" ? "added: " : "removed: "}</span>}
						{/* In an update every row names its group: a changed one stands alone. */}
						<span className={`review-group side-h${first || update ? "" : " repeat"}`}>{line.group}</span>
						<span className="review-value">{line.group === "Secrets" && line.kind !== "del" ? <SecretStatus name={line.text} list={secrets} /> : <Said>{line.text}</Said>}</span>
					</li>
				);
			})}
		</ul>
	);
}

function NewBody({ name, note, code, version }: { name: string; note: string; code: string; version: number }) {
	const lines = useMemo(() => codeLines(code), [code]);
	return (
		<section className="code-box">
			<div className="code-box-head">
				<h4>{name}</h4>
				<span className="dim small">{note}</span>
				<span className="code-box-size dim small">
					{lines.length} {lines.length === 1 ? "line" : "lines"}
				</span>
			</div>
			<CodeView lines={lines} label={`${name} of v${version}`} />
		</section>
	);
}

function Draft({ shown, detail, secrets }: { shown: ReviewedDraft; detail: AppletDetail | undefined; secrets: AppletSecretView[] | undefined }) {
	const { version, base, slug } = shown;
	const { settings } = version;
	const { lines, changes } = useMemo(() => settingsReview(version, base, slug), [version, base, slug]);
	const active = detail?.activeVersion;
	const stats = useMemo(() => base && codeStats(version, base), [version, base]);
	return (
		<>
			<div className="review-title">
				<h3>
					<Said>{settings.name}</Said> · v{version.version} <span className="dim">{base === undefined ? "(new)" : active === undefined ? "" : `(v${active} is active)`}</span>
				</h3>
				<span className="applet-chip chip-attention">needs approval</span>
			</div>
			<p className="review-text">
				<Said>{base ? settings.change : settings.description}</Said>
			</p>
			<Warning />
			<div className="review-section-head">
				<h4 className="side-h">
					Settings{base && ` · ${changes} ${changes === 1 ? "change" : "changes"}`}
				</h4>
				<span className="dim small">Declared by the agent. The code can do more.</span>
			</div>
			<Settings lines={lines} update={base !== undefined} secrets={secrets} />
			{base && stats && (
				<p className="review-compared dim small">
					Code compared with v{base.version}: <span className="green">+{stats.added}</span> <span className="red">−{stats.removed}</span>
					{stats.added + stats.removed === 0 && ", the code is the same"}
				</p>
			)}
			{BODIES.map(({ key, name, note }) => {
				const code = version[key];
				const old = base?.[key];
				if (base === undefined) return code === undefined ? null : <NewBody key={key} name={name} note={note} code={code} version={version.version} />;
				if (code === undefined && old === undefined) return null;
				return (
					<section key={key} className="code-box">
						<div className="code-box-head">
							<h4>{name}</h4>
							<span className="dim small">{code === undefined ? "removed" : old === undefined ? "new" : code === old ? "unchanged" : "changed"}</span>
						</div>
						<DiffCode before={old} after={code} label={`${name}, v${base.version} to v${version.version}`} />
					</section>
				);
			})}
		</>
	);
}

function Sheet({ review }: { review: Review }) {
	const ctl = useController();
	const { id, shown, top } = review;
	const detail = useAppState((s) => s.applets.watched?.[id]?.detail);
	const secrets = useAppState((s) => s.applets.secrets?.list);
	const busy = useAppState((s) => !!s.applets.busy?.includes(id));
	const box = useRef<HTMLDivElement>(null);
	const scroller = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const revision = shown?.version.revision;
	const [ready, setReady] = useState<number>();
	useEffect(() => readyAfter(revision, setReady), [revision]);
	const notYet = ready !== revision;
	const off = notYet || busy || review.over !== undefined;
	// What was on screen as the press on Approve began: null, nothing that could be approved yet.
	const pressed = useRef<number | null>(undefined);
	const press = () => {
		pressed.current = off ? null : revision!;
	};
	const approve = () => {
		const began = pressed.current;
		pressed.current = undefined;
		if (pressCounts(off, began, revision)) void ctl.applets.approve(revision!);
	};
	const [below, setBelow] = useState<string>();
	const close = () => ctl.applets.closeReview();
	// Declared before `useModalKeys`: it has to see what had the focus, and has the last word when the sheet closes.
	useEffect(() => {
		const home = document.activeElement?.closest<HTMLElement>("[data-focus-home]");
		const opener = document.activeElement;
		return () => {
			// The button that opened the sheet is gone once the draft is decided.
			queueMicrotask(() => !opener?.isConnected && home?.focus({ preventScroll: true }));
		};
	}, []);
	useBackLayer(true, close, 60);
	useModalKeys(box, close);
	// Another draft under the bar: from the top, and no button keeps the focus, so that only a new press approves it.
	useEffect(() => {
		if (!top) return;
		scroller.current?.scrollTo({ top: 0 });
		box.current?.focus({ preventScroll: true });
	}, [top]);
	useEffect(() => {
		const view = scroller.current;
		if (!view) return;
		const measure = () => {
			if (view.scrollTop + view.clientHeight >= view.scrollHeight - 2) return setBelow(undefined);
			const lines = view.querySelectorAll<HTMLElement>(".code-line");
			const count = linesBelow(lines.length, (i) => lines[i]!.getBoundingClientRect().bottom, view.getBoundingClientRect().bottom);
			setBelow(count === 0 ? "More below" : `${count} more ${count === 1 ? "line" : "lines"} below`);
		};
		const sizes = new ResizeObserver(measure);
		sizes.observe(view);
		sizes.observe(content.current!);
		view.addEventListener("scroll", measure, { passive: true });
		return () => {
			sizes.disconnect();
			view.removeEventListener("scroll", measure);
		};
	}, []);
	// While an answer is on its way the applet read in between already says the draft is decided.
	const over = busy ? undefined : review.over;
	const title = shown?.base ? "Review update" : "Review applet";
	return (
		<div className="overlay review-overlay" onMouseDown={(e) => e.target === e.currentTarget && close()}>
			<div className="review-sheet" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={box}>
				<div className="dialog-head">
					<h2>{title}</h2>
					<button type="button" className="icon-btn" onClick={close} aria-label="Close">
						✕
					</button>
				</div>
				<div className="review-scroll" ref={scroller}>
					<div className="review-content" ref={content}>
						{review.bar && (
							<div className="applet-bar bar-warn" role="alert">
								<span className="applet-bar-text">
									<span aria-hidden="true">▲ </span>
									{review.bar}
								</span>
							</div>
						)}
						{over && (
							<p className="review-over" role="status">
								{over === "gone" ? "This applet is gone." : "This draft is no longer waiting for approval."}
							</p>
						)}
						{shown && !over ? <Draft shown={shown} detail={detail} secrets={secrets} /> : !over && (review.error === undefined ? <Loading /> : <Failed error={review.error} />)}
					</div>
				</div>
				<div className="review-foot">
					{shown && review.error !== undefined && (
						<p className="red review-error" role="alert">
							{review.error}
						</p>
					)}
					{below && !over && <span className="review-below amber small">{below}</span>}
					{over ? (
						<button type="button" className="btn" onClick={close}>
							Close
						</button>
					) : (
						shown && (
							<>
								{/* Never `disabled`: it stays where the focus can reach it, says "not yet" and hears every press. */}
								<button
									type="button"
									className="btn btn-primary review-approve"
									aria-disabled={off || undefined}
									aria-describedby={notYet ? "approve-wait" : undefined}
									onPointerDown={press}
									onKeyDown={(e) => {
										if (e.key !== "Enter" && e.key !== " ") return;
										// A key held down is one press: its repeats are not new ones.
										if (e.repeat) e.preventDefault();
										else press();
									}}
									onClick={approve}
								>
									Approve
									{notYet && <span key={revision} className="approve-fill" aria-hidden="true" />}
								</button>
								<span id="approve-wait" hidden>
									not yet
								</span>
								{detail && (
									// A new draft under the question takes the question away.
									<ConfirmButton key={shown.version.revision} className="btn btn-deny" triggerClassName="btn" question={rejectQuestion(detail, shown.version.version)} verb="Yes, reject" disabled={busy} onConfirm={() => void ctl.applets.reject(id)} testId="review-reject">
										Reject
									</ConfirmButton>
								)}
								{detail && (
									<span className="review-note dim small">
										{approveNote(detail, shown.version.version)}
										{shown.base === undefined && " Start it from the applet page."}
									</span>
								)}
							</>
						)
					)}
				</div>
			</div>
		</div>
	);
}

export function ReviewSheet() {
	const review = useAppState((s) => s.applets.review);
	const admin = useAuth().role === "admin";
	return review && admin ? <Sheet key={review.id} review={review} /> : null;
}
