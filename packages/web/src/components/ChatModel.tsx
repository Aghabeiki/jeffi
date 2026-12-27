/** The open chat's model: its name in the status bar, the card that changes it, and the notice when it is gone. */
import { useState } from "react";
import { createPortal } from "react-dom";
import { type ChatModelOption, mayChangeChatModel, missingModelText, type ModelPick, type ModelThinkingLevel } from "@jeffi/shared/protocol";
import { useAppState, useController, useMediaQuery } from "../hooks.ts";
import { useAuth } from "../state/auth.ts";
import { Dialog } from "./Overlays.tsx";
import { ModelPicker } from "./settings/ModelPicker.tsx";
import { modelChange, smallWindowNote } from "./settings/models-lib.ts";
import { ThinkingSelect } from "./settings/ModelShared.tsx";
import "./settings/settings.css";
import { useFooterCard } from "./useFooterCard.ts";

const TITLE = "Model for this chat";

function find(catalog: ChatModelOption[] | undefined, pick: ModelPick | undefined): ChatModelOption | undefined {
	return catalog?.find((m) => m.provider === pick?.provider && m.id === pick?.modelId);
}

function useOpenChat() {
	const auth = useAuth();
	const chat = useAppState((s) => s.conversations.find((c) => c.id === s.currentId));
	const chatModels = useAppState((s) => s.chatModels);
	const mayChange = chat !== undefined && mayChangeChatModel(chat, { userId: auth.user?.userId, role: auth.role });
	const own = chat?.ownModel;
	const gone = own !== undefined && chatModels !== undefined && find(chatModels.catalog, own) === undefined;
	return { chat, chatModels, mayChange, own, gone, isAdmin: auth.role === "admin" };
}

/** Whether the open chat's model takes pictures (not known yet: yes; the server checks again). */
export function useChatSeesPictures(): boolean {
	const { chatModels, own } = useOpenChat();
	return (own ? find(chatModels?.catalog, own)?.image : chatModels?.default.image) ?? true;
}

/** `plain`: the name only, on pages that are not about this chat. */
export function ChatModelButton({ plain = false }: { plain?: boolean }) {
	const ctl = useController();
	const { chat, chatModels, mayChange, own, gone, isAdmin } = useOpenChat();
	const ready = useAppState((s) => s.agent?.modelReady);
	const liveId = useAppState((s) => s.conv?.live.model);
	const phone = useMediaQuery("(max-width: 759px)");
	const card = useFooterCard(!phone);

	const subagent = chat?.kind === "subagent";
	const live = chatModels?.catalog.find((m) => m.id === liveId)?.name ?? liveId;
	const chosen = own ? (find(chatModels?.catalog, own)?.name ?? own.name) : chatModels?.default.name;
	const name = (subagent ? live : chosen) ?? "…";
	// Its own model must be there; on Default, the default must be ready.
	const amber = own ? gone : ready === false;
	const noModels = chatModels?.catalog.length === 0;
	const className = `f-item f-model ${amber ? "amber" : own ? "f-model-own" : ""}`;
	// With no model at all there is nothing to pick: an admin goes to Settings.
	const toSettings = isAdmin && noModels;

	if (plain || (!mayChange && !toSettings)) {
		const household = chat?.kind === "chat" && chat.visibility === "household" && !isAdmin;
		return (
			<span className={className} title={household ? "Only an admin can change this." : undefined} data-testid="footer-model">
				{name}
			</span>
		);
	}
	const panel = chat && chatModels && <ChatModelPanel onClose={card.close} />;
	return (
		<span className="f-cost f-model-slot">
			<button
				ref={card.button}
				type="button"
				className={`${className} f-cost-btn`}
				title={toSettings ? "No model credentials configured — open model settings" : TITLE}
				aria-haspopup="dialog"
				aria-expanded={card.open}
				onClick={() => (toSettings ? ctl.settingsOpen("models") : card.toggle())}
				data-testid="footer-model"
			>
				{name}
			</button>
			{card.open &&
				(phone ? (
					createPortal(
						<Dialog title={TITLE} onClose={card.close}>
							{panel}
						</Dialog>,
						document.body,
					)
				) : (
					<div ref={card.card} className="cost-card model-card" role="dialog" aria-label={TITLE} style={{ left: card.anchor.left, bottom: card.anchor.bottom }}>
						<div className="cost-card-title">{TITLE}</div>
						{panel}
					</div>
				))}
		</span>
	);
}

/** A pick saves at once; the card stays open. */
export function ChatModelPanel({ onClose }: { onClose: () => void }) {
	const ctl = useController();
	const { chat, chatModels, own } = useOpenChat();
	const [error, setError] = useState<string | null>(null);
	if (!chat || !chatModels) return null;
	const model = find(chatModels.catalog, own ?? chatModels.default);
	const levels = model?.thinkingLevels ?? [];
	const small = smallWindowNote(model);

	const save = async (change: { model?: ModelPick | null; thinking?: ModelThinkingLevel | null }) => {
		setError(null);
		const r = await ctl.conversationUpdate(chat.id, change);
		if (!r.ok) setError(r.error);
	};
	const pick = (m: ChatModelOption | null) => void save(modelChange(m, chat.ownThinking));
	// Nothing chosen: the default model's level if the chat follows it, else off, where the model can be switched off.
	const unset = (own ? undefined : chatModels.default.thinking) ?? (levels.includes("off") ? "off" : undefined);

	return (
		<div className="model-panel">
			<ModelPicker catalog={chatModels.catalog} current={own} label="this chat" defaultName={chatModels.default.name} onPick={pick} onClose={onClose} />
			<ThinkingSelect
				className="model-thinking"
				levels={levels}
				value={chat.ownThinking}
				first={unset ? `default (${unset})` : "default"}
				label="Thinking level"
				onChange={(thinking) => void save({ thinking })}
			/>
			{small && (
				<div className="role-reason dim" role="note">
					{small}
				</div>
			)}
			{error && (
				<div className="role-reason red" role="alert">
					{error}
				</div>
			)}
		</div>
	);
}

/** Above the composer: the chat's own model cannot run any more. */
export function ModelGone() {
	const { own, gone, mayChange } = useOpenChat();
	if (!own || !gone) return null;
	return (
		<div className="model-gone" role="status" data-testid="model-gone">
			<span className="amber" aria-hidden="true">
				▲
			</span>{" "}
			{missingModelText(own.name, mayChange)}
		</div>
	);
}
