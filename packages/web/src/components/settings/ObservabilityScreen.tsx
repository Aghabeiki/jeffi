/**
 * Settings → Observability: where the owner's VictoriaMetrics, VictoriaLogs and Beszel live, and the diagnostic logs.
 * One form, one Save over two sections (`observability`, `diagnostics`): only a changed section is saved, and a save
 * replaces the whole section, so a card with an empty address is removed (and its secrets forgotten). Secrets are
 * typed once, sent once and cleared; the view only says whether one is set and its last four characters. A test button
 * per card calls that server with what is typed (and the saved secret while none is typed).
 */
import type { ObservabilitySourceId } from "@jeffi/shared/protocol";
import { type ReactNode, useState } from "react";
import { useAppState, useController } from "../../hooks.ts";
import {
	DIAGNOSTICS_CARD, diagnosticsDirty, diagnosticsDraft, diagnosticsProblem, diagnosticsSecrets, diagnosticsSecretStatus, diagnosticsStatus, type DiagnosticsSettings, diagnosticsTestLine, diagnosticsValues, logsUrl, saveErrors,
} from "./diagnostics-lib.ts";
import {
	accountLabel, httpSource, observabilityDirty, observabilityDraft, observabilityProblems, observabilitySecrets, observabilityValues, secretField, secretLabel, secretStatus, type ObservabilitySettings, type SourceDraft, SOURCES, sourceSecrets, sourceStatus, sourceValues,
} from "./observability-lib.ts";
import { Loaded, SaveBar, Section, useDraft, useSaver } from "./owner-ui.tsx";
import { Field, SettingsSheet } from "./SettingsSheet.tsx";
import "./owner.css";

export function ObservabilityScreen() {
	const connected = useAppState((s) => s.conn.phase === "connected");
	const view = useAppState((s) => s.settingsViews.observability) as ObservabilitySettings | undefined;
	const logs = useAppState((s) => s.settingsViews.diagnostics) as DiagnosticsSettings | undefined;
	return (
		<SettingsSheet testId="observability-screen" offline={!connected}>
			<Loaded section="observability" what="the Observability settings" view={view}>
				{(v) => <Loaded section="diagnostics" what="the diagnostic log settings" view={logs}>{(l) => <ObservabilityBody view={v} logs={l} />}</Loaded>}
			</Loaded>
		</SettingsSheet>
	);
}

function ObservabilityBody({ view, logs }: { view: ObservabilitySettings; logs: DiagnosticsSettings }) {
	const ctl = useController();
	const saver = useSaver();
	const logsSaver = useSaver();
	const [d, setD, reset, adopt] = useDraft(view, observabilityDraft, observabilityDirty);
	const [log, setLog, resetLog, adoptLog] = useDraft(logs, diagnosticsDraft, diagnosticsDirty);
	const dirty = observabilityDirty(view, d);
	const logDirty = diagnosticsDirty(logs, log);
	const problems = observabilityProblems(view, d);
	const logProblem = diagnosticsProblem(logs, log);
	const patch = (id: ObservabilitySourceId, p: Partial<SourceDraft>) => setD((x) => ({ ...x, [id]: { ...x[id], ...p } }));
	const save = () => {
		if (dirty) {
			const rev = view.revision;
			void saver.run(() => ctl.saveSettings("observability", rev, { values: observabilityValues(d), secrets: observabilitySecrets(d) })).then((ok) => {
				if (!ok) return;
				setD((x) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, { ...v, secret: "", clearSecret: false }])) as typeof x);
				adopt(rev);
			});
		}
		if (logDirty) {
			const rev = logs.revision;
			void logsSaver.run(() => ctl.saveSettings("diagnostics", rev, { values: diagnosticsValues(log), secrets: diagnosticsSecrets(log) })).then((ok) => {
				if (!ok) return;
				setLog((x) => ({ ...x, secret: "", clearSecret: false }));
				adoptLog(rev);
			});
		}
	};
	return (
		<>
			<p className="settings-hint" data-testid="observability-intro">
				Add the monitoring you already run and the agent can look before it logs in to a host: <code>metrics_query</code> for numbers over time, <code>logs_query</code> for log lines, <code>monitor_status</code> for live system state and alerts. All three only read. Leave an address empty to leave that source out.
			</p>
			{SOURCES.map((meta) => {
				const id = meta.id;
				const draft = d[id];
				return (
					<SourceCard
						key={id}
						id={id}
						title={meta.label}
						hint={meta.hint}
						urlHint={`For example ${meta.urlExample}. Empty: not used.`}
						urlExample={meta.urlExample}
						auths={meta.auths}
						account={accountLabel(id, draft.auth)}
						accountType={id === "beszel" ? "email" : "text"}
						draft={draft}
						stored={secretStatus(view, id, draft.auth)}
						status={sourceStatus(view, id)}
						problem={problems[id]}
						onChange={(p) => patch(id, p)}
						test={async () => {
							const r = await ctl.observabilityTest(id, sourceValues(id, draft), sourceSecrets(draft));
							return r.ok ? { ok: true, line: { ok: r.result.ok, message: r.result.message, ...(r.result.ms === undefined ? {} : { time: `${r.result.ms} ms` }) } } : r;
						}}
						note={
							id === "beszel" && (
								<p className="dim small" data-testid="obs-beszel-hint">
									Beszel shows an account only the systems shared with it, and only its own alerts. A dedicated read-only user that is a member of each system works well.
								</p>
							)
						}
					/>
				);
			})}
			<SourceCard
				id="logs"
				title={DIAGNOSTICS_CARD.title}
				hint={DIAGNOSTICS_CARD.hint}
				urlLabel={DIAGNOSTICS_CARD.urlLabel}
				urlHint={DIAGNOSTICS_CARD.urlHint}
				urlExample={DIAGNOSTICS_CARD.urlExample}
				auths={DIAGNOSTICS_CARD.auths}
				account={log.auth === "basic" ? "Username" : undefined}
				draft={log}
				stored={diagnosticsSecretStatus(logs, log.auth)}
				status={diagnosticsStatus(logs)}
				problem={logProblem}
				onChange={(p) => setLog((x) => ({ ...x, ...p }))}
				testLabel="Send test"
				test={async () => {
					const r = await ctl.diagnosticsTest(httpSource(log), sourceSecrets(log));
					return r.ok ? { ok: true, line: diagnosticsTestLine(r.result) } : r;
				}}
				actions={
					<div className="owner-actions">
						<a className="btn btn-small" href={logsUrl()} download data-testid="logs-download">
							Download logs
						</a>
					</div>
				}
			/>
			<SaveBar
				busy={saver.busy || logsSaver.busy}
				error={saveErrors([
					{ name: "Monitoring sources", dirty, error: saver.error },
					{ name: "Diagnostic logs", dirty: logDirty, error: logsSaver.error },
				])}
				saved={saver.saved || logsSaver.saved}
				clear={() => {
					saver.clear();
					logsSaver.clear();
				}}
				problem={(dirty ? Object.values(problems)[0] : undefined) ?? (logDirty ? logProblem : undefined)}
				dirty={dirty || logDirty}
				onReset={() => {
					reset();
					resetLog();
				}}
				onSave={save}
			/>
		</>
	);
}

/** What a card's test button shows. */
interface TestLine {
	ok: boolean;
	message: string;
	time?: string;
}

interface SourceCardProps {
	id: string;
	title: string;
	hint: string;
	urlLabel?: string;
	urlHint: string;
	urlExample: string;
	auths: { id: string; label: string }[];
	/** The label of the account field, when this sign-in has one. */
	account: string | undefined;
	accountType?: "text" | "email";
	draft: SourceDraft;
	stored: { set: boolean; last4?: string };
	status: { text: string; tone: "green" | "amber" | "dim" };
	problem: string | undefined;
	onChange: (p: Partial<SourceDraft>) => void;
	testLabel?: string;
	test: () => Promise<{ ok: true; line: TestLine } | { ok: false; error: string }>;
	/** Buttons above the address. */
	actions?: ReactNode;
	/** Text under the sign-in fields. */
	note?: ReactNode;
}

function SourceCard({ id, title, hint, urlLabel = "Address", urlHint, urlExample, auths, account, accountType = "text", draft, stored, status, problem, onChange, testLabel = "Test", test, actions, note }: SourceCardProps) {
	const [state, setState] = useState<{ busy: boolean; result?: TestLine; error?: string }>({ busy: false });
	const field = secretField(draft.auth);
	const empty = draft.url.trim() === "";
	return (
		<Section title={title} hint={hint} testId={`obs-${id}`}>
			{actions}
			<Field label={urlLabel} hint={urlHint} id={`obs-${id}-url`}>
				<input id={`obs-${id}-url`} type="url" value={draft.url} onChange={(e) => onChange({ url: e.target.value })} spellCheck={false} autoComplete="off" placeholder={urlExample} data-testid={`obs-${id}-url`} />
			</Field>
			{!empty && (
				<>
					<Field label="Sign-in" id={`obs-${id}-auth`}>
						<select id={`obs-${id}-auth`} value={draft.auth} onChange={(e) => onChange({ auth: e.target.value, secret: "", clearSecret: false })} data-testid={`obs-${id}-auth`}>
							{auths.map((a) => (
								<option key={a.id} value={a.id}>
									{a.label}
								</option>
							))}
						</select>
					</Field>
					{account !== undefined && (
						<Field label={account} id={`obs-${id}-account`}>
							<input id={`obs-${id}-account`} type={accountType} value={draft.account} onChange={(e) => onChange({ account: e.target.value })} spellCheck={false} autoComplete="off" data-testid={`obs-${id}-account`} />
						</Field>
					)}
					{field !== undefined && (
						<Field label={secretLabel(draft.auth)} hint={stored.set && !draft.clearSecret ? `Saved (…${stored.last4 ?? "····"}). Leave empty to keep it, or type a new one to replace it.` : "Stored by this app and never shown again."} id={`obs-${id}-secret`}>
							<input id={`obs-${id}-secret`} type="password" value={draft.secret} onChange={(e) => onChange({ secret: e.target.value, clearSecret: false })} autoComplete="new-password" spellCheck={false} placeholder={stored.set ? "unchanged" : ""} data-testid={`obs-${id}-secret`} />
							{stored.set && (
								<button type="button" className="link-btn link-quiet" onClick={() => onChange({ clearSecret: !draft.clearSecret, secret: "" })} data-testid={`obs-${id}-clear`}>
									{draft.clearSecret ? "Keep the saved value" : "Forget the saved value"}
								</button>
							)}
						</Field>
					)}
					{note}
				</>
			)}
			{problem && (
				<p className="small red" role="alert" data-testid={`obs-${id}-problem`}>
					{problem}
				</p>
			)}
			<p className={`settings-hint ${status.tone === "dim" ? "" : status.tone}`} data-testid={`obs-${id}-status`} data-active={status.tone === "green"}>
				{status.text}
			</p>
			<div className="owner-actions">
				<button
					type="button"
					className="btn btn-small"
					disabled={state.busy || empty || problem !== undefined}
					onClick={() => {
						setState({ busy: true });
						void test().then((r) => setState(r.ok ? { busy: false, result: r.line } : { busy: false, error: r.error }));
					}}
					data-testid={`obs-${id}-test`}
				>
					{state.busy ? "Testing…" : testLabel}
				</button>
			</div>
			{state.result && (
				<p className={`small ${state.result.ok ? "green" : "red"}`} role="status" data-testid={`obs-${id}-test-result`}>
					{state.result.ok ? "✓" : "✗"} {state.result.message}
					{state.result.time !== undefined && <span className="dim"> · {state.result.time}</span>}
				</p>
			)}
			{state.error && (
				<p className="small red" role="alert">
					✗ {state.error}
				</p>
			)}
		</Section>
	);
}
