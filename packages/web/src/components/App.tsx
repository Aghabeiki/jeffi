import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ControllerContext, useAppState, useBackLayer, useController, useMediaQuery, useNow } from "../hooks.ts";
import type { SocketFactory } from "../state/client.ts";
import { createApprovalShower } from "../lib/show-approval.ts";
import { haFrame } from "../lib/ha-frame.ts";
import { Controller } from "../state/controller.ts";
import { approvalsFor, approvalsOffScreen } from "../state/store.ts";
import { AppletsCrumbs, useOpenAppletName } from "./applets/AppletsNav.tsx";
import { AppletsPane } from "./applets/AppletsPane.tsx";
import { ReviewSheet } from "./applets/ReviewSheet.tsx";
import { HostBadge, StatusDot } from "./bits.tsx";
import { Composer, type ComposerActions } from "./Composer.tsx";
import { Footer } from "./Footer.tsx";
import { LiveMark } from "./LiveMark.tsx";
import { GetStartedBody } from "./GetStarted.tsx";
import { ApprovalsDialog, Dialog, HelpDialog } from "./Overlays.tsx";
import { ShellContext, type ShellActions, useShell } from "./shell-context.ts";
import { Tour } from "./Tour.tsx";
import { markTourSeen, shouldAutoStartTour } from "../tour/tour-lib.ts";
import { VaultDialogHost } from "./Vault.tsx";
import { BrowserLivePanel } from "./browser/BrowserViews.tsx";
import { SettingsDialogHost } from "./settings/SettingsDialog.tsx";
import { UnreadableBanner } from "./settings/Unreadable.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { StatusLine } from "./StatusLine.tsx";
import { ConnectingScreen, CreateAdminScreen, LoginScreen, UnreachableScreen } from "./AuthScreens.tsx";
import { type AuthApi, type AuthState, AuthContext, authPost, fetchAuthStatePatiently, forgetIfNoUser, useAuth } from "../state/auth.ts";
import { createRefreshTracker } from "../lib/live-socket.ts";
import { isIngressPage } from "../lib/base-url.ts";
import { Transcript } from "./Transcript.tsx";
import { ErrorBoundary } from "./ErrorBoundary.tsx";
import { buildCrashDetails, type CaughtError, chatFacts, readEnvironment } from "../lib/transcript-diag.ts";

export interface AppProps {
	mock: boolean;
	initialConversation: string | null;
	createSocket: () => SocketFactory;
}

type Gate = { kind: "checking" } | { kind: "unreachable"; status: number; error: string } | { kind: "setup" } | { kind: "login"; notice?: string; username?: string; haAuthAvailable?: boolean; ingress?: boolean } | { kind: "in"; username: string; user?: AuthState["user"]; haAuthAvailable?: boolean; ingress?: boolean };

function mockGate(): Gate {
	if (typeof location === "undefined") return { kind: "in", username: "admin" };
	const p = new URLSearchParams(location.search);
	const role = p.get("role");
	if (role === "member" || role === "restricted") {
		const rawAreas = p.get("areas");
		const allowedAreas = rawAreas ? rawAreas.split(",").map((s) => s.trim()).filter(Boolean) : [];
		return {
			kind: "in",
			username: role === "restricted" ? "guest" : "robin",
			user: {
				userId: role === "restricted" ? 3 : 2,
				username: role === "restricted" ? "guest" : "robin",
				displayName: role === "restricted" ? "Guest" : "Robin",
				role,
				allowedAreas,
			},
		};
	}
	// The mock's admin is person 1, who owns the chats they start (the mock server's default `userId`): so Lock shows for them.
	return { kind: "in", username: "admin", user: { userId: 1, username: "admin", displayName: "admin", role: "admin", allowedAreas: [] } };
}

/** The session is an HttpOnly cookie: ask the server whether it is (still) good, and show what fits. */
export function App(props: AppProps) {
	const [gate, setGate] = useState<Gate>(() => (props.mock ? mockGate() : { kind: "checking" }));
	// Signing out closes this page's socket too (4401): that must not turn "Signed out." into "session ended".
	const signingOut = useRef(false);
	// One check at a time: a refused socket asks again on every change of the chat's state.
	const checking = useRef<Promise<boolean> | null>(null);
	const check = useCallback((notice?: string) => {
		const run = async () => {
			const r = await fetchAuthStatePatiently(isIngressPage());
			if (signingOut.current && notice !== undefined) return false;
			if (!r.ok) {
				setGate({ kind: "unreachable", status: r.status, error: r.error });
				return false;
			}
			forgetIfNoUser(r); // also with no notice: the session may have ended while no tab was open, and this is the next person
			if (r.data.needsSetup) setGate({ kind: "setup" });
			else if (r.data.user) {
				signingOut.current = false;
				setGate({ kind: "in", username: r.data.user.username, user: r.data.user, haAuthAvailable: r.data.haAuthAvailable, ingress: r.data.ingress });
				return true;
			} else setGate({ kind: "login", notice, haAuthAvailable: r.data.haAuthAvailable, ingress: r.data.ingress });
			return false;
		};
		checking.current ??= run().finally(() => (checking.current = null));
		return checking.current;
	}, []);
	useEffect(() => {
		if (!props.mock) void check();
	}, [props.mock, check]);
	const noWayBack = gate.kind !== "in" && gate.kind !== "checking";
	useEffect(() => {
		if (noWayBack) haFrame.release();
	}, [noWayBack]);
	const auth = useMemo<AuthApi>(
		() => ({
			username: gate.kind === "in" ? gate.username : "",
			user: gate.kind === "in" ? gate.user : undefined,
			role: gate.kind === "in" ? (gate.user?.role ?? (props.mock ? "admin" : "restricted")) : "restricted",
			haAuthAvailable: gate.kind === "in" || gate.kind === "login" ? gate.haAuthAvailable === true : false,
			ingress: gate.kind === "in" || gate.kind === "login" ? gate.ingress === true : false,
			mock: props.mock,
			signOut: async () => {
				signingOut.current = true;
				await authPost("logout");
				setGate({ kind: "login", notice: "Signed out.", haAuthAvailable: gate.kind === "in" ? gate.haAuthAvailable : undefined });
			},
			recheck: () => check("Your session ended: log in again."),
		}),
		[gate, check, props.mock],
	);
	switch (gate.kind) {
		case "checking":
			return <ConnectingScreen />;
		case "unreachable":
			return <UnreachableScreen failure={gate} ingress={isIngressPage()} onRetry={() => (setGate({ kind: "checking" }), void check())} />;
		case "setup":
			return <CreateAdminScreen onCreated={(username) => setGate({ kind: "login", notice: `Admin account “${username}” created: log in with it.`, username })} onExists={() => void check()} />;
		case "login":
			return <LoginScreen notice={gate.notice} username={gate.username} haAuthAvailable={gate.haAuthAvailable} onDone={() => void check()} />;
		case "in":
			return (
				<AuthContext.Provider value={auth}>
					<Connected key={gate.user?.userId ?? gate.username} {...props} />
				</AuthContext.Provider>
			);
	}
}

function Connected(props: AppProps) {
	const { createSocket, initialConversation } = props;
	const auth = useAuth();
	const ctl = useMemo(
		() =>
			new Controller({
				createSocket: createSocket(),
				initialConversation,
				storage: typeof localStorage === "undefined" ? null : localStorage,
			}),
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[],
	);

	useEffect(() => {
		ctl.start();
		const wake = () => ctl.client.reconnectNow();
		// After a long time hidden (phone asleep) the socket may be dead without a close event: start over.
		const tracker = createRefreshTracker();
		const onVis = () => {
			if (document.visibilityState === "hidden") tracker.hidden(Date.now());
			else if (tracker.visible(Date.now())) ctl.client.forceReconnect();
			else wake();
		};
		window.addEventListener("online", wake);
		document.addEventListener("visibilitychange", onVis);
		return () => {
			window.removeEventListener("online", wake);
			document.removeEventListener("visibilitychange", onVis);
			ctl.stop();
		};
	}, [ctl]);

	// Refused as not signed in (session expired, signed out elsewhere, or Home Assistant still renewing it): ask. A session
	// that is still good connects again; an ended one shows the login.
	const recheck = auth.recheck;
	useEffect(
		() =>
			ctl.store.subscribe(() => {
				if (ctl.state.conn.authRejected) void recheck().then((signedIn) => signedIn && ctl.client.resume());
			}),
		[ctl, recheck],
	);

	return (
		<ControllerContext.Provider value={ctl}>
			<Shell mock={props.mock} />
		</ControllerContext.Provider>
	);
}

interface Toast {
	id: number;
	text: string;
	level: "info" | "error";
}

function ConnectionBanner({ mock }: { mock: boolean }) {
	const ctl = useController();
	const auth = useAuth();
	const conn = useAppState((s) => s.conn);
	const now = useNow(1000, conn.phase !== "connected");
	if (conn.phase === "connected" || (conn.phase === "connecting" && conn.attempt === 0)) return null;
	const inS = conn.nextRetryAt ? Math.max(0, Math.ceil((conn.nextRetryAt - now) / 1000)) : 0;
	const down = !conn.everConnected;
	return (
		<div className={`conn-banner ${down ? "conn-down" : "conn-reconnecting"}`} role="status">
			<span className={`dot dot-conn-${conn.phase}`} aria-hidden="true" />
			<span className="conn-text">
				{down ? "Can't reach Jeffi" : "Connection lost — reconnecting"}
				<span className="dim">
					{" "}
					· attempt {conn.attempt}
					{inS > 0 ? ` · next try in ${inS}s` : " · trying…"}
				</span>
				{conn.authSuspect && !mock && <span className="amber"> · the session may have ended</span>}
			</span>
			<span className="conn-actions">
				{!conn.authRejected && (
					<button type="button" className="btn btn-small" onClick={() => ctl.client.reconnectNow()}>
						Retry now
					</button>
				)}
				{!mock && (conn.authSuspect || down) && (
					<button type="button" className="btn btn-small btn-ghost" onClick={() => auth.recheck()}>
						Check login
					</button>
				)}
			</span>
		</div>
	);
}

/** A pending approval no open screen shows (another conversation's): a banner you cannot miss. */
function ElsewhereApprovals({ onOpenAll }: { onOpenAll: () => void }) {
	const shell = useShell();
	const approvals = useAppState((s) => s.approvals);
	const currentId = useAppState((s) => s.currentId);
	const conversations = useAppState((s) => s.conversations);
	const conv = useAppState((s) => s.conv);
	const applets = useAppState((s) => s.applets.page !== undefined);
	const elsewhere = approvalsOffScreen(approvals, applets ? undefined : currentId, conv);
	if (elsewhere.length === 0) return null;
	const a = elsewhere[0]!;
	const title = conversations.find((c) => c.id === a.conversationId)?.title ?? "another conversation";
	return (
		<div className="elsewhere" role="alert">
			<span className="elsewhere-glyph" aria-hidden="true">
				⚠
			</span>
			<span className="elsewhere-text">
				<b>Approval needed</b>
				<span className="elsewhere-where">
					{a.subagent ? <> from the {a.subagent.role} subagent</> : null} in “{title}”
				</span>
				: {a.host && <HostBadge name={a.host} tier={a.tier} />} <code>{a.summary}</code>
				{elsewhere.length > 1 && <span className="dim"> · +{elsewhere.length - 1} more</span>}
			</span>
			<button type="button" className="btn btn-small btn-amber" onClick={() => (elsewhere.length > 1 ? onOpenAll() : shell.showApproval(a.conversationId))}>
				Review
			</button>
		</div>
	);
}

function TopBar({ onMenu, sidebarOpen, liveMark, onApprovals, onStanding }: { onMenu: () => void; sidebarOpen: boolean; liveMark: boolean; onApprovals: () => void; onStanding: () => void }) {
	const currentId = useAppState((s) => s.currentId);
	const grants = useAppState((s) => s.grants);
	const review = useAppState((s) => s.review);
	const conversations = useAppState((s) => s.conversations);
	const approvals = useAppState((s) => s.approvals);
	const agentName = useAppState((s) => s.agent?.name) || "Jeffi";
	const applets = useAppState((s) => s.applets.page !== undefined);
	const conv = conversations.find((c) => c.id === currentId);
	const parent = conv?.parentId ? conversations.find((c) => c.id === conv.parentId) : undefined;
	const ctl = useController();
	return (
		<header className="topbar">
			<button type="button" className="icon-btn menu-btn" onClick={onMenu} aria-label={sidebarOpen ? "Hide sidebar" : "Show sidebar"} aria-expanded={sidebarOpen}>
				<span aria-hidden="true">☰</span>
			</button>
			{applets ? (
				<AppletsCrumbs />
			) : (
				<>
					<span className="top-brand">
						{liveMark && <LiveMark />}
						<span className="brand-name">{agentName}</span>
					</span>
					<span className="top-sep" aria-hidden="true">
						/
					</span>
					{parent && (
						<>
							<button type="button" className="crumb" onClick={() => ctl.select(parent.id)}>
								{parent.title}
							</button>
							<span className="top-sep" aria-hidden="true">
								/
							</span>
						</>
					)}
					<span className="top-title">
						{conv && <StatusDot status={conv.status} />}
						<span className="top-title-text">{conv?.title ?? "…"}</span>
						{conv && conv.kind !== "chat" && <span className="kind-tag">{conv.kind}</span>}
					</span>
				</>
			)}
			<span className="top-spacer" />
			{approvals.length > 0 && (
				<button type="button" className="appr-badge" onClick={onApprovals} aria-label={`${approvals.length} pending approval${approvals.length === 1 ? "" : "s"}`}>
					<span aria-hidden="true">⚠</span> {approvals.length}
					<span className="hide-narrow"> approval{approvals.length === 1 ? "" : "s"}</span>
				</button>
			)}
			{grants.length > 0 && (
				<button type="button" className="grant-badge" data-testid="grant-badge" onClick={onStanding} aria-label={`${grants.length} standing approval${grants.length === 1 ? "" : "s"}`}>
					✓ {grants.length}
					<span className="hide-narrow"> standing</span>
				</button>
			)}
			{review.length > 0 && (
				<button type="button" className="review-badge" data-testid="review-badge" onClick={onStanding} aria-label={`${review.length} unverified memory entr${review.length === 1 ? "y" : "ies"} to review`}>
					? {review.length}
					<span className="hide-narrow"> to review</span>
				</button>
			)}
		</header>
	);
}

function useDocumentTitle() {
	const approvals = useAppState((s) => s.approvals.length);
	const chatTitle = useAppState((s) => s.conversations.find((c) => c.id === s.currentId)?.title);
	const applets = useAppState((s) => s.applets.page !== undefined);
	const appletName = useOpenAppletName();
	const title = applets ? (appletName ?? "Applets") : chatTitle;
	const status = useAppState((s) => s.conv?.live.status);
	const phase = useAppState((s) => s.conn.phase);
	const agentName = useAppState((s) => s.agent?.name) || "Jeffi";
	useEffect(() => {
		const base = title ? `${title} · ${agentName}` : agentName;
		document.title =
			approvals > 0
				? `(${approvals}) ⚠ Approval needed · ${base}`
				: phase !== "connected" && phase !== "connecting"
					? `(offline) ${base}`
					: status === "running"
						? `● ${base}`
						: base;
	}, [approvals, title, status, phase, agentName]);
}

function Shell({ mock }: { mock: boolean }) {
	const auth = useAuth();
	const wide = useMediaQuery("(min-width: 1100px), (min-width: 800px) and (min-height: 481px)");
	const [sideWide, setSideWide] = useState(true);
	const [drawer, setDrawer] = useState(false);
	const [dialog, setDialog] = useState<"help" | "approvals" | "setup" | null>(null);
	const [tour, setTour] = useState(false);
	const [toasts, setToasts] = useState<Toast[]>([]);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const hostsRef = useRef<HTMLElement>(null);
	const drawerRef = useRef<HTMLElement>(null);
	const currentId = useAppState((s) => s.currentId);
	const rootId = useAppState((s) => s.rootConversationId);
	const parentId = useAppState((s) => s.conversations.find((c) => c.id === s.currentId)?.parentId);
	useDocumentTitle();
	const appletPage = useAppState((s) => s.applets.page?.kind);
	const inChat = appletPage === undefined;
	const switchFailed = useAppState((s) => s.applets.switchFailed);

	const sidebarOpen = wide ? sideWide : drawer;
	// The open chat's icon moves in one place: beside the name in a wide screen's open sidebar, else at the top of the chat.
	const markInSidebar = wide && sideWide;
	const ctl = useController();
	const ctlRef = useRef(ctl);
	ctlRef.current = ctl;
	// What "Copy details" of a crash panel carries: the build, the browser, the chat's shape and the recent list transitions.
	const refetchChat = useCallback(() => ctl.reloadAfterCrash(), [ctl]);
	const describeCrash = useCallback(
		(caught: CaughtError) => buildCrashDetails(caught, readEnvironment(ctl.state.agent?.version ?? "unknown"), chatFacts(ctl.state)),
		[ctl],
	);
	const wideRef = useRef(wide);
	wideRef.current = wide;
	const sideWideRef = useRef(sideWide);
	sideWideRef.current = sideWide;

	const toast = useCallback((text: string, level: "info" | "error" = "info") => {
		const id = Date.now() + Math.random();
		setToasts((t) => [...t.slice(-2), { id, text, level }]);
		setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), level === "error" ? 6000 : 3000);
	}, []);
	useEffect(() => {
		if (switchFailed) toast(switchFailed.text, "error");
	}, [switchFailed, toast]);

	const openHosts = useCallback(() => {
		if (wide) setSideWide(true);
		else setDrawer(true);
		setTimeout(() => {
			hostsRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
			hostsRef.current?.focus({ preventScroll: true });
		}, 60);
	}, [wide]);

	/** Open the sidebar and bring one of its parts into view (Get started → Show hosts / notifications). */
	const reveal = useCallback(
		(selector: string) => {
			if (wide) setSideWide(true);
			else setDrawer(true);
			setTimeout(() => {
				const el = document.querySelector<HTMLElement>(selector);
				el?.scrollIntoView({ block: "start", behavior: "smooth" });
				(el?.matches("button") || el?.tabIndex === -1 ? el : (el?.querySelector<HTMLElement>("button") ?? el))?.focus({ preventScroll: true });
			}, 60);
		},
		[wide],
	);

	// ---- guided tour: it owns the sidebar while it runs, and gives it back as it was.
	const sideBefore = useRef<boolean>(false);
	const startTour = useCallback(() => {
		const ctl0 = ctlRef.current;
		ctl0.settingsClose();
		ctl0.vaultDialog(false);
		ctl0.applets.leave();
		setDialog(null);
		markTourSeen(typeof localStorage === "undefined" ? null : localStorage);
		sideBefore.current = wideRef.current ? sideWideRef.current : false;
		setTour(true);
	}, []);
	const showSidebar = useCallback((want: boolean) => {
		if (wideRef.current) {
			if (want) setSideWide(true);
		} else setDrawer(want);
	}, []);
		const endTour = useCallback(() => {
		setTour(false);
		if (wideRef.current) setSideWide(sideBefore.current);
		else setDrawer(false);
		// An approval that arrived during the tour could not take focus (the app was inert): give it focus now.
		setTimeout(() => {
			const a = document.querySelector<HTMLElement>(".approval-active");
			if (a && !a.contains(document.activeElement)) a.focus({ preventScroll: false });
		}, 50);
	}, []);

	// First visit in this browser: start the tour once the app is connected and showing a conversation, and nothing
	// else is asking for attention (an approval, an open settings screen).
	const tourReady = useAppState(
		(s) => s.conn.phase === "connected" && !!s.agent && !!s.conv?.loaded && s.approvals.length === 0 && !s.settings && !s.vaultDialog && !s.applets.page,
	);
	const tourChecked = useRef(false);
	useEffect(() => {
		if (!tourReady || tourChecked.current) return;
		tourChecked.current = true;
		// The mock agent (UI work, screenshots) starts it only when asked: ?mock&tour.
		if (mock && !new URLSearchParams(location.search).has("tour")) return;
		if (auth.role !== "admin") return; // the tour is the admin's setup walkthrough
		if (shouldAutoStartTour(typeof localStorage === "undefined" ? null : localStorage)) startTour();
	}, [tourReady, mock, startTour, auth.role]);

	const collapseLive = useRef<(() => Promise<void>) | null>(null);
	const shower = useMemo(
		() =>
			createApprovalShower({
				read: () => {
					const { conv, currentId, approvals } = ctl.state;
					// The open chat's live list can hold a card the global list lacks (see approvalsFor): both count.
					const here = approvalsFor(conv, approvals, currentId ?? undefined);
					return {
						approvals: [...approvals, ...here.filter((h) => !approvals.some((a) => a.id === h.id))],
						currentId: currentId ?? null,
						detached: conv?.detached === true,
						// A switch creates the conversation at once; its items (and the card) come with the snapshot.
						loaded: conv?.loaded === true && conv.id === currentId,
					};
				},
				select: (id) => ctl.select(id),
				latest: () => ctl.latest(),
				reveal: () => ctl.revealApproval(),
				findCard: (id) => document.querySelector<HTMLElement>(`.approval-active[data-conversation-id="${CSS.escape(id)}"]`),
				everyFrame: (step) => {
					let id = 0;
					const tick = () => {
						if (!step()) id = requestAnimationFrame(tick);
					};
					id = requestAnimationFrame(tick);
					return () => cancelAnimationFrame(id);
				},
				openList: () => setDialog("approvals"),
				// The applets and the live view both hide the chat: get out of the card's way.
				collapse: () => {
					ctl.applets.leave();
					return collapseLive.current?.() ?? Promise.resolve();
				},
			}),
		[ctl],
	);
	useEffect(() => shower.cancel, [shower]);
	const openApprovals = useCallback(
		(conversationId?: string) => {
			shower.show(conversationId);
		},
		[shower],
	);
	const setLiveCollapse = useCallback((collapse: () => Promise<void>) => {
		collapseLive.current = collapse;
		return () => {
			if (collapseLive.current === collapse) collapseLive.current = null;
		};
	}, []);
	const shellActions: ShellActions = useMemo(() => ({ reveal, startTour, openSetup: () => setDialog("setup"), showApproval: openApprovals, setLiveCollapse }), [reveal, startTour, openApprovals, setLiveCollapse]);

	const actions: ComposerActions = useMemo(
		() => ({ openHosts, openApprovals: () => setDialog("approvals"), openHelp: () => setDialog("help"), openTour: startTour, toast }),
		[openHosts, startTour, toast],
	);

	// Inside Home Assistant while this screen shows: full screen, and the chat its address names.
	useEffect(
		() =>
			haFrame.attach((id) =>
				ctl.openLinked(id, () => {
					setDrawer(false);
					setDialog(null);
					openApprovals(id);
				}),
			),
		[ctl, openApprovals],
	);

	// Close the drawer when the conversation changes.
	useEffect(() => setDrawer(false), [currentId]);

	// Mobile swipe-back / browser Back steps back one UI layer instead of closing the app.
	useBackLayer(Boolean(inChat && currentId && rootId && currentId !== rootId), () => {
		const target = parentId ?? rootId;
		if (target) ctl.select(target);
	}, 10);
	// One layer per level: run, applet, list, then the chat.
	useBackLayer(!inChat, () => ctl.applets.up(), 12);
	useBackLayer(appletPage === "applet" || appletPage === "run", () => ctl.applets.up(), 13);
	useBackLayer(appletPage === "run", () => ctl.applets.up(), 14);
	useBackLayer(!wide && drawer, () => setDrawer(false), 20);
	useBackLayer(tour, endTour, 80);

	useEffect(() => {
		if (drawer) requestAnimationFrame(() => drawerRef.current?.querySelector<HTMLElement>("button")?.focus());
	}, [drawer]);

	// Global keys: "/" focuses the input, "?" opens help, esc closes the drawer.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
			const t = e.target as HTMLElement | null;
			const typing = !!t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable);
			if (tour) return; // the tour handles its own keys
			if (e.key === "Escape" && drawer && !wide) {
				setDrawer(false);
				return;
			}
			if (typing || dialog || document.querySelector("[data-testid=settings-dialog]")) return;
			if (e.key === "/" && inChat) {
				e.preventDefault();
				inputRef.current?.focus();
			} else if (e.key === "?") {
				e.preventDefault();
				setDialog("help");
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [drawer, wide, dialog, tour, inChat]);

	return (
		<ShellContext.Provider value={shellActions}>
		<div className={`app ${wide ? "is-wide" : "is-narrow"} ${sidebarOpen ? "side-open" : "side-closed"}${tour ? " touring" : ""}`}>
			{inChat && (
				<a href="#composer" className="skip-link" onClick={(e) => (e.preventDefault(), inputRef.current?.focus())}>
					Skip to message input
				</a>
			)}
			{(!wide && drawer) && <div className="backdrop" onClick={() => setDrawer(false)} aria-hidden="true" />}
			<aside
				ref={drawerRef}
				className={`sidebar ${sidebarOpen ? "open" : ""}`}
				aria-hidden={!sidebarOpen}
				inert={!sidebarOpen || tour}
			>
				<Sidebar liveMark={markInSidebar} onNavigate={() => !wide && setDrawer(false)} hostsRef={hostsRef} />
			</aside>
			<div className="main" inert={tour}>
				<TopBar onMenu={() => (wide ? setSideWide((s) => !s) : setDrawer((d) => !d))} sidebarOpen={sidebarOpen} liveMark={!markInSidebar} onApprovals={() => openApprovals()} onStanding={() => setDialog("approvals")} />
				<ConnectionBanner mock={mock} />
				<UnreadableBanner />
				<ElsewhereApprovals onOpenAll={() => setDialog("approvals")} />
				<div className="pane-stack">
				{!inChat && (
					<ErrorBoundary what="the applets" reloadLabel="Reload the applets" resetKey={appletPage} describe={describeCrash} fill>
						<AppletsPane />
					</ErrorBoundary>
				)}
					<div className={`chat-pane${inChat ? "" : " pane-hidden"}`} inert={!inChat}>
						<ErrorBoundary what="the browser view" reloadLabel="Reload the browser view" resetKey={currentId ?? ""} describe={describeCrash}>
							<BrowserLivePanel />
						</ErrorBoundary>
						<ErrorBoundary what="this chat" reloadLabel="Reload this chat" resetKey={currentId ?? ""} describe={describeCrash} refetch={refetchChat} fill>
							<Transcript />
						</ErrorBoundary>
						<div className="bottom" id="composer">
							<div className="col">
								<StatusLine />
								<Composer actions={actions} inputRef={inputRef} />
							</div>
						</div>
					</div>
				</div>
				<div className="footer-bar">
					<Footer />
				</div>
			</div>
			{dialog === "help" && <HelpDialog onClose={() => setDialog(null)} mock={mock} />}
			{dialog === "approvals" && <ApprovalsDialog onClose={() => setDialog(null)} />}
			{dialog === "setup" && (
				<Dialog title="Get started" onClose={() => setDialog(null)}>
					<GetStartedBody onClose={() => setDialog(null)} />
				</Dialog>
			)}
			<ReviewSheet />
			<VaultDialogHost />
			<SettingsDialogHost />
			<div className="toasts" aria-live="polite">
				{toasts.map((t) => (
					<div key={t.id} className={`toast toast-${t.level}`} role={t.level === "error" ? "alert" : undefined}>
						{t.text}
					</div>
				))}
			</div>
			{mock && <div className="mock-tag" title="Running against the in-browser mock agent">mock</div>}
			{tour && <Tour onClose={endTour} showSidebar={showSidebar} />}
		</div>
		</ShellContext.Provider>
	);
}
