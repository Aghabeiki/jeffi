/**
 * One conversation's browser: a container (docker.ts) and one CDP connection (cdp.ts) that carries every tab as a
 * flattened session. The container has a normal network (docker.ts); nothing here filters where a page goes. Everything here is in memory: a daemon restart ends the browser (the
 * container exits when its CDP pipe closes) and start-up reaps anything left.
 *
 * Page content is never logged. Results that carry page text are wrapped as untrusted by the tool (tool.ts).
 */
import { randomBytes } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserBackend, SessionDirs } from "./backend.ts";
import { BrowserRefusal, centerOf, clickAt, clickDownloadLink, evaluateIn, focusElement, isolatedWorld, pageHasText, pressKey, selectOption, setInputFile } from "./actions.ts";
import { attachTarget, CdpConnection } from "./cdp.ts";
import type { BrowserConfig } from "./config.ts";
import { type OpenDialog, watchDialogs } from "./dialogs.ts";
import { type DownloadInfo, listDownloadFiles, watchDownloads } from "./downloads.ts";
import { FenceKeeper } from "./fence.ts";
import { connectCdp, prepareDirs } from "./launch.ts";
import { isTab, type Tab } from "./tabs.ts";
import { renderSnapshot, type Snapshot } from "./snapshot.ts";
import { VNC_PASSWORD_FILE, VNC_SOCKET, type VncTarget } from "./vnc.ts";
import { pathExists } from "../store/exists.ts";

export interface SessionOptions {
	conversationId: string;
	config: BrowserConfig;
	/** Starts and stops the container (backend.ts: Docker CLI or the gatekeeper). */
	backend: BrowserBackend;
	/** Name, socket directory and files directory (mounted: downloads/, uploads/), from `backend.prepare()`. */
	dirs: SessionDirs;
	/** `<data>/browser/<conversation>/shots` (never mounted into the container). */
	shotsDir: string;
	now?: () => number;
	onChange?: () => void;
	log?: (line: string) => void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export class BrowserSession {
	readonly conversationId: string;
	readonly name: string;
	readonly startedAt: number;
	readonly filesDir: string;
	/** Whether the files directory must be chowned to the container user (direct backend only: see launch.ts `handOver`). */
	readonly handsOver: boolean;
	readonly shotsDir: string;
	lastUsedAt: number;
	readonly tabs = new Map<string, Tab>();
	currentTarget = "";
	readonly console: string[] = [];
	readonly downloads = new Map<string, DownloadInfo>();
	dialog: OpenDialog | undefined;
	/** The document a vault fill wrote into (fence.ts). */
	readonly fence = new FenceKeeper({ onChange: () => this.#options.onChange?.() });
	/** Note a field a vault fill wrote into; `viewable`: the owner asked for the fill from the live view, which stays open. */
	armFence(tab: Tab, viewable = false, inSubframe = false): void {
		this.fence.arm(tab.targetId, tab.loaderId, tab.url, viewable, inSubframe);
	}
	labels = new Map<string, string>();
	readonly #options: SessionOptions;
	readonly #attaching = new Map<string, Promise<Tab>>();
	readonly #now: () => number;
	#conn: CdpConnection | undefined;
	#stopped = false;
	#stopping: Promise<void> | undefined;
	readonly #endListeners = new Set<() => void>();
	/** VNC password of this browser's x11vnc (the server's memory only; the file is gone once the container read it). */
	#vncPassword: string | undefined;
	#screen = false;
	#controllers = 0;

	private constructor(options: SessionOptions) {
		this.#options = options;
		this.#now = options.now ?? Date.now;
		this.conversationId = options.conversationId;
		this.name = options.dirs.name;
		this.startedAt = this.#now();
		this.lastUsedAt = this.startedAt;
		this.filesDir = options.dirs.filesDir;
		this.handsOver = options.dirs.handOver === true;
		this.shotsDir = options.shotsDir;
	}

	static async start(options: SessionOptions): Promise<BrowserSession> {
		const session = new BrowserSession(options);
		try {
			await session.#start();
		} catch (error) {
			await session.stop().catch(() => undefined);
			throw error;
		}
		return session;
	}

	get stopped(): boolean {
		return this.#stopped;
	}

	/** Called when the browser ends for any reason (stop, crash, lifetime). */
	onEnd(listener: () => void): () => void {
		this.#endListeners.add(listener);
		return () => this.#endListeners.delete(listener);
	}

	get conn(): CdpConnection {
		if (this.#conn === undefined || this.#conn.closed || this.#stopped) throw new BrowserRefusal("the browser has stopped; call browser start (or navigate) again");
		return this.#conn;
	}

	async #start(): Promise<void> {
		const { socketDir } = this.#options.dirs;
		this.#vncPassword = await prepareDirs(this.#options.dirs, this.shotsDir);
		await this.#options.backend.launch(this.#options.dirs, this.conversationId);
		const transport = await connectCdp(socketDir, this.#now);
		if (transport === undefined) throw new BrowserRefusal("the browser container started but its DevTools socket never appeared");
		// x11vnc listens before Chromium starts (entrypoint.sh): the screen is there now or never. The password file goes.
		this.#screen = this.#options.backend.hasScreen?.(this.name) ?? (await pathExists(join(socketDir, VNC_SOCKET)));
		await rm(join(socketDir, VNC_PASSWORD_FILE), { force: true });
		if (!this.#screen) this.#vncPassword = undefined;
		const conn = new CdpConnection(transport, { timeoutMs: 30_000 });
		this.#conn = conn;
		// A crashed browser stops the session; not on our own stop() (it closes this first: no second backend `stop`).
		conn.onClose(() => {
			if (!this.#stopped) void this.stop();
		});
		this.#listen(conn);
		await conn.send("Target.setDiscoverTargets", { discover: true });
		// Files are saved under their download guid and renamed when complete (no clobbering, no names from the page).
		await conn.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: "/files/downloads", eventsEnabled: true });
		const { targetInfos } = await conn.send("Target.getTargets");
		let page = (targetInfos as { type: string; targetId: string; url: string; title: string }[]).find((t) => isTab(t));
		if (page === undefined) {
			const created = await conn.send("Target.createTarget", { url: "about:blank" });
			page = { type: "page", targetId: created.targetId, url: "about:blank", title: "" };
		}
		await this.#attach(page.targetId, page.url, page.title);
		this.currentTarget = page.targetId;
	}

	#listen(conn: CdpConnection): void {
		conn.on("Target.targetCreated", ({ targetInfo }) => {
			if (!isTab(targetInfo) || this.tabs.has(targetInfo.targetId)) return;
			void this.#attach(targetInfo.targetId, targetInfo.url ?? "", targetInfo.title ?? "", targetInfo.openerId).catch(() => undefined);
		});
		conn.on("Target.targetInfoChanged", ({ targetInfo }) => {
			const tab = this.tabs.get(targetInfo?.targetId);
			if (tab === undefined) return;
			tab.url = targetInfo.url ?? tab.url;
			tab.title = targetInfo.title ?? tab.title;
			this.#options.onChange?.();
		});
		conn.on("Target.targetDestroyed", ({ targetId }) => {
			if (!this.tabs.delete(targetId)) return;
			this.fence.closed(targetId);
			if (this.currentTarget === targetId) this.currentTarget = [...this.tabs.keys()][0] ?? "";
			this.#options.onChange?.();
		});
		conn.on("Page.frameNavigated", ({ frame }, sessionId) => {
			if (frame?.parentId !== undefined) return;
			const tab = [...this.tabs.values()].find((t) => t.sessionId === sessionId);
			if (tab === undefined) return;
			tab.url = frame.url ?? tab.url;
			tab.loaderId = frame.loaderId;
			tab.frameId = frame.id;
			this.fence.navigated(tab.targetId, frame.loaderId, tab.url);
			this.#options.onChange?.();
		});
		// A single-page app changes the URL without a new document: the vault fence ends with it, like a navigation.
		conn.on("Page.navigatedWithinDocument", ({ frameId, url }, sessionId) => {
			const tab = [...this.tabs.values()].find((t) => t.sessionId === sessionId);
			if (tab === undefined || tab.frameId !== frameId || typeof url !== "string") return;
			tab.url = url;
			this.fence.navigated(tab.targetId, tab.loaderId, url, true);
			this.#options.onChange?.();
		});
		watchDialogs(conn, this.tabs, () => this.currentTarget, (dialog) => void (this.dialog = dialog));
		conn.on("Log.entryAdded", ({ entry }) => {
			if (entry?.text) this.#pushConsole(`${entry.level ?? "log"}: ${String(entry.text)}`);
		});
		watchDownloads(conn, { downloads: this.downloads, filesDir: this.filesDir, name: this.name, backend: this.#options.backend, maxBytes: this.#options.config.downloadMaxBytes, onChange: this.#options.onChange });
	}

	#pushConsole(line: string): void {
		this.console.push(line.length > 500 ? `${line.slice(0, 500)}…` : line);
		if (this.console.length > 100) this.console.splice(0, this.console.length - 100);
	}

	/** One session per tab: a second caller (the targetCreated event and `newTab`) shares the attach in flight. */
	#attach(targetId: string, url: string, title: string, openerId?: string): Promise<Tab> {
		const known = this.tabs.get(targetId);
		if (known !== undefined) return Promise.resolve(known);
		const pending = this.#attaching.get(targetId) ?? this.#attachNew(targetId, url, title, openerId).finally(() => this.#attaching.delete(targetId));
		this.#attaching.set(targetId, pending);
		return pending;
	}

	async #attachNew(targetId: string, url: string, title: string, openerId?: string): Promise<Tab> {
		const conn = this.conn;
		const sessionId = await attachTarget(conn, targetId);
		if (sessionId === undefined) throw new Error(`could not attach to the target ${targetId}`);
		const tab: Tab = { targetId, sessionId, url, title, ...(openerId === undefined ? {} : { openerId }) };
		this.tabs.set(targetId, tab);
		// No `Runtime.enable` / `DOM.enable`: their V8 side-channels are a Turnstile / DataDome fingerprint. Everything we
		// drive works without them (Accessibility tree, backendNodeId DOM.*, isolated worlds, one-shot Runtime.evaluate).
		await Promise.all([conn.send("Page.enable", {}, sessionId), conn.send("Log.enable", {}, sessionId).catch(() => undefined)]);
		await conn.send("Page.setLifecycleEventsEnabled", { enabled: true }, sessionId).catch(() => undefined);
		// The document a tab starts on (a popup, the initial tab) has no `frameNavigated` yet: the vault fence needs its loader.
		const root = await conn.send("Page.getFrameTree", {}, sessionId).then((r) => r?.frameTree?.frame, () => undefined);
		if (tab.loaderId === undefined && root !== undefined) {
			tab.loaderId = root.loaderId;
			tab.frameId = root.id;
		}
		this.#options.onChange?.();
		return tab;
	}

	/** The current tab (throws if there is none). */
	tab(): Tab {
		const tab = this.tabs.get(this.currentTarget);
		if (tab === undefined) throw new BrowserRefusal("no open tab; use new_tab or navigate");
		return tab;
	}

	/** The current tab's origin (`https://x`, or `about:blank`), or undefined without a tab. */
	origin(): string | undefined {
		const tab = this.tabs.get(this.currentTarget);
		if (tab === undefined) return undefined;
		try {
			const url = new URL(tab.url);
			return url.origin === "null" ? `${url.protocol}${url.pathname}` : url.origin;
		} catch {
			return tab.url || "about:blank";
		}
	}

	touch(): void {
		this.lastUsedAt = this.#now();
	}

	async stop(): Promise<void> {
		this.#stopping ??= (async () => {
			this.#stopped = true;
			this.fence.close();
			this.#conn?.close();
			await this.#options.backend.stop(this.name).catch(() => undefined);
			await rm(this.#options.dirs.socketDir, { recursive: true, force: true });
			for (const listener of this.#endListeners) {
				try {
					listener();
				} catch {
					/* ignore */
				}
			}
			this.#endListeners.clear();
		})();
		return this.#stopping;
	}

	// ------------------------------------------------------------------ navigation

	/** The URL the model may open: an absolute http(s) URL without credentials (never file:, chrome:, view-source:, javascript:, data:...). */
	vet(raw: string): URL {
		let url: URL;
		try {
			url = new URL(raw);
		} catch {
			throw new BrowserRefusal(`not a valid absolute URL: ${raw.slice(0, 200)}`);
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") throw new BrowserRefusal(`${url.protocol} URLs are refused; the browser only opens http:// and https:// pages`);
		if (url.username !== "" || url.password !== "") throw new BrowserRefusal("URLs with credentials are refused (use fill_login with a vault item)");
		return url;
	}

	async navigate(raw: string, timeoutMs = 20_000): Promise<{ url: string; title: string; error?: string }> {
		const url = this.vet(raw);
		const tab = this.tab();
		const loaded = this.conn.waitFor("Page.loadEventFired", { sessionId: tab.sessionId, timeoutMs }).catch(() => undefined);
		const result = await this.conn.send("Page.navigate", { url: url.toString() }, tab.sessionId, timeoutMs);
		if (typeof result.errorText === "string" && result.errorText !== "") return { url: tab.url, title: tab.title, error: `the page did not load: ${result.errorText}` };
		if (result.isDownload === true) return { url: tab.url, title: tab.title };
		await loaded;
		await this.#refreshTab(tab);
		if (tab.url === "about:blank" || tab.url.startsWith("chrome-error:")) return { url: tab.url, title: tab.title, error: "the page did not load (the browser stayed on a blank or error page)" };
		return { url: tab.url, title: tab.title };
	}

	async #refreshTab(tab: Tab): Promise<void> {
		const { targetInfo } = await this.conn.send("Target.getTargetInfo", { targetId: tab.targetId }).catch(() => ({ targetInfo: undefined }));
		if (targetInfo !== undefined) {
			tab.url = targetInfo.url ?? tab.url;
			tab.title = targetInfo.title ?? tab.title;
		}
	}

	/** After an input that may navigate: wait briefly for a navigation to start, and for it to load. */
	async settle(tab: Tab, timeoutMs = 10_000): Promise<void> {
		const started = await this.conn.waitFor("Page.frameStartedLoading", { sessionId: tab.sessionId, timeoutMs: 400 }).then(() => true, () => false);
		if (started) await this.conn.waitFor("Page.frameStoppedLoading", { sessionId: tab.sessionId, timeoutMs }).catch(() => undefined);
		await this.#refreshTab(tab);
	}

	async back(): Promise<void> {
		const tab = this.tab();
		const history = await this.conn.send("Page.getNavigationHistory", {}, tab.sessionId);
		const entry = history.entries?.[history.currentIndex - 1];
		if (entry === undefined) throw new BrowserRefusal("there is no earlier page in this tab");
		await this.conn.send("Page.navigateToHistoryEntry", { entryId: entry.id }, tab.sessionId);
		await this.settle(tab);
	}

	async reload(): Promise<void> {
		const tab = this.tab();
		await this.conn.send("Page.reload", {}, tab.sessionId);
		await this.settle(tab);
	}

	// ------------------------------------------------------------------ reading

	async snapshot(): Promise<Snapshot> {
		const tab = this.tab();
		const { nodes } = await this.conn.send("Accessibility.getFullAXTree", {}, tab.sessionId, 30_000);
		// Input values of a vault-filled document (a shown password, a formatted code) never reach the agent.
		const snapshot = renderSnapshot(nodes ?? [], { values: !this.fence.covers(tab.targetId, tab.loaderId) });
		this.labels = snapshot.labels;
		await this.#refreshTab(tab);
		return snapshot;
	}

	async screenshot(): Promise<{ data: string; file: string }> {
		const tab = this.tab();
		// A filled one-time code is plain digits on screen: no pixels of a vault-filled form, to the model or to disk.
		this.#refuseFenced(tab, "screenshot");
		const { data } = await this.conn.send("Page.captureScreenshot", { format: "jpeg", quality: 70 }, tab.sessionId, 30_000);
		const file = `${this.#now()}-${randomBytes(3).toString("hex")}.jpg`;
		await writeFile(join(this.shotsDir, file), Buffer.from(String(data), "base64"), { mode: 0o600 });
		return { data: String(data), file };
	}

	async evaluate(expression: string, timeoutMs = 10_000): Promise<string> {
		const tab = this.tab();
		this.#refuseFenced(tab, "eval");
		return evaluateIn(this.conn, tab, expression, timeoutMs);
	}

	#refuseFenced(tab: Tab, what: string): void {
		if (this.fence.covers(tab.targetId, tab.loaderId)) {
			throw new BrowserRefusal(`${what} is refused while a vault-filled login form is on this page; submit it (fill_login with submit, or press Enter) or navigate away first`);
		}
	}

	async waitFor(options: { text?: string; ref?: string; ms?: number }, timeoutMs: number): Promise<string> {
		const tab = this.tab();
		if (options.text === undefined && options.ref === undefined) {
			await sleep(Math.min(Math.max(options.ms ?? 1000, 0), 30_000));
			return "waited";
		}
		const deadline = this.#now() + timeoutMs;
		const world = await isolatedWorld(this.conn, tab);
		while (this.#now() < deadline) {
			if (options.text !== undefined) {
				if (await pageHasText(this.conn, tab, world, options.text)) return `found the text`;
			} else if (options.ref !== undefined) {
				const box = await centerOf(this.conn, tab, options.ref).catch(() => undefined);
				if (box !== undefined) return `${options.ref} is visible`;
			}
			await sleep(250);
		}
		throw new BrowserRefusal(`timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${options.text !== undefined ? JSON.stringify(options.text) : options.ref}`);
	}

	// ------------------------------------------------------------------ acting

	async click(ref: string, settle = true): Promise<Tab> {
		const tab = this.tab();
		// "Show password" and the like: no page action on a vault-filled document, except pressing Enter (fill_login's submit).
		this.#refuseFenced(tab, "click");
		const { x, y } = await centerOf(this.conn, tab, ref);
		await clickAt(this.conn, tab, x, y);
		if (settle) await this.settle(tab);
		return tab;
	}

	async type(ref: string | undefined, text: string, options: { clear: boolean; submit: boolean }): Promise<Tab> {
		const tab = this.tab();
		this.#refuseFenced(tab, "type");
		if (ref !== undefined) await focusElement(this.conn, tab, ref, options.clear);
		if (text !== "") await this.conn.send("Input.insertText", { text }, tab.sessionId);
		if (options.submit) await this.press("Enter");
		else await sleep(50);
		return tab;
	}

	async press(combo: string): Promise<Tab> {
		const tab = this.tab();
		await pressKey(this.conn, tab, combo);
		await this.settle(tab);
		return tab;
	}

	async select(ref: string, value: string): Promise<string> {
		const tab = this.tab();
		const label = await selectOption(this.conn, tab, ref, value);
		await this.settle(tab, 3_000);
		return label;
	}

	async scroll(ref: string | undefined, dy: number | undefined): Promise<void> {
		const tab = this.tab();
		if (ref !== undefined) {
			await centerOf(this.conn, tab, ref);
			return;
		}
		const { width, height } = this.#options.config.viewport;
		await this.conn.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: width / 2, y: height / 2, deltaX: 0, deltaY: dy ?? height * 0.8 }, tab.sessionId);
		await sleep(200);
	}

	async dialogAnswer(accept: boolean, text?: string): Promise<string> {
		const tab = this.tab();
		const dialog = this.dialog;
		if (dialog === undefined) throw new BrowserRefusal("no dialog is open");
		await this.conn.send("Page.handleJavaScriptDialog", { accept, ...(text === undefined ? {} : { promptText: text }) }, tab.sessionId);
		this.dialog = undefined;
		await this.settle(tab, 3_000);
		return `${accept ? "accepted" : "dismissed"} the ${dialog.type} dialog`;
	}

	async upload(ref: string, file: string): Promise<void> {
		await setInputFile(this.conn, this.tab(), ref, file);
	}

	/** Start a download by URL (vetted like a navigation) and wait for it to finish. */
	async download(raw: string, timeoutMs: number): Promise<DownloadInfo> {
		const url = this.vet(raw);
		const tab = this.tab();
		const begin = this.conn.waitFor("Browser.downloadWillBegin", { timeoutMs: 15_000 });
		await clickDownloadLink(this.conn, tab, url.toString());
		let guid: string;
		try {
			({ guid } = await begin);
		} catch {
			throw new BrowserRefusal("no download started (the URL may open a page instead: navigate to it)");
		}
		const deadline = this.#now() + timeoutMs;
		while (this.#now() < deadline) {
			const d = this.downloads.get(guid);
			if (d !== undefined && d.state !== "inProgress") return d;
			await sleep(200);
		}
		await this.conn.send("Browser.cancelDownload", { guid }).catch(() => undefined);
		throw new BrowserRefusal(`the download did not finish within ${Math.round(timeoutMs / 1000)} s and was cancelled`);
	}

	/** Files in downloads/ (name, bytes). */
	listDownloads(): Promise<{ name: string; bytes: number }[]> {
		return listDownloadFiles(this.filesDir, this.downloads);
	}

	// ------------------------------------------------------------------ tabs

	listTabs(): { index: number; url: string; title: string; current: boolean }[] {
		return [...this.tabs.values()].map((t, index) => ({ index, url: t.url, title: t.title, current: t.targetId === this.currentTarget }));
	}

	async newTab(raw: string | undefined): Promise<Tab> {
		const { targetId } = await this.conn.send("Target.createTarget", { url: "about:blank" });
		const tab = this.tabs.get(targetId) ?? (await this.#attach(targetId, "about:blank", ""));
		await this.switchTo(targetId);
		if (raw !== undefined) {
			const result = await this.navigate(raw);
			if (result.error !== undefined) throw new BrowserRefusal(result.error);
		}
		return tab;
	}

	async switchTo(targetIdOrIndex: string | number): Promise<Tab> {
		const tabs = [...this.tabs.values()];
		const tab = typeof targetIdOrIndex === "number" ? tabs[targetIdOrIndex] : this.tabs.get(targetIdOrIndex);
		if (tab === undefined) throw new BrowserRefusal(`no tab ${targetIdOrIndex}; see the tabs action`);
		this.currentTarget = tab.targetId;
		await this.conn.send("Target.activateTarget", { targetId: tab.targetId }).catch(() => undefined);
		this.#options.onChange?.();
		return tab;
	}

	async closeTab(index?: number): Promise<void> {
		const tabs = [...this.tabs.values()];
		const tab = index === undefined ? this.tabs.get(this.currentTarget) : tabs[index];
		if (tab === undefined) throw new BrowserRefusal("no such tab");
		if (this.tabs.size === 1) throw new BrowserRefusal("this is the last tab; use stop to end the browser");
		await this.conn.send("Target.closeTarget", { targetId: tab.targetId });
		this.tabs.delete(tab.targetId);
		if (this.currentTarget === tab.targetId) await this.switchTo(0);
	}

	// ------------------------------------------------------------------ live view

	/** Whether this browser has a screen the owner can watch over VNC (image version 2 with vnc.pass). */
	get screen(): boolean {
		return this.#screen && !this.#stopped;
	}

	/** The owner holds control over VNC on at least one connection: the agent's acting calls are refused meanwhile. */
	get ownerControl(): boolean {
		return this.#controllers > 0;
	}

	/** The VNC live view's view of this browser (api/server.ts `/ws/browser-vnc`), or undefined without a screen. */
	vncTarget(): VncTarget | undefined {
		const password = this.#vncPassword;
		if (!this.screen || password === undefined) return undefined;
		return {
			socketPath: join(this.#options.dirs.socketDir, VNC_SOCKET),
			password,
			paused: () => this.fence.paused,
			onPause: (listener) => this.fence.onPause(listener),
			onEnd: (listener) => this.onEnd(listener),
			controlStarted: () => {
				this.#controllers++;
				if (this.#controllers === 1) this.#options.onChange?.();
				let released = false;
				return () => {
					if (released) return;
					released = true;
					this.#controllers--;
					if (this.#controllers === 0 && !this.#stopped) this.#options.onChange?.();
				};
			},
			touch: () => this.touch(),
		};
	}

	/**
	 * With a screen the owner may have brought another tab to the front: the agent's tab comes back before it acts
	 * (input to a background tab of a headful browser is unreliable).
	 */
	async front(): Promise<void> {
		if (!this.#screen) return;
		const tab = this.tabs.get(this.currentTarget);
		if (tab !== undefined) await this.conn.send("Target.activateTarget", { targetId: tab.targetId }).catch(() => undefined);
	}
}

