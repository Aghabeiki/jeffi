/** The live view's toolbar: take / release control, fill from the vault, fit / fill / 1:1 and zoom, full screen, the phone's
 * touch style and keyboard, paste and copy, reconnect, and the connection status. */
import type { BrowserSessionInfo } from "@jeffi/shared/protocol";
import type { ButtonHTMLAttributes } from "react";
import * as lv from "../../lib/live-view.ts";
import type { Stop } from "../../lib/live-view.ts";
import type { VncMode } from "../../lib/live-socket.ts";
import { FillFromVault } from "./LiveNotes.tsx";
import type { VncStatus } from "./useRfbSession.ts";

export function LiveButton({ on, className = "", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { on?: boolean }) {
	return <button type="button" {...props} className={`live-btn ${on ? "on" : ""} ${className}`} />;
}

type VncToolbarProps = {
	session: BrowserSessionInfo;
	control: boolean;
	phone: boolean;
	fullscreen: boolean;
	status: VncStatus;
	viewInfo: { z: number; stop: Stop | null };
	touchStyle: "direct" | "trackpad";
	pasteOpen: boolean;
	remoteClip: string;
	setMode: (m: VncMode) => void;
	onToggleFullscreen: () => void;
	onExitFullscreen: () => Promise<void>;
	onShowCard: () => Promise<void>;
	onStop: (stop: Stop) => void;
	onZoom: (dir: 1 | -1) => void;
	onTouchStyle: (s: "direct" | "trackpad") => void;
	onOpenKeyboard: () => void;
	onTogglePaste: () => Promise<void>;
	onCopyRemote: () => void;
	onReconnect: () => void;
};

export function VncToolbar({ session, control, phone, fullscreen, status, viewInfo, touchStyle, pasteOpen, remoteClip, setMode, onToggleFullscreen, onExitFullscreen, onShowCard, onStop, onZoom, onTouchStyle, onOpenKeyboard, onTogglePaste, onCopyRemote, onReconnect }: VncToolbarProps) {
	return (
		<div className="live-toolbar" role="toolbar" aria-label="Live view controls">
			<LiveButton on={control} className={control ? "amber" : ""} onClick={() => setMode(control ? "view" : "control")} aria-pressed={control} data-testid="live-control" title={control ? "Back to view only (the agent continues)" : "Your mouse and keyboard go to the browser; the agent's actions wait until you release control"}>
				{control ? "Release control" : "Take control"}
			</LiveButton>
			<FillFromVault session={session} fullscreen={fullscreen} onLeave={onExitFullscreen} onShowCard={onShowCard} onFilled={() => setMode("control")} />
			<LiveButton on={viewInfo.stop === "fit"} onClick={() => onStop("fit")} title="Scale to fit" data-testid="live-fit">Fit</LiveButton>
			<LiveButton on={viewInfo.stop === "fill"} onClick={() => onStop("fill")} title="Fill the frame" data-testid="live-fill">Fill</LiveButton>
			<LiveButton on={viewInfo.stop === "one"} onClick={() => onStop("one")} title="Actual size (1:1)" data-testid="live-actual">1:1</LiveButton>
			<LiveButton onClick={() => onZoom(-1)} title="Zoom out" aria-label="Zoom out" data-testid="live-zoom-out">−</LiveButton>
			<span className="live-scale dim small" data-testid="live-scale">{lv.scaleLabel(viewInfo.z)}</span>
			<LiveButton onClick={() => onZoom(1)} title="Zoom in" aria-label="Zoom in" data-testid="live-zoom-in">+</LiveButton>
			<LiveButton on={fullscreen} onClick={onToggleFullscreen} aria-pressed={fullscreen} title={fullscreen ? "Exit full screen" : "Full screen"} data-testid="live-fullscreen">{fullscreen ? "Exit full screen" : "Full screen"}</LiveButton>
			{control && phone ? (
				<>
					<span className="live-seg" role="radiogroup" aria-label="Touch style">
						<LiveButton role="radio" aria-checked={touchStyle === "direct"} on={touchStyle === "direct"} onClick={() => onTouchStyle("direct")} data-testid="live-touch-direct">Touch</LiveButton>
						<LiveButton role="radio" aria-checked={touchStyle === "trackpad"} on={touchStyle === "trackpad"} onClick={() => onTouchStyle("trackpad")} data-testid="live-touch-trackpad">Trackpad</LiveButton>
					</span>
					<LiveButton onClick={onOpenKeyboard} title="Open the keyboard" data-testid="live-keyboard">⌨ Keyboard</LiveButton>
				</>
			) : null}
			{control ? <LiveButton on={pasteOpen} onClick={() => void onTogglePaste()} title="Paste text into the browser" data-testid="live-paste">Paste</LiveButton> : null}
			{remoteClip ? <LiveButton onClick={() => void onCopyRemote()} title="Copy the text the browser copied" data-testid="live-copy">Copy from browser</LiveButton> : null}
			<LiveButton onClick={onReconnect} title="Reconnect" data-testid="live-reconnect">Reconnect</LiveButton>
			<span className={`live-status small ${status.state === "connected" ? "dim" : "amber"}`} data-testid="live-status" data-state={status.state}>
				{status.state === "connected" ? (control ? "in control" : "view only") : (status.message ?? (status.state === "connecting" ? "connecting…" : status.state))}
			</span>
		</div>
	);
}
