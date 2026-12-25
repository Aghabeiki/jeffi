import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAppState, useController } from "../hooks.ts";
import { nextPrefill, type Prefilled } from "./applets/applets-lib.ts";
import { keyConsumed } from "../lib/focus.ts";
import { composerSendable, foldToast, isCommand, isKnownSlash, parseSlash, slashCommandsFor, slashMatches } from "../lib/slash.ts";
import { useAuth } from "../state/auth.ts";
import { isCurrentPrimary, runAccess } from "../state/store.ts";
import { AttachButton, AttachChips, useFileDrop } from "./attachments/AttachControls.tsx";
import { holdsSend, pastedFiles, useAttachments } from "./attachments/useAttachments.ts";
import { ModelGone, useChatSeesPictures } from "./ChatModel.tsx";
import { ComposerHints } from "./ComposerHints.tsx";
import { ComposerQueue } from "./ComposerQueue.tsx";
import { ComposerVisibility } from "./ComposerVisibility.tsx";
import { SlashPopup } from "./SlashPopup.tsx";
import { useComposerHistory } from "./useComposerHistory.ts";

/** A tap that lands on Stop this soon after Send is the second half of a double-tap, not a request to stop. */
const STOP_AFTER_SEND_GUARD_MS = 350;

/** Phones and tablets: Enter types a newline and the ↑ button sends (there is no Shift on a touch keyboard). */
const coarsePointer = () => typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)")?.matches === true;

export interface ComposerActions {
	openHosts(): void;
	openApprovals(): void;
	openHelp(): void;
	openTour(): void;
	toast(text: string, level?: "info" | "error"): void;
}

export function Composer({ actions, inputRef }: { actions: ComposerActions; inputRef: React.RefObject<HTMLTextAreaElement | null> }) {
	const ctl = useController();
	const auth = useAuth();
	const interrupt = useCallback(() => void ctl.abort().then((r) => !r.ok && actions.toast(`Interrupt failed: ${r.error}`, "error")), [ctl, actions]);
	const sentAt = useRef(0);
	const stopClick = useCallback(() => {
		if (Date.now() - sentAt.current >= STOP_AFTER_SEND_GUARD_MS) interrupt();
	}, [interrupt]);
	const coarse = useMemo(coarsePointer, []);
	const primary = useAppState(isCurrentPrimary);
	const commands = useMemo(() => slashCommandsFor(auth.role === "admin", primary), [auth.role, primary]);
	const status = useAppState((s) => s.conv?.live.status ?? "idle");
	const runOwner = useAppState((s) => s.conv?.live.runOwner);
	const queue = useAppState((s) => s.conv?.live.queue);
	const connected = useAppState((s) => s.conn.phase === "connected");
	const hasConv = useAppState((s) => !!s.currentId);
	const [text, setText] = useState("");
	const [steer, setSteer] = useState(false);
	const [popupSel, setPopupSel] = useState(0);
	const [popupDismissed, setPopupDismissed] = useState(false);
	const { history, remember } = useComposerHistory(auth.user?.userId);
	const prefill = useAppState((s) => (s.applets.prefill?.conversationId === s.currentId ? s.applets.prefill : undefined));
	const currentId = useAppState((s) => s.currentId);
	const toast = actions.toast;
	const { chips, add, restore, remove, sent } = useAttachments(currentId, toast);
	const sees = useChatSeesPictures();
	// Pictures already in the chat that the model picked now cannot see: it is told they were left out, and so is the person.
	const unseen = useAppState((s) => !sees && (s.conv?.items.some((i) => i.type === "user" && i.attachments?.some((a) => a.kind === "image")) ?? false));
	const prefilled = useRef<Prefilled | undefined>(undefined);
	const listId = useId();
	const busy = status === "running" || status === "waiting_approval";
	const { stop: mayStop, steer: maySteer } = runAccess(runOwner, auth.role);
	// Someone else's turn is running in this shared chat: the server refuses a message into it, so none is offered.
	const locked = busy && !maySteer;
	const covered = useAppState((s) => s.applets.page !== undefined);
	const dropping = useFileDrop(add, hasConv && !locked, covered);
	const ready = chips.flatMap((c) => c.uploaded ?? []);
	const held = holdsSend(chips, sees);
	// A command takes no files with it, so they do not hold it back.
	const sendable = isCommand(text, commands) || (!held && (composerSendable(text, locked, commands) || (ready.length > 0 && !locked)));

	const matches = popupDismissed ? [] : slashMatches(text, commands);
	const popupOpen = matches.length > 0;

	useEffect(() => setPopupSel(0), [text]);
	useEffect(() => {
		if (!busy) setSteer(false);
	}, [busy]);

	// A prompt another page put here (Create with agent): filled in below what is already typed, not sent.
	// A second one replaces the first if that was left as it was.
	useEffect(() => {
		if (prefill === undefined) return;
		prefilled.current = nextPrefill(text, prefilled.current, prefill.text);
		setText(prefilled.current.text);
		if (prefill.attachments) restore(prefill.conversationId, prefill.attachments);
		ctl.applets.prefillTaken();
		requestAnimationFrame(() => inputRef.current?.focus());
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [prefill]);

	// Auto-grow (empty stays a clean single row even if the placeholder wraps on narrow screens).
	useLayoutEffect(() => {
		const el = inputRef.current;
		if (!el) return;
		if (!text) {
			// Sent or cleared: the draft of an earlier prefill is over, even if history brings its text back.
			prefilled.current = undefined;
			el.style.height = "";
			return;
		}
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight, Math.round(window.innerHeight * 0.4))}px`;
	}, [text, inputRef]);

	const runSlash = useCallback(
		async (name: string, rest: string) => {
			if (!isKnownSlash(name, commands)) return;
			switch (name) {
				case "new": {
					const r = await ctl.newConversation(rest || undefined);
					if (!r.ok) actions.toast(`Could not create a conversation: ${r.error}`, "error");
					return;
				}
				case "compact": {
					const r = await ctl.compact(rest || undefined);
					actions.toast(r.ok ? "Compacting…" : `Compact failed: ${r.error}`, r.ok ? "info" : "error");
					return;
				}
				case "reset": {
					const r = await ctl.reset(rest || undefined);
					actions.toast(r.ok ? "Context reset" : `Reset failed: ${r.error}`, r.ok ? "info" : "error");
					return;
				}
				case "fold": {
					const r = await ctl.fold();
					actions.toast(r.ok ? foldToast(r.data) : `Fold failed: ${r.error}`, r.ok ? "info" : "error");
					return;
				}
				case "hosts":
					return actions.openHosts();
				case "approvals":
					return actions.openApprovals();
				case "vault": {
					// Not set up yet: Settings → Vault is where it is turned on.
					if (ctl.state.agent?.vault === "absent" || !ctl.state.agent) return ctl.settingsOpen("vault");
					if (rest === "lock") {
						const r = await ctl.lockVault();
						return actions.toast(r.ok ? "Vault locked" : `Lock failed: ${r.error}`, r.ok ? "info" : "error");
					}
					return ctl.vaultDialog(true);
				}
				case "model":
					return ctl.settingsOpen("models");
				case "help":
					return actions.openHelp();
				case "tour":
					return actions.openTour();
			}
		},
		[ctl, actions, commands],
	);

	const send = useCallback(() => {
		const t = text.trim();
		if ((!t && ready.length === 0) || !hasConv) return;
		const slash = parseSlash(t);
		if (slash && isKnownSlash(slash.name, commands)) {
			remember(t);
			setText("");
			void runSlash(slash.name, slash.rest);
			return;
		}
		if (slash && !t.includes(" ") && !isKnownSlash(slash.name, commands)) {
			actions.toast(`Unknown command /${slash.name} — type / to see commands`, "error");
			return;
		}
		if (held) return;
		if (locked) {
			actions.toast("Someone else's turn is running in this chat. You can write once it finishes.");
			return;
		}
		if (t) remember(t);
		sentAt.current = Date.now();
		ctl.submit(t, busy && steer ? "steer" : "follow_up", ready);
		sent();
		setText("");
		setPopupDismissed(false);
	}, [text, hasConv, remember, runSlash, actions, ctl, busy, steer, commands, locked, ready, held, sent]);

	const complete = (index: number, execute: boolean) => {
		const c = matches[index];
		if (!c) return;
		if (execute && !c.args) {
			remember(`/${c.name}`);
			setText("");
			void runSlash(c.name, "");
		} else {
			setText(`/${c.name} `);
			setPopupDismissed(true);
		}
	};

	const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
		// Safari fires the IME's commit Enter with isComposing already false but keyCode 229.
		if (e.nativeEvent.isComposing || e.keyCode === 229) return;
		// An overlay (a row menu, the cost card) already took this key: it closes that, not the run or the draft.
		if (keyConsumed(e.nativeEvent)) return;
		const el = e.currentTarget;
		if (popupOpen) {
			if (e.key === "ArrowDown") {
				e.preventDefault();
				setPopupSel((s) => (s + 1) % matches.length);
				return;
			}
			if (e.key === "ArrowUp") {
				e.preventDefault();
				setPopupSel((s) => (s - 1 + matches.length) % matches.length);
				return;
			}
			if (e.key === "Tab") {
				e.preventDefault();
				complete(popupSel, false);
				return;
			}
			if (e.key === "Enter" && !e.shiftKey) {
				e.preventDefault();
				complete(popupSel, true);
				return;
			}
			if (e.key === "Escape") {
				e.preventDefault();
				setPopupDismissed(true);
				return;
			}
		}
		if (e.key === "Enter" && !e.shiftKey && !coarse) {
			e.preventDefault();
			send();
			return;
		}
		if (e.key === "Escape") {
			if (busy && mayStop) {
				e.preventDefault();
				interrupt();
			} else if (text) {
				e.preventDefault();
				setText("");
			}
			return;
		}
		if (e.key === "ArrowUp" && !e.shiftKey) {
			const before = el.value.slice(0, el.selectionStart);
			if (!before.includes("\n") && el.selectionStart === el.selectionEnd) {
				const prev = history.prev(el.value);
				if (prev !== null) {
					e.preventDefault();
					setText(prev);
					setPopupDismissed(true);
					requestAnimationFrame(() => el.setSelectionRange(prev.length, prev.length));
				}
			}
			return;
		}
		if (e.key === "ArrowDown" && !e.shiftKey) {
			const after = el.value.slice(el.selectionEnd);
			if (!after.includes("\n") && el.selectionStart === el.selectionEnd) {
				const next = history.next();
				if (next !== null) {
					e.preventDefault();
					setText(next);
					setPopupDismissed(true);
				}
			}
		}
	};

	const placeholder = !connected
		? "Offline · sends on reconnect"
		: locked
			? "Someone else's run…"
			: busy
			? steer
				? "Steer the current run…"
				: "Queue a follow-up…"
			: "Ask anything…";

	return (
		<div className="composer-wrap">
			{queue && queue.length > 0 && (
				<ComposerQueue queue={queue} canWithdraw={maySteer} onWithdraw={(id) => void ctl.withdraw(id).then((r) => !r.ok && actions.toast(`Could not withdraw: ${r.error}`, "error"))} />
			)}
			{popupOpen && <SlashPopup id={listId} matches={matches} selected={popupSel} onPick={(i) => complete(i, true)} onHover={setPopupSel} />}
			<ComposerVisibility toast={actions.toast} />
			<ModelGone />
			{unseen && (
				<div className="model-gone" role="status">
					This model cannot see pictures. The ones earlier in this chat are left out.
				</div>
			)}
			<AttachChips
				chips={chips}
				blind={!sees}
				onRemove={(key) => {
					remove(key);
					// The button just went: focus returns to the input. On a touch screen that would raise the keyboard.
					if (!coarse) inputRef.current?.focus();
				}}
			/>
			<div data-tour="composer" className={`composer ${busy ? "composer-busy" : ""} ${!connected ? "composer-offline" : ""} ${dropping ? "composer-drop" : ""}`}>
				<span className="caret composer-caret" aria-hidden="true">
					&gt;
				</span>
				<textarea
					ref={inputRef}
					data-composer=""
					className="composer-input"
					value={text}
					rows={1}
					placeholder={placeholder}
					aria-label="Message"
					aria-autocomplete="list"
					aria-controls={popupOpen ? listId : undefined}
					aria-activedescendant={popupOpen && matches[popupSel] ? `${listId}-${matches[popupSel]!.name}` : undefined}
					enterKeyHint={coarse ? "enter" : "send"}
					autoCapitalize="sentences"
					spellCheck
					onChange={(e) => {
						setText(e.target.value);
						if (!e.target.value.startsWith("/")) setPopupDismissed(false);
						else if (/^\/[\w-]*$/.test(e.target.value)) setPopupDismissed(false);
					}}
					onKeyDown={onKeyDown}
					onPaste={(e) => {
						const files = pastedFiles(e.clipboardData);
						if (files.length === 0 || locked) return;
						e.preventDefault();
						add(files);
					}}
				/>
				<AttachButton onFiles={add} disabled={!hasConv || locked} />
				{/* While busy, Stop and Send are two keyed buttons in fixed slots (Send rightmost, never unmounted), so a
				    double-tap on Send can never land on Stop; preventDefault on mousedown keeps the textarea (and the phone
				    keyboard) focused. */}
				{busy && mayStop && (
					<button key="composer-stop" type="button" className="send-btn stop-btn" data-testid="composer-stop" onMouseDown={(e) => e.preventDefault()} onClick={stopClick} aria-label="Interrupt current run" title="Stop current run (Esc)">
						<svg className="send-icon" width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
							<rect x="4" y="4" width="16" height="16" rx="3.5" fill="currentColor" />
						</svg>
					</button>
				)}
				<button key="composer-send" type="button" className="send-btn" data-testid="composer-send" onMouseDown={(e) => e.preventDefault()} onClick={send} disabled={!sendable} aria-label={busy ? (steer ? "Send as steer" : "Queue message") : "Send"} title={busy ? (steer ? "Send as steer" : "Queue follow-up") : "Send"}>
					<svg className="send-icon" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
						<path d="M12 19V5M5 12l7-7 7 7" />
					</svg>
				</button>
			</div>
			<ComposerHints locked={locked} busy={busy} mayStop={mayStop} steer={steer} coarse={coarse} onToggleSteer={() => setSteer((s) => !s)} />
		</div>
	);
}

