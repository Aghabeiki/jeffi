/** Private / Household choice on an empty chat of someone who may share it (shown before the first message). */
import type { ConversationVisibility } from "@jeffi/shared/protocol";
import { useCallback, useEffect, useState } from "react";
import { useAppState, useController } from "../hooks.ts";
import { useAuth } from "../state/auth.ts";
import { convRowMenu } from "./settings/prompt-lib.ts";

export function ComposerVisibility({ toast }: { toast: (text: string, level?: "info" | "error") => void }) {
	const ctl = useController();
	const auth = useAuth();
	const currentId = useAppState((s) => s.currentId);
	const currentConv = useAppState((s) => s.conversations.find((c) => c.id === s.currentId));
	const rootId = useAppState((s) => s.rootConversationId);
	const convLoaded = useAppState((s) => Boolean(s.conv && s.conv.id === s.currentId && s.conv.loaded));
	const convEmpty = useAppState(
		(s) => Boolean(s.conv && s.conv.id === s.currentId && s.conv.items.length === 0 && !s.conv.hasEarlier && s.conv.live.status === "idle" && s.conv.live.queue.length === 0),
	);
	const hasOutbox = useAppState((s) => s.currentId !== undefined && s.outbox.some((m) => m.conversationId === s.currentId));
	const mayShare =
		currentConv !== undefined &&
		!currentConv.archived &&
		convRowMenu(currentConv, rootId, { role: auth.role, userId: auth.user?.userId, allowedAreas: auth.user?.allowedAreas }).mayShare;
	const showVisibility = Boolean(mayShare && convLoaded && convEmpty && !hasOutbox);
	const [savingVis, setSavingVis] = useState(false);
	const [optVis, setOptVis] = useState<ConversationVisibility | null>(null);
	useEffect(() => {
		setOptVis(null);
		setSavingVis(false);
	}, [currentId]);
	const serverVis: ConversationVisibility = currentConv?.visibility === "household" ? "household" : "private";
	useEffect(() => {
		if (optVis !== null && serverVis === optVis) setOptVis(null);
	}, [optVis, serverVis]);
	const household = (optVis ?? serverVis) === "household";
	const setVisibility = useCallback(
		async (next: ConversationVisibility) => {
			if (!currentId || savingVis) return;
			if ((optVis ?? serverVis) === next) return;
			setOptVis(next);
			setSavingVis(true);
			const r = await ctl.conversationUpdate(currentId, { visibility: next });
			setSavingVis(false);
			if (!r.ok) {
				setOptVis(null);
				toast(r.error, "error");
			}
		},
		[currentId, savingVis, optVis, serverVis, ctl, toast],
	);

	const onVisKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
		if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
		e.preventDefault();
		const next: ConversationVisibility = household ? "private" : "household";
		void setVisibility(next);
		const target = e.currentTarget.querySelector<HTMLButtonElement>(`[data-testid="visibility-${next}"]`);
		target?.focus();
	};

	if (!showVisibility) return null;
	return (
		<div className="composer-visibility" data-testid="composer-visibility">
			<div className="seg" role="radiogroup" aria-label="Chat visibility" onKeyDown={onVisKeyDown}>
				<button type="button" role="radio" aria-checked={!household} className={`seg-btn ${!household ? "on" : ""}`} disabled={savingVis} onClick={() => void setVisibility("private")} data-testid="visibility-private">
					Private
				</button>
				<button type="button" role="radio" aria-checked={household} className={`seg-btn ${household ? "on" : ""}`} disabled={savingVis} onClick={() => void setVisibility("household")} data-testid="visibility-household">
					Household
				</button>
			</div>
			<span className="composer-visibility-hint dim">{household ? "Everyone in the home" : "Only you"}</span>
		</div>
	);
}
