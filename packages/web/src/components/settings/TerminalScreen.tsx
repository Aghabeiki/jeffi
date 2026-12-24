/**
 * Settings → Terminal: the admin runtime shell over `/ws/terminal` (TERMINAL_WS_PATH, packages/server/src/terminal/ws.ts),
 * a PTY in the persistent `<data>` environment. xterm.js is loaded lazily (loadXterm) so this module — imported by
 * SettingsDialog.tsx — never touches browser globals at import time (the Node unit tests import it). The quick actions
 * cover the Claude Code login: install the CLI, run `claude auth login`, and paste the OAuth code back (a clipboard read
 * usually fails on http:// LAN and mobile, so an inline input is the fallback). The `?mock` agent has no daemon: a banner
 * stands in for the terminal.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { TERMINAL_CLOSE, TERMINAL_WS_PATH } from "@jeffi/shared/protocol";
import type { Terminal as XtermTerminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { useAppState } from "../../hooks.ts";
import { useAuth } from "../../state/auth.ts";
import { readClipboardText } from "../../lib/clipboard.ts";
import { getThemePref, resolveTheme, subscribeTheme, xtermTheme } from "../../lib/theme.ts";
import { appWsUrl } from "../../lib/base-url.ts";
import { openAuthenticatedWebSocket } from "../../state/ws-connect.ts";
import { SettingsSheet } from "./SettingsSheet.tsx";
import "./owner.css";
import "./settings.css";
import "./terminal.css";

type Status = "connecting" | "connected" | "exited" | "disabled" | "closed";

/** The lazy xterm bundle: CSS and the three modules only when this screen actually mounts. */
async function loadXterm() {
	await import("@xterm/xterm/css/xterm.css");
	const [{ Terminal }, { FitAddon }, { WebLinksAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit"), import("@xterm/addon-web-links")]);
	return { Terminal, FitAddon, WebLinksAddon };
}

const INSTALL_CLAUDE = "npm install -g @anthropic-ai/claude-code\n";
const CLAUDE_LOGIN = "claude auth login\n";

export function TerminalScreen() {
	const auth = useAuth();
	const connected = useAppState((s) => s.conn.phase === "connected");
	const hostRef = useRef<HTMLDivElement | null>(null);
	const wsRef = useRef<WebSocket | null>(null);
	const [status, setStatus] = useState<Status>("connecting");
	const [exitCode, setExitCode] = useState<number | undefined>(undefined);
	const [attempt, setAttempt] = useState(0);
	const [pasteOpen, setPasteOpen] = useState(false);
	const [pasteValue, setPasteValue] = useState("");

	const send = useCallback((text: string) => {
		const ws = wsRef.current;
		if (ws !== null && ws.readyState === WebSocket.OPEN) ws.send(new TextEncoder().encode(text));
	}, []);

	const paste = useCallback(() => {
		void readClipboardText().then((text) => {
			if (text !== "") send(text);
			else setPasteOpen(true); // clipboard empty, missing or denied (http:// LAN, mobile): ask for the text
		});
	}, [send]);

	useEffect(() => {
		if (auth.mock) return; // the mock agent has no daemon: the banner stands in (rendered below)
		let disposed = false;
		let term: XtermTerminal | null = null;
		let fit: FitAddon | null = null;
		let ws: WebSocket | null = null;
		let ro: ResizeObserver | null = null;
		let unsubTheme: (() => void) | null = null;
		setStatus("connecting");
		setExitCode(undefined);
		void (async () => {
			const { Terminal, FitAddon: Fit, WebLinksAddon: Links } = await loadXterm();
			if (disposed || hostRef.current === null) return;
			term = new Terminal({ cursorBlink: true, allowProposedApi: true, theme: xtermTheme(resolveTheme(getThemePref())) });
			const live = term;
			unsubTheme = subscribeTheme(() => {
				live.options.theme = xtermTheme(resolveTheme(getThemePref()));
			});
			fit = new Fit();
			term.loadAddon(fit);
			term.loadAddon(new Links((_event, uri) => window.open(uri, "_blank", "noopener,noreferrer")));
			term.open(hostRef.current);
			fit.fit();
			term.onData((data) => {
				if (ws !== null && ws.readyState === WebSocket.OPEN) ws.send(new TextEncoder().encode(data));
			});
			term.onResize(({ cols, rows }) => {
				if (ws !== null && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "resize", cols, rows }));
			});
			ro = new ResizeObserver(() => fit?.fit());
			ro.observe(hostRef.current);
			const opened = await openAuthenticatedWebSocket(`${appWsUrl(TERMINAL_WS_PATH, location)}?cols=${term.cols}&rows=${term.rows}`, { cancelled: () => disposed });
			if (disposed) return;
			if (!opened.ok) {
				term.write("\r\n\x1b[31mcould not get a terminal ticket — sign in again\x1b[0m\r\n");
				setStatus(opened.status === 401 ? "disabled" : "closed");
				return;
			}
			ws = opened.socket;
			ws.binaryType = "arraybuffer";
			wsRef.current = ws;
			ws.onopen = () => {
				setStatus("connected");
				fit?.fit();
				ws?.send(JSON.stringify({ type: "resize", cols: term?.cols ?? 80, rows: term?.rows ?? 24 }));
			};
			ws.onmessage = (ev: MessageEvent) => {
				if (term === null) return;
				if (ev.data instanceof ArrayBuffer) {
					term.write(new Uint8Array(ev.data));
					return;
				}
				if (typeof ev.data === "string") {
					let msg: unknown;
					try {
						msg = JSON.parse(ev.data);
					} catch {
						msg = undefined;
					}
					if (typeof msg === "object" && msg !== null && (msg as { type?: string }).type === "exit") {
						const code = (msg as { code?: number }).code ?? -1;
						setExitCode(code);
						setStatus("exited");
						term.write(`\r\n[process exited with code ${code}]\r\n`);
						return;
					}
					term.write(ev.data);
				}
			};
			ws.onclose = (ev: CloseEvent) => {
				wsRef.current = null;
				if (disposed) return;
				if (ev.code === TERMINAL_CLOSE.DISABLED) setStatus("disabled");
				else setStatus((prev) => (prev === "exited" ? "exited" : "closed"));
			};
		})();
		return () => {
			disposed = true;
			ro?.disconnect();
			unsubTheme?.();
			ws?.close();
			wsRef.current = null;
			term?.dispose();
		};
	}, [auth.mock, attempt]);

	const reconnect = () => setAttempt((a) => a + 1);
	const sendPaste = () => {
		const v = pasteValue.trim();
		if (v === "") return;
		send(`${v}\n`);
		setPasteValue("");
		setPasteOpen(false);
	};
	const statusText = status === "exited" ? `exited (code ${exitCode})` : status;

	return (
		<SettingsSheet testId="terminal-screen" offline={!connected && !auth.mock}>
			{auth.mock ? (
				<p className="settings-empty dim" data-testid="terminal-mock-banner">
					Mock terminal: the in-browser mock agent has no runtime shell. Against a real Jeffi this screen is a persistent shell in <code>/data</code>.
				</p>
			) : (
				<>
					<p className="term-hint dim small">
						Persistent runtime shell (/data). Official CLI setup: <code>npm install -g @anthropic-ai/claude-code</code> and <code>claude auth login</code> (click the OAuth URL to authorize, then paste the code back here).
					</p>
					<div className="term-bar">
						<span className={`term-status term-status-${status}`} role="status" data-testid="terminal-status">
							{statusText}
						</span>
						<span className="term-actions">
							<button type="button" className="btn btn-small btn-ghost" onClick={() => send(INSTALL_CLAUDE)} data-testid="terminal-cmd-install-claude">
								Install Claude CLI
							</button>
							<button type="button" className="btn btn-small btn-ghost" onClick={() => send(CLAUDE_LOGIN)} data-testid="terminal-cmd-claude-login">
								Claude login
							</button>
							<button type="button" className="btn btn-small btn-ghost" onClick={paste} data-testid="terminal-paste">
								Paste
							</button>
							<button type="button" className="btn btn-small btn-ghost" onClick={reconnect} data-testid="terminal-reconnect">
								Reconnect
							</button>
						</span>
					</div>
					{pasteOpen && (
						<div className="term-paste">
							<input
								type="text"
								value={pasteValue}
								onChange={(e) => setPasteValue(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") sendPaste();
								}}
								placeholder="OAuth code (clipboard unavailable)"
								aria-label="Paste text"
								autoComplete="off"
								spellCheck={false}
								data-testid="terminal-paste-input"
							/>
							<button type="button" className="btn btn-small" onClick={sendPaste} data-testid="terminal-paste-send">
								Send
							</button>
						</div>
					)}
					<div className="term-host" ref={hostRef} data-testid="terminal-host" />
				</>
			)}
		</SettingsSheet>
	);
}