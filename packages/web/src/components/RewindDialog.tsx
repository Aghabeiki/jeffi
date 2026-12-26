import type { UserItem } from "@jeffi/shared/protocol";
import { useState } from "react";
import { createPortal } from "react-dom";
import { useAppState, useController } from "../hooks.ts";
import { fileNames } from "./attachments/files.ts";
import { Dialog } from "./Overlays.tsx";
import { copyBlocked, rewindFailed } from "./settings/prompt-lib.ts";

/** Confirm a rewind: a new chat from everything before `item`, whose text then waits in that chat's input. */
export function RewindDialog({ item, conversationId, onClose }: { item: UserItem; conversationId: string; onClose: () => void }) {
	const ctl = useController();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const blocked = useAppState((s) => {
		const conv = s.conversations.find((c) => c.id === conversationId);
		return conv && copyBlocked(conv.status);
	});
	const confirm = async () => {
		setBusy(true);
		setError(null);
		const r = await ctl.conversationCopy(conversationId, { entryId: item.id });
		setBusy(false);
		if (!r.ok) return setError(rewindFailed(r.error));
		onClose();
	};
	return createPortal(
		<Dialog title="Rewind" onClose={busy ? () => undefined : onClose}>
			<div className="delete-dialog" data-testid="rewind-dialog">
				<p className="delete-title rewind-quote">{item.text || fileNames(item.attachments)}</p>
				<p>A new chat is made from everything before this message. This chat stays as it is.</p>
				<p>Actions already done (lights, files, commands) are not undone.</p>
				<p className="dim small">Your message waits in the new chat's input. It is not sent.</p>
				{blocked && !busy && (
					<p className="amber" role="status" data-testid="rewind-blocked">
						{blocked}
					</p>
				)}
				{error && (
					<p className="delete-error red" role="alert" data-testid="rewind-error">
						{error}
					</p>
				)}
				<div className="delete-actions">
					<button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy} data-testid="rewind-cancel">
						Cancel
					</button>
					<button type="button" className="btn btn-primary" onClick={() => void confirm()} disabled={busy || blocked !== undefined} data-testid="rewind-confirm">
						{busy ? "Rewinding…" : "Rewind"}
					</button>
				</div>
			</div>
		</Dialog>,
		document.body,
	);
}
