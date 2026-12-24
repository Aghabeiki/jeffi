import { useState } from "react";
import { createPortal } from "react-dom";
import { useController } from "../hooks.ts";
import { deleteSummary } from "./settings/prompt-lib.ts";
import { Dialog } from "./Overlays.tsx";

/**
 * Confirm a permanent delete: one chat (with its sub-agent chats), or every archived chat. Rendered in a portal so the
 * phone drawer's own stacking and transform never clip it.
 */
export function DeleteChatDialog({ target, title, onClose, onDone }: { target: { conversationId: string } | { allArchived: true }; title: string; onClose: () => void; onDone?: (message: string) => void }) {
	const ctl = useController();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const bulk = "allArchived" in target;
	const confirm = async () => {
		setBusy(true);
		setError(null);
		const r = await ctl.conversationDelete(target);
		setBusy(false);
		if (!r.ok) return setError(r.error);
		onDone?.(deleteSummary(r.data));
		onClose();
	};
	return createPortal(
		<Dialog title={bulk ? "Delete all archived chats" : "Delete chat"} onClose={busy ? () => undefined : onClose}>
			<div className="delete-dialog" data-testid="delete-dialog">
				{!bulk && <p className="delete-title">{title}</p>}
				<p>{bulk ? "Delete all archived chats and their sub-agent chats permanently? This can't be undone." : "Delete this chat and its sub-agent chats permanently? This can't be undone."}</p>
				<p className="dim small">Their messages, tool results, browser files and review-queue entries go. Incidents and notes you kept stay.</p>
				{error && (
					<p className="delete-error red" role="alert" data-testid="delete-error">
						{error}
					</p>
				)}
				<div className="delete-actions">
					<button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy} data-testid="delete-cancel">
						Cancel
					</button>
					<button type="button" className="btn btn-deny" onClick={() => void confirm()} disabled={busy} data-testid="delete-confirm">
						{busy ? "Deleting…" : bulk ? "Delete all" : "Delete"}
					</button>
				</div>
			</div>
		</Dialog>,
		document.body,
	);
}
