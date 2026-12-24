/**
 * The browser live view: the current conversation's browser, watched on demand, over VNC.
 *
 * With a screen (image version 2: Xvfb + headful Chromium + x11vnc) it is the real desktop browser over VNC: noVNC
 * (loaded lazily) on `/ws/browser-vnc`, which the server authenticates like `/ws` (cookie, or a one-time ticket
 * in the subprotocols for gateways that drop cookies) and bridges to the container (packages/server/src/browser/vnc.ts).
 * One persistent socket per conversation: "Take control" flips the mode in place (a `mode` message over the socket,
 * no reconnect), and the agent's acting calls wait meanwhile. Viewport math, the touch/trackpad gesture machine and
 * the phone keyboard live in lib/live-view.ts, live-gestures.ts, live-keys.ts and live-socket.ts (covered by live-view.test.ts); this file wires them to noVNC.
 */
import type { VncMode } from "../../lib/live-socket.ts";
import { useEffect, useRef, useState } from "react";
import { useAppState, useBackLayer, useController } from "../../hooks.ts";
import { LiveBar, PasskeyNote } from "./LiveNotes.tsx";
import { usePhone, useShowCard } from "./live-hooks.ts";
import { VncView } from "./VncView.tsx";

export function BrowserLivePanel() {
	const ctl = useController();
	const currentId = useAppState((s) => s.currentId);
	const session = useAppState((s) => s.browser?.sessions.find((b) => b.conversationId === s.currentId));
	const [watching, setWatching] = useState(false);
	const [mode, setMode] = useState<VncMode>("view");
	const [fullscreen, setFullscreen] = useState<"" | "native" | "overlay">("");
	const [autoImmersive, setAutoImmersive] = useState(false);
	const [dismissed, setDismissed] = useState(false);
	const stageRef = useRef<HTMLDivElement>(null);
	const phone = usePhone();

	useEffect(() => {
		if (!session) setWatching(false);
		setMode("view");
	}, [currentId, session === undefined]);
	useEffect(() => {
		const onChange = () => setFullscreen((f) => (document.fullscreenElement ? "native" : f === "native" ? "" : f));
		document.addEventListener("fullscreenchange", onChange);
		return () => document.removeEventListener("fullscreenchange", onChange);
	}, []);
	useEffect(() => {
		if (fullscreen !== "overlay") return;
		const onKey = (e: KeyboardEvent) => e.key === "Escape" && e.target === document.body && setFullscreen("");
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [fullscreen]);
	// A phone held in landscape goes immersive unless dismissed.
	useEffect(() => {
		const mq = matchMedia("(pointer: coarse) and (orientation: landscape) and (max-height: 560px)");
		const update = () => setAutoImmersive(mq.matches);
		update();
		mq.addEventListener("change", update);
		return () => mq.removeEventListener("change", update);
	}, []);
	useEffect(() => {
		if (!watching && fullscreen) void exitFullscreen();
	}, [watching]);
	const exitFullscreen = async () => {
		if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
		setFullscreen("");
		setDismissed(true);
	};
	const immersive = fullscreen !== "" || (autoImmersive && !dismissed); // landscape phones: immersive with `fullscreen` unset
	useBackLayer(immersive, () => void exitFullscreen(), 70);
	const toggleFullscreen = async () => {
		if (immersive) return exitFullscreen();
		try {
			await stageRef.current?.requestFullscreen({ navigationUI: "hide" });
			setFullscreen("native");
		} catch {
			setFullscreen("overlay"); // no Fullscreen API (iPhone Safari) or refused
		}
	};
	const { showCard, cancelResume } = useShowCard(session, watching, setWatching, exitFullscreen);
	if (!session || !currentId) return null;
	return (
		<section className={`browser-live ${watching ? "open" : ""}`} aria-label="Browser live view" data-testid="browser-live">
			<LiveBar session={session} watching={watching} onToggleWatch={() => { cancelResume(); setWatching((w) => !w); }} onStop={() => void ctl.browserStop(currentId)} />
			{/* Not watching, the card is in the chat right below (and the bar's badge says a passkey waits): the note only when it asks for something, unlocking the vault. */}
			{watching || session.passkey !== "locked" ? null : <PasskeyNote state={session.passkey} fullscreen={false} onLeave={async () => undefined} onUnlock={() => ctl.vaultDialog(true)} />}
			{watching ? (
				<div
					ref={stageRef}
					className={`live-stage ${immersive ? "live-full" : ""} ${fullscreen === "overlay" || (autoImmersive && !dismissed && !fullscreen) ? "live-overlay" : ""}`}
					data-testid="live-stage"
					data-fullscreen={immersive ? fullscreen || "overlay" : "off"}
				>
					<VncView key={currentId} conversationId={currentId} session={session} mode={mode} setMode={setMode} fullscreen={immersive} onToggleFullscreen={() => void toggleFullscreen()} onExitFullscreen={exitFullscreen} onShowCard={showCard} phone={phone} />
				</div>
			) : null}
		</section>
	);
}
