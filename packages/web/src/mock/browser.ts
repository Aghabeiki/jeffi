/**
 * The mock's browser: a `browser` status frame and the `browser_stop` / `browser_fill` frames. The `browse` scenario (scenarios.ts)
 * drives it.
 */
import type { BrowserSessionInfo, BrowserStatus, ClientFrame, FillOutcome, Json, ServerFrame } from "@jeffi/shared/protocol";

type Deliver = (frame: ServerFrame) => void;
type BrowserClientFrame = Extract<ClientFrame, { type: "browser_stop" | "browser_fill" }>;

export function isMockBrowserFrame(frame: ClientFrame): frame is BrowserClientFrame {
	return frame.type === "browser_stop" || frame.type === "browser_fill";
}

/** A small JPEG of a fake page (data URL), or a 1x1 placeholder without a DOM (tests). */
export function fakePage(title: string, url: string, lines: string[]): string {
	if (typeof document === "undefined") return "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACv/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AfwD/2Q==";
	const canvas = document.createElement("canvas");
	canvas.width = 640;
	canvas.height = 400;
	const g = canvas.getContext("2d");
	if (!g) return "";
	g.fillStyle = "#f4f4f2";
	g.fillRect(0, 0, 640, 400);
	g.fillStyle = "#2b5d9c";
	g.fillRect(0, 0, 640, 44);
	g.fillStyle = "#fff";
	g.font = "bold 18px sans-serif";
	g.fillText(title, 16, 28);
	g.fillStyle = "#555";
	g.font = "12px monospace";
	g.fillText(url, 16, 66);
	g.fillStyle = "#222";
	g.font = "15px sans-serif";
	lines.forEach((line, i) => g.fillText(line, 24, 104 + i * 28));
	g.fillStyle = "#2b5d9c";
	g.fillRect(24, 330, 110, 34);
	g.fillStyle = "#fff";
	g.fillText("Refresh", 46, 352);
	return canvas.toDataURL("image/jpeg", 0.8);
}

export class MockBrowser {
	#status: BrowserStatus = { image: "jeffi-browser:1", sessions: [] };
	#page = { title: "", url: "", lines: [] as string[] };
	readonly #broadcast: Deliver;

	constructor(broadcast: Deliver) {
		this.#broadcast = broadcast;
	}

	get status(): BrowserStatus {
		return this.#status;
	}

	/** Open (or move) the conversation's browser. */
	open(conversationId: string, url: string, title: string, lines: string[]): void {
		const now = Date.now();
		this.#page = { title, url, lines };
		const prev = this.#status.sessions.find((s) => s.conversationId === conversationId);
		const session: BrowserSessionInfo = { conversationId, url, title, startedAt: prev?.startedAt ?? now, lastUsedAt: now, tabs: 1, stopsAt: now + 10 * 60_000, screen: true, ...(url.startsWith("http") ? {} : { fillUnavailable: "Saved logins are only filled into web pages." }) };
		this.#status = { ...this.#status, sessions: [...this.#status.sessions.filter((s) => s.conversationId !== conversationId), session] };
		this.#broadcast({ type: "browser", browser: this.#status });
	}

	/** A page's passkey request is held (or not any more): the live view says so. */
	passkey(conversationId: string, state: BrowserSessionInfo["passkey"]): void {
		this.#status = { ...this.#status, sessions: this.#status.sessions.map((s) => (s.conversationId !== conversationId ? s : { ...s, passkey: state })) };
		this.#broadcast({ type: "browser", browser: this.#status });
	}

	/** The owner's "Fill from vault": acked at once; the card waits two seconds for an answer, then the result is in the state (the mock has no vault to ask). */
	fill(conversationId: string, ack: (data: Json) => void): void {
		const set = (patch: Pick<BrowserSessionInfo, "fill" | "fillResult">) => {
			this.#status = { ...this.#status, sessions: this.#status.sessions.map((s) => (s.conversationId !== conversationId ? s : { ...s, fill: undefined, fillResult: undefined, ...patch })) };
			this.#broadcast({ type: "browser", browser: this.#status });
		};
		set({ fill: "approval" });
		const asked: FillOutcome = { outcome: "asked", text: "Asking for your approval…" };
		ack({ ...asked });
		setTimeout(() => {
			set({ fillResult: { outcome: "filled", text: `Filled username + password for ${new URL(this.#page.url).host}.` } });
			setTimeout(() => set({}), 10_000);
		}, 2_000);
	}

	screenshot(): string {
		return fakePage(this.#page.title, this.#page.url, this.#page.lines);
	}

	stop(conversationId: string): boolean {
		const had = this.#status.sessions.some((s) => s.conversationId === conversationId);
		this.#status = { ...this.#status, sessions: this.#status.sessions.filter((s) => s.conversationId !== conversationId) };
		this.#broadcast({ type: "browser", browser: this.#status });
		return had;
	}

	/** Handle a browser client frame (frames go to the caller only). */
	receive(frame: BrowserClientFrame, _client: unknown, ack: (data?: Json) => void, nack: (error: string) => void): void {
		if (frame.type === "browser_fill") return this.fill(frame.conversationId, ack);
		if (frame.type === "browser_stop") return void (this.stop(frame.conversationId) ? ack() : nack("no browser is running in that conversation"));
	}
}
