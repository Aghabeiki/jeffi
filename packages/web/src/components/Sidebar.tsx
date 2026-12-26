import type { ConversationSummary, ConversationVisibility, HostInfo, HostKeyInfo } from "@jeffi/shared/protocol";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useAppState, useController, useServerNow } from "../hooks.ts";
import { consumeKey } from "../lib/focus.ts";
import { haFrame } from "../lib/ha-frame.ts";
import { formatRelative } from "../lib/format.ts";
import { usePushOpenListener } from "../lib/push.ts";
import { hostLabel } from "../lib/tools.ts";
import { getThemePref, isLightTheme, subscribeTheme, toggleLightDark } from "../lib/theme.ts";
import { useAuth } from "../state/auth.ts";
import homeAssistantLogo from "../assets/home-assistant-logo.svg";
import { primaryConvId } from "../state/store.ts";
import { AppletsEntry } from "./applets/AppletsNav.tsx";
import { DeleteChatDialog } from "./DeleteChats.tsx";
import { FingerprintList, Mark, StatusDot, TierBadge } from "./bits.tsx";
import { LiveMark } from "./LiveMark.tsx";
import { useChecklist } from "./GetStarted.tsx";
import { convRowMenu, copyBlocked, privateCopyHint, splitConversations } from "./settings/prompt-lib.ts";
import { useShell } from "./shell-context.ts";

const STATUS_LABEL: Record<ConversationSummary["status"], string> = {
	idle: "idle",
	running: "running",
	waiting_approval: "needs approval",
	failed: "failed",
};

/**
 * One conversation: the link, and (for chats and runs) a menu with Rename and Archive/Restore. The primary timeline
 * (`primary`) is never archived, deleted or shared; only an admin renames it.
 */
function ConvLink({ c, current, depth, now, onPick, onNavigate, rootId, primary = false }: { c: ConversationSummary; current: boolean; depth: number; now: number; onPick: (id: string) => void; onNavigate: () => void; rootId: string | undefined; primary?: boolean }) {
	const ctl = useController();
	const [menu, setMenu] = useState(false);
	const [renaming, setRenaming] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [draft, setDraft] = useState(c.title);
	const [error, setError] = useState<string | null>(null);
	const rowRef = useRef<HTMLDivElement>(null);
	const auth = useAuth();
	const emptyCurrent = useAppState((s) => s.currentId === c.id && s.conv?.items.length === 0);
	const household = c.visibility === "household";
	const { mayShare, ...menuActions } = convRowMenu(c, rootId, { role: auth.role, userId: auth.user?.userId, allowedAreas: auth.user?.allowedAreas }, primary);
	const timeline = useAppState((s) => primary && s.conv?.id === c.id && s.conv.episodes.length > 0);
	const blocked = copyBlocked(c.status);
	const hasMenu = menuActions.fork || menuActions.lock || menuActions.rename || menuActions.archive || menuActions.restore || menuActions.remove || mayShare;

	// The drawer closing (Back, a swipe, a resize, a chat opened from a notification) closes the row menu too: it would
	// otherwise stay mounted in the inert drawer, still holding Escape.
	useEffect(() => {
		if (!menu) return;
		const aside = rowRef.current?.closest("aside");
		if (!aside) return;
		const watch = new MutationObserver(() => {
			if (aside.inert) setMenu(false);
		});
		watch.observe(aside, { attributes: true, attributeFilter: ["inert"] });
		return () => watch.disconnect();
	}, [menu]);

	useEffect(() => {
		if (!menu) return;
		const away = (e: MouseEvent | TouchEvent) => {
			if (!rowRef.current?.contains(e.target as Node)) setMenu(false);
		};
		const esc = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				consumeKey(e);
				setMenu(false);
				rowRef.current?.querySelector<HTMLElement>(".conv-menu-btn")?.focus();
			}
		};
		document.addEventListener("mousedown", away);
		document.addEventListener("touchstart", away);
		// Capture phase: before the shell's own Escape (which would close the drawer on a phone).
		window.addEventListener("keydown", esc, true);
		requestAnimationFrame(() => rowRef.current?.querySelector<HTMLElement>(".conv-menu button")?.focus());
		return () => {
			document.removeEventListener("mousedown", away);
			document.removeEventListener("touchstart", away);
			window.removeEventListener("keydown", esc, true);
		};
	}, [menu]);

	useEffect(() => {
		if (!error) return;
		const t = setTimeout(() => setError(null), 8000);
		return () => clearTimeout(t);
	}, [error]);

	const update = async (change: { title?: string; archived?: boolean; locked?: boolean; visibility?: ConversationVisibility }) => {
		setMenu(false);
		setError(null);
		const r = await ctl.conversationUpdate(c.id, change);
		if (!r.ok) setError(r.error);
		return r.ok;
	};

	const fork = async (options?: { private: true }) => {
		setMenu(false);
		setError(null);
		// The item goes with the menu: the row's menu button keeps the keyboard's place.
		rowRef.current?.querySelector<HTMLElement>(".conv-menu-btn")?.focus();
		const r = await ctl.conversationCopy(c.id, options);
		if (r.ok) onNavigate();
		else setError(`Could not copy this chat: ${r.error}`);
	};

	return (
		<li data-testid={`conv-${c.id}`} className={c.archived ? "conv-archived" : undefined}>
			<div className="conv-row" ref={rowRef}>
				{renaming ? (
					<form
						className="conv-rename"
						onSubmit={(e) => {
							e.preventDefault();
							void update({ title: draft }).then((ok) => ok && setRenaming(false));
						}}
					>
						<input
							aria-label={`New name for ${c.title}`}
							value={draft}
							maxLength={120}
							autoFocus
							onChange={(e) => setDraft(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Escape") {
									e.preventDefault();
									e.stopPropagation();
									setRenaming(false);
								}
							}}
							data-testid="conv-rename-input"
						/>
						<button type="submit" className="btn btn-small">
							Save
						</button>
					</form>
				) : (
					<button
						type="button"
						className={`conv ${current ? "current" : ""} ${depth ? "conv-child" : ""} ${primary ? "conv-primary" : ""}`}
						aria-current={current ? "page" : undefined}
						onClick={() => onPick(c.id)}
					>
						<StatusDot status={c.status} label={STATUS_LABEL[c.status]} />
						<span className="conv-title">
							{depth ? <span className="dim">↳ </span> : null}
							{c.title}
						</span>
						{household && (
							<span className="conv-household" data-testid={`conv-household-${c.id}`}>
								Household
							</span>
						)}
						{timeline && (
							<span className="conv-household conv-timeline" title="Kept episodes on this timeline" data-testid={`conv-timeline-${c.id}`}>
								Timeline
							</span>
						)}
						{c.locked === true && (
							<svg className="conv-lock" role="img" aria-label="Locked" data-testid={`conv-locked-${c.id}`} viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5">
								<rect x="3" y="7" width="10" height="7" rx="1.5" />
								<path d="M5 7V5a3 3 0 0 1 6 0v2" />
							</svg>
						)}
						<span className="conv-time">{c.status === "waiting_approval" ? <span className="amber">approve</span> : formatRelative(c.updatedAt, now)}</span>
					</button>
				)}
				{!renaming && hasMenu && (
					<button
						type="button"
						className="conv-menu-btn"
						aria-label={`Actions for ${c.title}`}
						aria-haspopup="menu"
						aria-expanded={menu}
						onClick={() => setMenu((m) => !m)}
						data-testid={`conv-menu-${c.id}`}
						data-tour={current ? "conv-menu" : undefined}
					>
						<span aria-hidden="true">⋯</span>
					</button>
				)}
				{menu && hasMenu && (
					<div className="conv-menu" role="menu" aria-label={`Actions for ${c.title}`}>
						{menuActions.rename && (
							<button
								type="button"
								role="menuitem"
								onClick={() => {
									setMenu(false);
									setDraft(c.title);
									setRenaming(true);
								}}
							>
								Rename
							</button>
						)}
						{c.renamed && menuActions.rename && (
							<button type="button" role="menuitem" onClick={() => void update({ title: "" })}>
								Use automatic name
							</button>
						)}
						{menuActions.fork && (
							// A waiting item stays focusable, so a keyboard or screen reader reaches the reason.
							<button type="button" role="menuitem" aria-disabled={blocked !== undefined} onClick={() => blocked === undefined && void fork()} data-testid={`conv-fork-${c.id}`}>
								Fork
								{blocked !== undefined && <span className="conv-menu-why">{blocked}</span>}
							</button>
						)}
						{menuActions.goPrivate && !emptyCurrent && (
							<button type="button" role="menuitem" aria-disabled={blocked !== undefined} onClick={() => blocked === undefined && void fork({ private: true })} data-testid={`conv-private-${c.id}`}>
								Continue in private
								<span className="conv-menu-why">{blocked ?? privateCopyHint(auth.role)}</span>
							</button>
						)}
						{/* Visibility is chosen before the first message: who has already read a chat cannot be undone. */}
						{mayShare && household && emptyCurrent && (
							<button type="button" role="menuitem" onClick={() => void update({ visibility: "private" })}>
								Make private
							</button>
						)}
						{mayShare && !household && emptyCurrent && (
							<button type="button" role="menuitem" onClick={() => void update({ visibility: "household" })}>
								Share with household
							</button>
						)}
						{menuActions.archive && (
							<button type="button" role="menuitem" onClick={() => void update({ archived: true })}>
								Archive
							</button>
						)}
						{menuActions.restore && (
							<button type="button" role="menuitem" onClick={() => void update({ archived: false })}>
								Restore
							</button>
						)}
						{menuActions.lock && (
							<button type="button" role="menuitem" onClick={() => void update({ locked: c.locked !== true })} data-testid={`conv-lock-${c.id}`}>
								{c.locked === true ? "Unlock" : "Lock"}
							</button>
						)}
						{menuActions.remove && (
							<button
								type="button"
								role="menuitem"
								className="conv-menu-danger"
								onClick={() => {
									setMenu(false);
									setDeleting(true);
								}}
								data-testid={`conv-delete-${c.id}`}
							>
								Delete…
							</button>
						)}
					</div>
				)}
			</div>
			{deleting && <DeleteChatDialog target={{ conversationId: c.id }} title={c.title} onClose={() => setDeleting(false)} />}
			{error && (
				<p className="conv-error" role="alert" data-testid="conv-error">
					{error}
				</p>
			)}
		</li>
	);
}

type TrustState = { phase: "idle" } | { phase: "scanning" } | { phase: "review"; keys: HostKeyInfo[] } | { phase: "accepting" } | { phase: "error"; error: string };

function HostRow({ h, onOpen }: { h: HostInfo; onOpen: (name: string) => void }) {
	const ctl = useController();
	const [trust, setTrust] = useState<TrustState>({ phase: "idle" });
	const untrusted = h.status === "untrusted";

	const scan = async () => {
		setTrust({ phase: "scanning" });
		const r = await ctl.hostTrust(h.name, "scan");
		if (!r.ok) return setTrust({ phase: "error", error: r.error });
		const data = r.data;
		const keys = Array.isArray(data?.keys) && data.keys.length > 0 ? data.keys : data?.fingerprint ? [{ fingerprint: data.fingerprint, keyType: data.keyType }] : [];
		if (keys.length === 0) return setTrust({ phase: "error", error: "the agent returned no fingerprint" });
		setTrust({ phase: "review", keys });
	};

	const accept = async (fingerprint: string) => {
		setTrust({ phase: "accepting" });
		const r = await ctl.hostTrust(h.name, "accept", fingerprint);
		setTrust(r.ok ? { phase: "idle" } : { phase: "error", error: r.error });
	};

	return (
		<li className={`host host-row-${h.tier}${h.status === "connected" ? " host-ok" : ""}`}>
			<div className="host-line">
				<StatusDot status={h.status} label={h.status} />
				<button type="button" className="host-row-name host-row-open" onClick={() => onOpen(h.name)} data-testid={`host-open-${h.name}`} title={`Open ${h.name} in Settings → Hosts`}>
					{hostLabel(h)}
				</button>
				<TierBadge tier={h.tier} />
				<span className="host-platform dim">{h.platform ?? ""}</span>
			</div>
			<div className="host-sub dim host-target">
				{h.target}
				{h.status !== "connected" && <span className={`host-status-${h.status}`}> · {h.status === "unknown" ? "not connected yet" : h.status}</span>}
			</div>
			{h.lastError && h.status === "unreachable" && <div className="host-err">{h.lastError}</div>}
			{untrusted && trust.phase === "idle" && (
				<button type="button" className="btn btn-small btn-amber" onClick={() => void scan()}>
					Scan host key…
				</button>
			)}
			{trust.phase === "scanning" && <div className="dim host-trust">scanning {h.name}…</div>}
			{trust.phase === "accepting" && <div className="dim host-trust">accepting…</div>}
			{trust.phase === "review" && (
				<div className="host-trust trust-box">
					<div className="dim">
						Host key{trust.keys.length > 1 ? "s" : ""} presented by {h.name}:
					</div>
					<FingerprintList keys={trust.keys} />
					<div className="dim small">Compare with <code>ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub</code> on the machine's console before accepting.</div>
					<div className="trust-actions">
						<button type="button" className="btn btn-small btn-amber" onClick={() => void accept(trust.keys[0]!.fingerprint)}>
							Accept key
						</button>
						<button type="button" className="btn btn-small btn-ghost" onClick={() => setTrust({ phase: "idle" })}>
							Cancel
						</button>
					</div>
				</div>
			)}
			{trust.phase === "error" && (
				<div className="host-trust">
					<span className="red">✗ {trust.error}</span>{" "}
					<button type="button" className="btn btn-small btn-ghost" onClick={() => setTrust({ phase: "idle" })}>
						OK
					</button>
				</div>
			)}
		</li>
	);
}

export function Sidebar({ liveMark, onNavigate, hostsRef }: { liveMark: boolean; onNavigate: () => void; hostsRef: React.RefObject<HTMLElement | null> }) {
	const ctl = useController();
	const conversations = useAppState((s) => s.conversations);
	const hosts = useAppState((s) => s.hosts);
	// While the applets show, no chat is the current row.
	const currentId = useAppState((s) => (s.applets.page ? undefined : s.currentId));
	const agent = useAppState((s) => s.agent);
	const rootId = useAppState((s) => s.rootConversationId);
	const now = useServerNow(30_000);
	const auth = useAuth();
	const isAdmin = auth.role === "admin";
	const [creating, setCreating] = useState(false);
	const [showArchived, setShowArchived] = useState(false);
	const [deletingArchived, setDeletingArchived] = useState(false);
	const [note, setNote] = useState<string | null>(null);

	const pick = (id: string) => {
		ctl.select(id);
		onNavigate();
	};
	usePushOpenListener(pick);

	// Archived conversations (and their sub-agents) leave the main list for the Archived section.
	const { active, archived } = splitConversations(conversations);
	const activeSet = new Set(active);
	const children = new Map<string, ConversationSummary[]>();
	for (const c of conversations) {
		if (c.kind === "subagent" && c.parentId) children.set(c.parentId, [...(children.get(c.parentId) ?? []), c]);
	}
	// The user's own primary timeline (Main for admins, Home for members) is pinned above the scrolling lists; its active sub-agents go under Subagents.
	const primaryId = primaryConvId({ conversations, rootConversationId: rootId });
	const primary = primaryId === undefined ? undefined : active.find((c) => c.kind === "chat" && c.id === primaryId);
	const chats = active.filter((c) => c.kind === "chat" && c !== primary);
	const orphans = [
		...(primary ? (children.get(primary.id) ?? []).filter((c) => activeSet.has(c)) : []),
		...active.filter((c) => c.kind === "subagent" && (!c.parentId || !conversations.some((p) => p.id === c.parentId))),
	];
	const archivedTop = archived.filter((c) => c.kind !== "subagent" || !c.parentId || !conversations.some((p) => p.id === c.parentId));

	const start = async () => {
		setCreating(true);
		const r = await ctl.newConversation();
		setCreating(false);
		if (r.ok) onNavigate();
	};

	const renderTree = (c: ConversationSummary, depth: number): React.ReactNode[] => [
		<ConvLink key={c.id} c={c} current={c.id === currentId} depth={depth} now={now} onPick={pick} onNavigate={onNavigate} rootId={rootId} />,
		...(children.get(c.id) ?? []).flatMap((ch) => renderTree(ch, depth + 1)),
	];

	return (
		<nav className="sidebar-inner" aria-label="Conversations and hosts">
			<div className="side-brand">
				{liveMark ? <LiveMark /> : <Mark size={22} />}
				<span className="brand-name">{agent?.name || "Jeffi"}</span>
				<span className="brand-ver dim">{agent?.version ?? ""}</span>
			</div>
			<div className="side-new">
				<button type="button" className="conv side-new-btn" disabled={creating} onClick={() => void start()} data-testid="new-chat">
					<span className="side-new-plus" aria-hidden="true">
						+
					</span>
					<span className="conv-title">New chat</span>
				</button>
			</div>
			{primary && (
				<section className="side-primary" aria-label="Primary chat" data-testid="primary-section">
					<ul className="conv-list">
						<ConvLink c={primary} current={primary.id === currentId} depth={0} now={now} onPick={pick} onNavigate={onNavigate} rootId={rootId} primary />
					</ul>
				</section>
			)}
			<div className="side-scroll">
				<section className="side-section">
					<h2 className="side-h">Chats</h2>
					{chats.length > 0 && <ul className="conv-list">{chats.flatMap((c) => renderTree(c, 0))}</ul>}
				</section>
				<AppletsEntry onNavigate={onNavigate} />
				{orphans.length > 0 && (
					<section className="side-section">
						<h2 className="side-h">Subagents</h2>
						<ul className="conv-list">{orphans.map((c) => renderTree(c, 0))}</ul>
					</section>
				)}
				{archivedTop.length > 0 && (
					<section className="side-section" aria-label="Archived conversations" data-testid="archived-section">
						<button type="button" className="side-archived-toggle" aria-expanded={showArchived} onClick={() => setShowArchived((v) => !v)} data-testid="archived-toggle">
							<span aria-hidden="true">{showArchived ? "▾" : "▸"}</span> Archived <span className="dim">{archivedTop.length}</span>
						</button>
						{showArchived && (
							<div className="side-archived-actions">
								<button type="button" className="btn btn-small btn-deny" onClick={() => setDeletingArchived(true)} data-testid="archived-delete-all">
									Delete all archived chats…
								</button>
							</div>
						)}
						{showArchived && <ul className="conv-list">{archivedTop.flatMap((c) => renderTree(c, 0))}</ul>}
					</section>
				)}
				{note && (
					<p className="side-note dim" role="status" data-testid="archived-note">
						{note}
					</p>
				)}
				{deletingArchived && <DeleteChatDialog target={{ allArchived: true }} title="" onClose={() => setDeletingArchived(false)} onDone={setNote} />}
				{isAdmin && (
					<section className="side-section" ref={hostsRef as React.RefObject<HTMLElement>} tabIndex={-1} aria-label="Hosts" data-tour="hosts">
						<h2 className="side-h">
							Hosts <span className="dim">{hosts.filter((h) => h.status === "connected").length}/{hosts.length}</span>
							<button
								type="button"
								className="link-btn side-h-action"
								onClick={() => {
									onNavigate();
									ctl.settingsOpen("hosts");
								}}
								data-testid="sidebar-hosts-manage"
							>
								manage
							</button>
						</h2>
						<ul className="host-list">
							{hosts.map((h) => (
								<HostRow
									key={h.name}
									h={h}
									onOpen={(name) => {
										onNavigate();
										ctl.settingsOpen("hosts", name);
									}}
								/>
							))}
						</ul>
						{hosts.length === 0 && (
							<p className="host-empty dim" data-testid="hosts-empty">
								{agent?.ha?.connected ? "No SSH hosts configured yet (optional — add homelab servers in Settings → Hosts)." : "No hosts on your list. Ask in chat with an address, e.g. “run uptime on ops@10.0.0.5”, and approve its host key once; or name machines in Settings → Hosts."}
							</p>
						)}
					</section>
				)}
			</div>
			{isAdmin ? (
				<>
					{/* Get started: setup checklist and the guided tour (components/GetStarted.tsx, Tour.tsx). */}
					<GetStartedButton onNavigate={onNavigate} />
					{/* Vault state at a glance (only once the vault is set up); the rest of the settings live in one dialog. */}
					<VaultStateButton onNavigate={onNavigate} />
					<button
						type="button"
						className="side-settings side-settings-main"
						onClick={() => {
							onNavigate();
							ctl.settingsOpen(null);
						}}
						data-testid="sidebar-settings"
						data-tour="settings"
					>
						<span className="side-settings-gear" aria-hidden="true">
							⚙
						</span>
						<span>Settings</span>
					</button>
				</>
			) : (
				<UserFooter onNavigate={onNavigate} />
			)}
			<HomeAssistantButton onNavigate={onNavigate} />
		</nav>
	);
}

/** The way back while the app fills Home Assistant's window: opens Home Assistant's own menu over the app. */
function HomeAssistantButton({ onNavigate }: { onNavigate: () => void }) {
	const inside = useSyncExternalStore(haFrame.subscribe, haFrame.inside);
	const full = useSyncExternalStore(haFrame.subscribe, haFrame.fullScreen);
	if (!inside || !full) return null;
	return (
		<button
			type="button"
			className="side-settings side-settings-main side-ha"
			title="Open the Home Assistant menu"
			onClick={() => {
				onNavigate();
				haFrame.toggleMenu();
			}}
			data-testid="sidebar-home-assistant"
		>
			<img src={homeAssistantLogo} alt="" width="16" height="16" />
			<span>Home Assistant</span>
		</button>
	);
}

/** The vault lock state, shown once the vault is set up; opens Settings → Vault. */
function VaultStateButton({ onNavigate }: { onNavigate: () => void }) {
	const ctl = useController();
	const state = useAppState((s) => s.vault?.state ?? s.agent?.vault ?? "absent");
	if (state === "absent") return null;
	return (
		<button
			type="button"
			className="side-settings"
			onClick={() => {
				onNavigate();
				ctl.settingsOpen("vault");
			}}
			data-testid="sidebar-vault"
			data-tour="vault"
		>
			<span>Vault</span>
			<span className={`side-settings-model ${state === "unlocked" ? "green" : "amber"}`}>{state}</span>
		</button>
	);
}

/** Sidebar entry for Get started: how much of the setup is done; opens the checklist and the tour. */
function GetStartedButton({ onNavigate }: { onNavigate: () => void }) {
	const shell = useShell();
	const list = useChecklist();
	return (
		<button
			type="button"
			className="side-settings"
			onClick={() => {
				onNavigate();
				shell.openSetup();
			}}
			data-testid="sidebar-get-started"
		>
			<span>Get started</span>
			<span className={`side-settings-model ${list.allDone ? "green" : "dim"}`}>{list.allDone ? "✓ all set" : `${list.done}/${list.total}`}</span>
		</button>
	);
}

/** A member's footer: who is signed in, their role, the theme and sign out (admin chrome stays hidden). */
function UserFooter({ onNavigate }: { onNavigate: () => void }) {
	const ctl = useController();
	const auth = useAuth();
	// What shows now (so "auto" follows an OS flip too); Settings → Appearance changes arrive through the same subscription.
	const light = useSyncExternalStore(subscribeTheme, () => isLightTheme(getThemePref()));
	const name = auth.user?.displayName || auth.username;
	return (
		<div className="side-user" data-testid="side-user">
			<div className="side-user-line">
				<span className="side-user-name">{name}</span>
				<span className="side-user-role">{auth.role === "restricted" ? "Restricted" : "Member"}</span>
			</div>
			<div className="side-user-actions">
				<button type="button" className="btn btn-small btn-ghost" onClick={() => (onNavigate(), ctl.settingsOpen("account"))} data-testid="side-account">
					Account
				</button>
				<button
					type="button"
					className="btn btn-small btn-ghost"
					onClick={() => void toggleLightDark()}
					data-testid="side-theme"
				>
					{light ? "Dark mode" : "Light mode"}
				</button>
				{!auth.ingress && (
					<button type="button" className="btn btn-small btn-ghost" onClick={() => (onNavigate(), void auth.signOut())} data-testid="side-signout">
						Sign out
					</button>
				)}
			</div>
		</div>
	);
}
