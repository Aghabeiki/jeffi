/** "Import your data": the form under Settings → Account → All your data, and the link to it in an empty first chat. */
import { useEffect, useRef, useState } from "react";
import { useController } from "../../hooks.ts";
import { useAuth } from "../../state/auth.ts";
import { fetchImportEmpty, importData, type ImportStep } from "./data-import-lib.ts";

/** Set by the chat's link: the form scrolls into view when it appears. */
let asked = false;

function useImportEmpty(mock: boolean): boolean | undefined {
	const [empty, setEmpty] = useState<boolean>();
	useEffect(() => {
		let live = true;
		void fetchImportEmpty(mock).then((is) => live && setEmpty(is));
		return () => {
			live = false;
		};
	}, [mock]);
	return empty;
}

/** In the empty first chat, for an admin of an install that takes an import. */
export function ImportLink() {
	const ctl = useController();
	if (useImportEmpty(useAuth().mock) !== true) return null;
	return (
		<button
			type="button"
			className="link-btn import-link"
			data-testid="data-import-link"
			onClick={() => {
				asked = true;
				ctl.settingsOpen("account");
			}}
		>
			Import your data
		</button>
	);
}

type Phase = { at: "idle" } | ImportStep | { at: "failed"; error: string } | { at: "done" };

export function DataImport({ mock }: { mock: boolean }) {
	const empty = useImportEmpty(mock);
	const [file, setFile] = useState<File>();
	const [code, setCode] = useState("");
	const [phase, setPhase] = useState<Phase>({ at: "idle" });
	/** The upload the server holds for `file`. */
	const uploaded = useRef<string | undefined>(undefined);
	const top = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (empty === undefined || !asked) return;
		asked = false;
		top.current?.scrollIntoView({ block: "start" });
	}, [empty]);
	if (empty === undefined) return null;
	const working = phase.at === "sending" || phase.at === "checking";
	const run = async () => {
		if (file === undefined) return;
		const outcome = await importData(file, code, setPhase, uploaded.current);
		uploaded.current = outcome.ok ? undefined : outcome.id;
		setPhase(outcome.ok ? { at: "done" } : { at: "failed", error: outcome.error });
	};
	return (
		<div className="data-import" ref={top} data-testid="data-import">
			<h4 id="account-data-import">Import your data</h4>
			{!empty ? (
				<p className="account-note" data-testid="data-import-not-empty">
					Importing works only on a new, empty Jeffi.
				</p>
			) : phase.at === "done" ? (
				<p className="account-note" role="status" data-testid="data-import-done">
					Jeffi restarts now. Sign in again in a moment. If it does not come back, start it.
				</p>
			) : (
				<form
					className="ep-grid account-form"
					aria-labelledby="account-data-import"
					onSubmit={(e) => {
						e.preventDefault();
						if (!working && code.trim() !== "") void run();
					}}
				>
					<label className="ep-field" htmlFor="import-data-file">
						File
					</label>
					<input
						id="import-data-file"
						type="file"
						data-testid="data-import-file"
						disabled={working}
						onChange={(e) => {
							uploaded.current = undefined;
							setFile(e.target.files?.[0]);
							setPhase({ at: "idle" });
						}}
					/>
					<label className="ep-field" htmlFor="import-data-code">
						Export code
					</label>
					<input id="import-data-code" type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} data-testid="data-import-code" value={code} readOnly={working} onChange={(e) => setCode(e.target.value)} />
					<span />
					<span className="dim small">This replaces everything on this Jeffi, also its settings and accounts.</span>
					<span />
					<div className="account-actions account-actions-inline">
						<button type="submit" className="btn btn-small" data-testid="data-import-start" disabled={working || file === undefined || code.trim() === ""}>
							Import
						</button>
						{phase.at === "sending" && (
							<>
								<progress max={100} value={phase.percent} aria-label="Sending the file" />
								<span className="dim small" role="status" data-testid="data-import-progress">
									Sending the file… {phase.percent}%
								</span>
							</>
						)}
						{phase.at === "checking" && (
							<span className="dim small" role="status" data-testid="data-import-progress">
								Checking the file… Keep this page open.
							</span>
						)}
					</div>
				</form>
			)}
			{phase.at === "failed" && (
				<p className="ep-error account-flat" role="alert" data-testid="data-import-error">
					{phase.error}
				</p>
			)}
		</div>
	);
}
