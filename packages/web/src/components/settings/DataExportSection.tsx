/** Settings → Account → All your data (admin only): export everything, show the export code once, download the file; and import. */
import { useState } from "react";
import { copyText } from "../../lib/clipboard.ts";
import { formatBytes } from "../../lib/format.ts";
import { DataImport } from "./DataImport.tsx";
import { downloadExport, exportFileUrl, makeDataExport } from "./data-export-lib.ts";
import { Section } from "./owner-ui.tsx";

type Phase = { at: "idle" } | { at: "making" } | { at: "failed"; error: string } | { at: "ready"; code: string; id: string; size: number; downloaded: boolean };

export function DataExportSection({ mock }: { mock: boolean }) {
	const [phase, setPhase] = useState<Phase>({ at: "idle" });
	const [copied, setCopied] = useState<boolean | null>(null);
	const make = async () => {
		setPhase({ at: "making" });
		setCopied(null);
		const r = await makeDataExport(mock);
		setPhase(r.ok ? { at: "ready", code: r.code, id: r.id, size: r.size, downloaded: false } : { at: "failed", error: r.error });
	};
	return (
		<Section id="account-data-export" title="All your data" hint="One encrypted file with your chats, settings, accounts, hosts, applets, memory and saved keys.">
			{phase.at !== "ready" && (
				<div className="account-actions">
					<button type="button" className="btn btn-small" data-testid="data-export-make" disabled={phase.at === "making"} onClick={() => void make()}>
						Export your data
					</button>
					{phase.at === "making" && (
						<span className="dim small" role="status" data-testid="data-export-making">
							Making the file… This can take a few minutes. Keep this page open.
						</span>
					)}
				</div>
			)}
			{phase.at === "failed" && (
				<p className="ep-error account-flat" role="alert" data-testid="data-export-error">
					{phase.error}
				</p>
			)}
			{phase.at === "ready" && (
				<div data-testid="data-export-ready">
					<p className="account-note" role="status">
						Copy the export code first. It opens the file and is shown only once.
					</p>
					<div className="account-actions">
						<code className="export-code" data-testid="data-export-code">
							{phase.code}
						</code>
						<button type="button" className="btn btn-small" data-testid="data-export-copy" onClick={() => void copyText(phase.code).then(setCopied)}>
							{copied === true ? "✓ Copied" : "Copy"}
						</button>
						{copied === false && <span className="amber small">Could not copy. Select the code and copy it.</span>}
					</div>
					<div className="account-actions">
						<a
							className="btn btn-small"
							href={exportFileUrl(phase.id)}
							download
							data-testid="data-export-download"
							onClick={(e) => {
								void downloadExport(e, mock, phase.id).then((there) =>
									setPhase((now) => {
										if (now.at !== "ready" || now.id !== phase.id) return now;
										return there ? { ...now, downloaded: true } : { at: "failed", error: "The file is not there any more. Export your data again." };
									}),
								);
							}}
						>
							Download the file ({formatBytes(phase.size)})
						</a>
					</div>
					{phase.downloaded && (
						<div data-testid="data-export-downloaded" role="status">
							<p className="account-note">Keep the file and the code apart. Anything you do here after the export is not in the file.</p>
							<p className="account-note">Not in the file: installed packages, MCP server programs and diagnostic logs.</p>
						</div>
					)}
				</div>
			)}
			<DataImport mock={mock} />
		</Section>
	);
}
