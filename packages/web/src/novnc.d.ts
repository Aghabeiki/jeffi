/** Module declaration for `@novnc/novnc` (1.7.0 ships no `.d.ts`): the part of noVNC's RFB API (core/rfb.js, docs/API.md) that Jeffi uses. */
declare module "@novnc/novnc" {
	export default class RFB extends EventTarget {
		constructor(target: HTMLElement, urlOrChannel: string | WebSocket, options?: { shared?: boolean; credentials?: { password?: string }; wsProtocols?: string[] });
		viewOnly: boolean;
		focusOnClick: boolean;
		clipViewport: boolean;
		dragViewport: boolean;
		scaleViewport: boolean;
		resizeSession: boolean;
		showDotCursor: boolean;
		background: string;
		qualityLevel: number;
		compressionLevel: number;
		/** noVNC's keyboard grab state (core/input/keyboard.js): ungrab detaches its keydown/keyup handlers and releases held keys. */
		_keyboard?: { ungrab?: () => void };
		disconnect(): void;
		sendKey(keysym: number, code: string | null, down?: boolean): void;
		focus(options?: FocusOptions): void;
		blur(): void;
		clipboardPasteFrom(text: string): void;
	}
}
