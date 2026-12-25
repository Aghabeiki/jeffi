/** The noVNC session of the live view: one socket per conversation, its connection status, the remote size and clipboard,
 * mode changes over the open socket, and the reconnects (manual, backoff, the stale-frame refresh). */
import { CLOSE_UNAUTHORIZED, VNC_CLOSE } from "@jeffi/shared/protocol";
import type RFBType from "@novnc/novnc";
import { type RefObject, useEffect, useRef, useState } from "react";
import type { Size } from "../../lib/live-view.ts";
import * as lsock from "../../lib/live-socket.ts";
import type { VncMode } from "../../lib/live-socket.ts";
import { openAuthenticatedWebSocket } from "../../state/ws-connect.ts";

export type VncStatus = { state: "connecting" | "connected" | "waiting" | "closed"; message?: string };

const loadRfb = () => import("@novnc/novnc").then((m) => m.default);

type RfbOptions = {
	conversationId: string;
	paused: boolean;
	/** `BrowserSessionInfo.screen`: false when the session has no screen to show. */
	sessionScreen: boolean | undefined;
	control: boolean;
	screenRef: RefObject<HTMLDivElement | null>;
	kbdRef: RefObject<HTMLTextAreaElement | null>;
	/** Latest values for the long-lived socket handlers. */
	live: RefObject<{ mode: VncMode; recheck: () => Promise<boolean> }>;
};

export function useRfbSession({ conversationId, paused, sessionScreen, control, screenRef, kbdRef, live }: RfbOptions) {
	const rfbRef = useRef<RFBType | null>(null);
	const wsRef = useRef<WebSocket | null>(null);
	const [status, setStatus] = useState<VncStatus>({ state: "connecting" });
	const [fbSize, setFbSize] = useState<Size>({ w: 1280, h: 800 });
	const [generation, setGeneration] = useState(0);
	const [remoteClip, setRemoteClip] = useState("");
	const attemptRef = useRef(0);
	const trackerRef = useRef(lsock.createRefreshTracker());

	// One socket per conversation: mode changes flow over it (see the [control] effect below), so switching
	// view <-> control never tears the RFB session down. Reconnects: manual, backoff, and the stale-frame refresh.
	useEffect(() => {
		if (paused) return setStatus({ state: "waiting", message: lsock.closeAction(VNC_CLOSE.paused).message });
		if (sessionScreen === false) return setStatus({ state: "closed", message: lsock.closeAction(VNC_CLOSE.noScreen).message });
		let cancelled = false;
		let retry: ReturnType<typeof setTimeout> | undefined;
		let sizeTimer: ReturnType<typeof setInterval> | undefined;
		let rfb: RFBType | null = null;
		setStatus({ state: "connecting" });
		const reconnectLater = () => {
			if (!cancelled) retry = setTimeout(() => setGeneration((g) => g + 1), lsock.backoffMs(attemptRef.current++));
		};
		void (async () => {
			const RFB = await loadRfb();
			// The cookie goes along where it can; the ticket covers gateways that re-open the socket without it.
			const opened = await openAuthenticatedWebSocket(lsock.vncUrl(window.location, conversationId, live.current.mode), { cookieFallback: true, cancelled: () => cancelled });
			const screen = screenRef.current;
			if (cancelled || !screen) return;
			if (!opened.ok) {
				setStatus({ state: "waiting", message: lsock.closeAction(CLOSE_UNAUTHORIZED).message });
				return lsock.goOnIfSignedIn(live.current.recheck, reconnectLater);
			}
			const ws = opened.socket;
			wsRef.current = ws;
			let code: number | undefined;
			ws.addEventListener("close", (e) => {
				code = e.code;
			});
			const client = new RFB(screen, ws, { shared: true });
			rfb = rfbRef.current = client;
			Object.assign(client, { viewOnly: live.current.mode !== "control", scaleViewport: true, clipViewport: false, dragViewport: false, resizeSession: false, focusOnClick: false, showDotCursor: false, qualityLevel: 6, compressionLevel: 2, background: "transparent" });
			const readSize = () => {
				const canvas = screen.querySelector("canvas");
				if (canvas && canvas.width > 0) setFbSize((s) => (s.w === canvas.width && s.h === canvas.height ? s : { w: canvas.width, h: canvas.height }));
			};
			client.addEventListener("connect", () => {
				attemptRef.current = 0;
				setStatus({ state: "connected" });
				readSize();
				sizeTimer = setInterval(readSize, 1000);
				if (live.current.mode === "control") client.focus({ preventScroll: true });
			});
			client.addEventListener("clipboard", (e) => setRemoteClip(String((e as CustomEvent<{ text: string }>).detail?.text ?? "").slice(0, 100_000)));
			client.addEventListener("disconnect", () => {
				clearInterval(sizeTimer);
				rfbRef.current = wsRef.current = null;
				if (cancelled) return;
				const next = lsock.closeAction(code);
				if (next.action === "login") lsock.goOnIfSignedIn(live.current.recheck, reconnectLater);
				if (next.action === "retry") reconnectLater();
				setStatus({ state: next.action === "stop" ? "closed" : "waiting", message: next.message });
			});
		})().catch(() => {
			if (!cancelled) setStatus({ state: "closed", message: "The live view could not load." });
		});
		return () => {
			cancelled = true;
			clearTimeout(retry);
			clearInterval(sizeTimer);
			try {
				rfb?.disconnect();
			} catch {
				/* already closed */
			}
			rfbRef.current = wsRef.current = null;
		};
	}, [conversationId, generation, paused, sessionScreen]);

	// View <-> control without a reconnect: tell the bridge (it pauses the agent's input), flip noVNC's input.
	useEffect(() => {
		if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(JSON.stringify({ type: "mode", mode: control ? "control" : "view" }));
		const rfb = rfbRef.current;
		if (!rfb) return;
		if (!control) rfb._keyboard?.ungrab?.();
		rfb.viewOnly = !control;
		if (control) rfb.focus({ preventScroll: true });
		else kbdRef.current?.blur();
	}, [control]);

	// Phones freeze the socket while the page is hidden: if it was hidden long enough, refresh the frame on return.
	useEffect(() => {
		const tracker = trackerRef.current;
		const onVisibility = () => {
			if (document.hidden) tracker.hidden(Date.now());
			else if (tracker.visible(Date.now()) && rfbRef.current) setGeneration((g) => g + 1);
		};
		document.addEventListener("visibilitychange", onVisibility);
		return () => document.removeEventListener("visibilitychange", onVisibility);
	}, []);

	const reconnect = () => {
		attemptRef.current = 0;
		setGeneration((g) => g + 1);
	};
	return { rfbRef, status, fbSize, remoteClip, reconnect };
}
