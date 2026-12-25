/** The composer's part of attachments: the button, the waiting files, and dropping files onto the chat. */
import { useEffect, useRef, useState } from "react";
import { fileSize } from "./files.ts";
import type { Chip } from "./useAttachments.ts";

/** Phones offer camera, gallery and files for this list. */
const ACCEPT = "image/png,image/jpeg,image/webp,image/gif,text/*,application/json,.md,.json,.yaml,.yml,.csv,.log,.txt,.toml,.ini,.conf,.sh,.py,.js,.ts,.tsx,.jsx,.go,.rs,.java,.c,.h,.cpp,.sql,.xml,.svg";

export function AttachButton({ onFiles, disabled }: { onFiles: (files: File[]) => void; disabled: boolean }) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<>
			<button type="button" className="attach-btn" data-testid="composer-attach" aria-label="Attach photos or text files" title="Attach photos or text files" disabled={disabled} onClick={() => input.current?.click()}>
				<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
					<path d="M21 11.5 12.5 20a5 5 0 0 1-7-7l9-9a3.3 3.3 0 0 1 4.7 4.7l-9 9a1.7 1.7 0 0 1-2.4-2.4L16 7" />
				</svg>
			</button>
			<input
				ref={input}
				type="file"
				multiple
				hidden
				accept={ACCEPT}
				data-testid="composer-file"
				onChange={(e) => {
					onFiles([...(e.target.files ?? [])]);
					e.target.value = "";
				}}
			/>
		</>
	);
}

export function AttachChips({ chips, blind, onRemove }: { chips: readonly Chip[]; blind: boolean; onRemove: (key: number) => void }) {
	if (chips.length === 0) return null;
	return (
		<ul className="attach-chips" aria-label="Files to send">
			{chips.map((c) => {
				const error = c.error ?? (blind && c.isImage ? "This model cannot see pictures." : undefined);
				return (
					<li key={c.key} className={`attach-chip ${error ? "bad" : ""}`}>
						{c.preview ? <img src={c.preview} alt="" width="36" height="36" /> : <span className="attach-kind" aria-hidden="true">{c.isImage ? "▣" : "≡"}</span>}
						<span className="attach-about">
							<span className="attach-name">{c.name}</span>
							<span className="attach-note" role={error ? "alert" : "status"}>
								{error ?? (c.uploaded ? fileSize(c.size) : "uploading…")}
							</span>
						</span>
						<button type="button" className="attach-x" aria-label={`Remove ${c.name}`} onClick={() => onRemove(c.key)}>
							✕
						</button>
					</li>
				);
			})}
		</ul>
	);
}

const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files") === true;
/** Dialogs have their own file fields. */
const elsewhere = (e: DragEvent) => e.target instanceof Element && e.target.closest('[role="dialog"]') !== null;

/**
 * Files dropped anywhere on the page go to the composer; true while some are held over it. While another page covers the
 * chat (`covered`) a drop is refused: it must neither wait unseen in the chat nor open in place of the app.
 */
export function useFileDrop(onFiles: (files: File[]) => void, enabled: boolean, covered: boolean): boolean {
	const [over, setOver] = useState(false);
	useEffect(() => {
		if (!enabled) return;
		const hover = (e: DragEvent) => {
			if (!hasFiles(e) || elsewhere(e)) return;
			e.preventDefault();
			if (covered) e.dataTransfer!.dropEffect = "none";
			setOver(!covered);
		};
		const leave = (e: DragEvent) => e.relatedTarget === null && setOver(false);
		const drop = (e: DragEvent) => {
			setOver(false);
			if (!hasFiles(e) || elsewhere(e) || e.defaultPrevented) return;
			e.preventDefault();
			if (!covered) onFiles([...(e.dataTransfer?.files ?? [])]);
		};
		window.addEventListener("dragover", hover);
		window.addEventListener("dragleave", leave);
		window.addEventListener("drop", drop);
		return () => {
			window.removeEventListener("dragover", hover);
			window.removeEventListener("dragleave", leave);
			window.removeEventListener("drop", drop);
			setOver(false);
		};
	}, [onFiles, enabled, covered]);
	return over;
}
