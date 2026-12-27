import { type AssistantItem, type EpisodeFoldItem, type NoticeItem, type RunFailureInfo, runFailureWords, type UserItem } from "@jeffi/shared/protocol";
import { memo, useState } from "react";
import { fileNames } from "./attachments/files.ts";
import { SentFiles } from "./attachments/SentFiles.tsx";
import { useAppState, useController } from "../hooks.ts";
import { formatClock } from "../lib/format.ts";
import { episodeDate, type Row } from "../lib/transcript.ts";
import { runAccess } from "../state/store.ts";
import type { OutgoingMessage } from "../state/store.ts";
import { useAuth } from "../state/auth.ts";
import { ApprovalBatchPrompt } from "./ApprovalBatchPrompt.tsx";
import { ApprovalPrompt } from "./ApprovalPrompt.tsx";
import { Markdown } from "./Markdown.tsx";
import { mayRewind } from "./settings/prompt-lib.ts";
import { ToolCallView } from "./ToolCallView.tsx";

function Thinking({ text, live }: { text: string; live?: boolean }) {
	const [open, setOpen] = useState(false);
	return (
		<div className="thinking">
			<button type="button" className="thinking-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
				<span aria-hidden="true">✻</span> {live ? "Thinking…" : "Thought"} <span className="thinking-toggle">{open ? "(hide)" : "(show)"}</span>
			</button>
			{open && <div className="thinking-body">{text}</div>}
		</div>
	);
}

const UserRow = memo(function UserRow({ item, onRewind }: { item: UserItem; onRewind: (item: UserItem) => void }) {
	const owner = item.source === "owner";
	const me = useAuth().user?.userId;
	const mine = useAppState((s) => {
		const conv = s.conversations.find((c) => c.id === s.currentId);
		return conv !== undefined && mayRewind(conv, item, me);
	});
	const chatId = useAppState((s) => s.conv?.id);
	return (
		<div className="row row-user">
			{!owner && <div className="user-source">{item.source}</div>}
			{owner && item.author && <div className="user-source user-author">{item.author.name}</div>}
			<div className={`prompt-box ${owner ? "" : "prompt-trigger"}`}>
				<span className="caret" aria-hidden="true">
					&gt;
				</span>
				<div className="prompt-text">{item.text}</div>
				{mine && (
					<button type="button" className="md-copy prompt-rewind" aria-haspopup="dialog" onClick={() => onRewind(item)} data-testid="rewind">
						Rewind
					</button>
				)}
				<time className="prompt-time" dateTime={new Date(item.at).toISOString()}>
					{formatClock(item.at)}
				</time>
			</div>
			{item.attachments && chatId && <SentFiles conversationId={chatId} itemId={item.id} attachments={item.attachments} />}
		</div>
	);
});

const AssistantRow = memo(function AssistantRow({ item }: { item: AssistantItem }) {
	return (
		<div className="row row-assistant">
			{item.thinking ? <Thinking text={item.thinking} /> : null}
			{item.text.trim() ? (
				<div className="said">
					<span className="marker marker-said" aria-hidden="true">
						●
					</span>
					<Markdown text={item.text} />
				</div>
			) : null}
			{item.stop === "aborted" && (
				<div className="stopped amber">
					<span className="connector">⎿</span> Interrupted by user
				</div>
			)}
			{item.stop === "length" && (
				<div className="stopped amber">
					<span className="connector">⎿</span> Cut off: output length limit
				</div>
			)}
			{item.stop !== "aborted" && (item.stop === "error" || item.errorText) && (
				<div className="stopped red">
					<span className="connector">⎿</span> {item.errorText ?? "The model returned an error."}
				</div>
			)}
		</div>
	);
});

function StreamingRow({ text, thinking }: { text: string; thinking?: string }) {
	return (
		<div className="row row-assistant streaming">
			{thinking && !text ? <Thinking text={thinking} live /> : thinking ? <Thinking text={thinking} /> : null}
			{text ? (
				<div className="said">
					<span className="marker marker-said" aria-hidden="true">
						●
					</span>
					<Markdown text={text} />
				</div>
			) : null}
		</div>
	);
}

const NoticeRow = memo(function NoticeRow({ item }: { item: NoticeItem }) {
	const glyph = item.code === "compaction" ? "⧉" : item.code === "reset" ? "↺" : item.level === "error" ? "✗" : item.level === "warn" ? "!" : "※";
	return (
		<div className={`row row-notice notice-${item.level}`} role={item.level === "error" ? "alert" : undefined}>
			<span className="notice-glyph" aria-hidden="true">
				{glyph}
			</span>
			<span className="notice-text">{item.text}</span>
			<time className="notice-time">{formatClock(item.at)}</time>
		</div>
	);
});

/** A fold on the primary timeline: a kept episode is a quiet labelled divider (its summary on demand), a routine one a faint break. */
const EpisodeRow = memo(function EpisodeRow({ item }: { item: EpisodeFoldItem }) {
	const [open, setOpen] = useState(false);
	const date = episodeDate(item.at);
	if (!item.kept) {
		return (
			<div className="row ep-row ep-routine" data-testid={`episode-${item.id}`}>
				<div className="ep-divider" role="separator" aria-label={`Earlier · ${date}`}>
					<span className="ep-line" aria-hidden="true" />
					<span>Earlier · {date}</span>
					<span className="ep-line" aria-hidden="true" />
				</div>
			</div>
		);
	}
	return (
		<div className={`row ep-row ep-cat-${item.category}`} data-testid={`episode-${item.id}`}>
			<div className="ep-divider" role="group" aria-label={`Episode ${date}: ${item.hint}`}>
				<span className="ep-line" aria-hidden="true" />
				<span className="ep-dot" aria-hidden="true" />
				<time className="ep-date" dateTime={new Date(item.at).toISOString()}>
					{date}
				</time>
				<span className="ep-sep" aria-hidden="true">
					·
				</span>
				<span className="ep-hint" title={item.hint}>
					{item.hint}
				</span>
				{item.summary ? (
					<button type="button" className="ep-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
						summary {open ? "▴" : "▾"}
					</button>
				) : null}
				<span className="ep-line" aria-hidden="true" />
			</div>
			{open && item.summary ? (
				<div className="ep-summary">
					<Markdown text={item.summary} />
				</div>
			) : null}
		</div>
	);
});

/** `no_model` is the default's; `no_model: <sentence>` is the chat's own model. */
function sendError(error: string | undefined): string {
	if (error === "no_model") return "No model is configured on the agent.";
	return error?.startsWith("no_model: ") ? error.slice("no_model: ".length) : `Rejected: ${error}`;
}

function OutgoingRow({ msg }: { msg: OutgoingMessage }) {
	const ctl = useController();
	const auth = useAuth();
	// In a household chat your own message shows your name from the first moment, as it will once the server has it.
	const household = useAppState((st) => st.conversations.find((c) => c.id === st.currentId)?.visibility === "household");
	return (
		<div className={`row row-user outgoing ${msg.state}`}>
			{household && <div className="user-source user-author">{auth.user?.displayName || auth.username}</div>}
			<div className="prompt-box">
				<span className="caret" aria-hidden="true">
					&gt;
				</span>
				<div className="prompt-text">{[msg.text, fileNames(msg.attachments)].filter(Boolean).join(" · ")}</div>
				<span className="prompt-time">{msg.state === "failed" ? "not sent" : msg.state === "sent" ? "sent" : msg.attempts > 1 ? "resending…" : "sending…"}</span>
			</div>
			{msg.state === "failed" && (
				<div className="outgoing-error">
					<span className="red">✗ {sendError(msg.error)}</span>
					<button type="button" className="btn btn-small" onClick={() => ctl.client.retry(msg.requestId)}>
						Retry
					</button>
					<button type="button" className="btn btn-small btn-ghost" onClick={() => ctl.discard(msg.requestId)}>
						Discard
					</button>
				</div>
			)}
		</div>
	);
}

function FailureRow({ failure }: { failure: RunFailureInfo }) {
	const ctl = useController();
	const auth = useAuth();
	// Continue and Retry resume the run: the server allows that only to the person who started it.
	const mayResume = useAppState((s) => runAccess(s.conv?.live.runOwner, auth.role).steer);
	const [busy, setBusy] = useState(false);
	const { title, hint, fault, action } = runFailureWords(failure, auth.role === "admin");
	const actions = action && (
		<div className="failure-actions">
			{mayResume && (
				<button
					type="button"
					className="btn btn-small"
					disabled={busy}
					onClick={async () => {
						setBusy(true);
						await ctl.continueRun();
						setBusy(false);
					}}
				>
					{busy ? (action === "Retry" ? "Retrying…" : "Continuing…") : action}
				</button>
			)}
			<span className="dim">{mayResume ? "or send a new message" : `only the person who started it can ${action.toLowerCase()}`}</span>
		</div>
	);
	if (!fault) {
		return (
			<div className="row row-failure row-notice">
				<span className="notice-glyph" aria-hidden="true">
					※
				</span>
				<div>
					<div>{title}</div>
					{hint && <div>{hint}</div>}
					{actions}
				</div>
			</div>
		);
	}
	return (
		<div className="row row-failure" role="alert">
			<div className="failure-box">
				<div className="red">✗ {title}</div>
				{hint && <div>{hint}</div>}
				{failure.detail && <div className="failure-detail">{failure.detail}</div>}
				{actions}
			</div>
		</div>
	);
}

export function RowView({ row, activeApprovalId, onRewind }: { row: Row; activeApprovalId?: string; onRewind: (item: UserItem) => void }) {
	switch (row.kind) {
		case "user":
			return <UserRow item={row.item} onRewind={onRewind} />;
		case "assistant":
			return <AssistantRow item={row.item} />;
		case "notice":
			return <NoticeRow item={row.item} />;
		case "episode":
			return <EpisodeRow item={row.item} />;
		case "tool":
			return (
				<div className="row row-tool">
					<ToolCallView row={row} activeApprovalId={activeApprovalId} />
				</div>
			);
		case "streaming":
			return <StreamingRow text={row.text} thinking={row.thinking} />;
		case "outgoing":
			return <OutgoingRow msg={row.msg} />;
		case "approval":
			return (
				<div className="row row-tool">
					{row.batch ? (
						<ApprovalBatchPrompt approvals={row.batch} active={row.batch.some((a) => a.id === activeApprovalId)} />
					) : (
						<ApprovalPrompt approval={row.approval} active={row.approval.id === activeApprovalId} />
					)}
				</div>
			);
		case "summary_failed":
			return (
				<div className="row row-notice">
					<span className="notice-glyph" aria-hidden="true">
						⧉
					</span>
					<span>The older part of this chat could not be summarized. Jeffi tries again later.</span>
				</div>
			);
		case "failure":
			return <FailureRow failure={row.failure} />;
	}
}
