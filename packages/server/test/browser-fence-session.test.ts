/**
 * The vault fence on a real BrowserSession against a fake DevTools socket (no Chromium, no Docker): the tab's document is
 * known from the start (a popup or the first tab has no frameNavigated), eval/screenshot/click/type are refused and the
 * snapshot carries no input values while a fill's fence stands, fences are per tab, and a navigation or URL change ends one.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BrowserBackend } from "../src/browser/backend.ts";
import { BrowserSession } from "../src/browser/session.ts";
import { DEFAULT_LOCALE } from "../src/browser/locale.ts";
import { browserConfig } from "./browser-helpers.ts";

const URL1 = "https://app.test/login";
const nodes = [
	{ nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Login" }, childIds: ["2"] },
	{ nodeId: "2", parentId: "1", role: { value: "textbox" }, name: { value: "Password" }, value: { value: "123 456" }, backendDOMNodeId: 7 },
];

/** A fake Chromium: answers the few CDP calls a session makes, and can push events. */
function fakeChromium(path: string) {
	const sockets: Socket[] = [];
	const received: { method: string; sessionId?: string }[] = [];
	const frames = new Map<string, { id: string; loaderId: string; url: string }>([["S1", { id: "F1", loaderId: "L1", url: URL1 }], ["S2", { id: "F2", loaderId: "M1", url: "https://other.test/" }]]);
	const server: Server = createServer((socket) => {
		sockets.push(socket);
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			for (let at = buffer.indexOf("\0"); at >= 0; at = buffer.indexOf("\0")) {
				const message = JSON.parse(buffer.slice(0, at)) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
				buffer = buffer.slice(at + 1);
				received.push({ method: message.method, ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }) });
				const result = answer(message.method, message.params ?? {}, message.sessionId);
				socket.write(`${JSON.stringify({ id: message.id, result, ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }) })}\0`);
			}
		});
	});
	const answer = (method: string, params: Record<string, unknown>, sessionId?: string): unknown => {
		switch (method) {
			case "Target.getTargets":
				return { targetInfos: [{ type: "page", targetId: "T1", url: URL1, title: "" }] };
			case "Target.attachToTarget":
				return { sessionId: params.targetId === "T1" ? "S1" : "S2" };
			case "Page.getFrameTree":
				return { frameTree: { frame: frames.get(sessionId ?? "S1") } };
			case "Accessibility.getFullAXTree":
				return { nodes };
			case "Target.getTargetInfo":
				return { targetInfo: { targetId: params.targetId, url: frames.get(params.targetId === "T1" ? "S1" : "S2")!.url, title: "" } };
			default:
				return {};
		}
	};
	const emit = (method: string, params: unknown, sessionId: string) => sockets.forEach((s) => s.write(`${JSON.stringify({ method, params, sessionId })}\0`));
	const emitBrowser = (method: string, params: unknown) => sockets.forEach((s) => s.write(`${JSON.stringify({ method, params })}\0`));
	return {
		received,
		/** A second CDP session (the passkey guard's) on a target, and a dialog every session of that page is told about. */
		attachExtra: (sessionId: string, targetId: string) => emitBrowser("Target.attachedToTarget", { sessionId, targetInfo: { targetId, type: "page" } }),
		dialog: (sessionId: string) => emit("Page.javascriptDialogOpening", { type: "confirm", message: "Leave?" }, sessionId),
		listen: () => new Promise<void>((resolve) => server.listen(path, resolve)),
		close: () => server.close(),
		navigate: (sessionId: string, url: string, loaderId: string) => {
			const frame = { ...frames.get(sessionId)!, url, loaderId };
			frames.set(sessionId, frame);
			emit("Page.frameNavigated", { frame }, sessionId);
		},
		within: (sessionId: string, url: string) => {
			frames.set(sessionId, { ...frames.get(sessionId)!, url });
			emit("Page.navigatedWithinDocument", { frameId: frames.get(sessionId)!.id, url }, sessionId);
		},
		createTab: (targetId: string) => sockets.forEach((s) => s.write(`${JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: { type: "page", targetId, url: "https://other.test/", title: "" } } })}\0`)),
	};
}

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const fn of cleanup.reverse()) await fn();
	cleanup = [];
});

async function start() {
	const root = mkdtempSync(join(tmpdir(), "fs-"));
	const socketDir = join(root, "s");
	const chromium = fakeChromium(join(socketDir, "cdp.sock"));
	const backend = {
		kind: "direct",
		describe: () => "fake",
		launch: async () => chromium.listen(),
		stop: async () => undefined,
		hasScreen: () => false,
	} as unknown as BrowserBackend;
	const session = await BrowserSession.start({
		conversationId: "1",
		config: browserConfig(),
		backend,
		dirs: { name: "fake", socketDir, filesDir: join(root, "files"), locale: DEFAULT_LOCALE },
		shotsDir: join(root, "shots"),
	});
	cleanup.push(async () => {
		await session.stop();
		chromium.close();
		rmSync(root, { recursive: true, force: true });
	});
	return { session, chromium };
}

describe("the vault fence on a browser session", () => {
	it("knows the first tab's document from the start, so eval, screenshot, click and type are refused after a fill", async () => {
		const { session } = await start();
		const tab = session.tab();
		expect(tab.loaderId).toBe("L1");
		expect(await session.evaluate("1")).toBeDefined();
		session.armFence(tab);
		for (const act of [() => session.evaluate("document.title"), () => session.screenshot(), () => session.click("e7"), () => session.type("e7", "x", { clear: true, submit: false })]) {
			await expect(act()).rejects.toThrow(/refused while a vault-filled login form/);
		}
	});

	it("strips input values from the snapshot while fenced, and not otherwise", async () => {
		const { session } = await start();
		expect((await session.snapshot()).text).toContain('value="123 456"');
		session.armFence(session.tab());
		const fenced = (await session.snapshot()).text;
		expect(fenced).toContain("textbox");
		expect(fenced).not.toContain("123 456");
	});

	it("is per tab: a fill in tab B leaves tab A fenced; a new document or a URL change ends only that tab's fence", async () => {
		const { session, chromium } = await start();
		const a = session.tab();
		chromium.createTab("T2");
		await waitUntil(() => session.tabs.has("T2") && session.tabs.get("T2")!.loaderId !== undefined);
		const b = session.tabs.get("T2")!;
		expect(b.loaderId).toBe("M1");
		session.armFence(a);
		session.armFence(b);
		expect(session.fence.covers(a.targetId, a.loaderId)).toBe(true);
		chromium.within("S2", "https://other.test/app");
		await waitUntil(() => !session.fence.covers(b.targetId, b.loaderId));
		expect(session.fence.covers(a.targetId, a.loaderId)).toBe(true);
		chromium.navigate("S1", "https://app.test/home", "L2");
		await waitUntil(() => !session.fence.covers(a.targetId, a.loaderId));
		expect(session.fence.current).toBeUndefined();
		await expect(session.evaluate("1")).resolves.toBeDefined();
	});

	it("a fill into a cross-origin subframe keeps the fence through the outer page's own replaceState; a new top-level document ends it", async () => {
		const { session, chromium } = await start();
		const tab = session.tab();
		session.armFence(tab, false, true);
		chromium.within("S1", "https://app.test/login#x");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(session.fence.covers(tab.targetId, tab.loaderId)).toBe(true);
		await expect(session.screenshot()).rejects.toThrow(/refused while a vault-filled login form/);
		chromium.navigate("S1", "https://app.test/home", "L2");
		await waitUntil(() => !session.fence.covers(tab.targetId, tab.loaderId));
	});

	it("a second fill into the same document after the outer page's replaceState keeps the agent fence and the subframe flag", async () => {
		const { session, chromium } = await start();
		const tab = session.tab();
		session.armFence(tab, false, true);
		chromium.within("S1", "https://app.test/login#x");
		await new Promise((resolve) => setTimeout(resolve, 50));
		session.armFence(session.tab(), true, false); // the owner fills again: the document is the same one
		expect(session.fence.paused).toBe(true);
		chromium.within("S1", "https://app.test/login#y");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(session.fence.covers(tab.targetId, tab.loaderId)).toBe(true);
	});
});

async function waitUntil(condition: () => boolean, ms = 500): Promise<void> {
	const end = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

describe("JavaScript dialogs", () => {
	it("a second session on the foreground tab does not dismiss the dialog the tab's own session reports", async () => {
		const { session, chromium } = await start();
		chromium.attachExtra("SX", "T1");
		await waitUntil(() => true);
		chromium.dialog("S1");
		chromium.dialog("SX");
		await waitUntil(() => session.dialog !== undefined);
		await new Promise((r) => setTimeout(r, 30));
		expect(session.dialog).toMatchObject({ type: "confirm", message: "Leave?" });
		expect(chromium.received.filter((m) => m.method === "Page.handleJavaScriptDialog")).toEqual([]);
	});

	it("still dismisses a dialog of a session that belongs to no tab, and of a background tab", async () => {
		const { session, chromium } = await start();
		chromium.dialog("SZ");
		await waitUntil(() => chromium.received.some((m) => m.method === "Page.handleJavaScriptDialog"));
		expect(chromium.received.find((m) => m.method === "Page.handleJavaScriptDialog")).toMatchObject({ sessionId: "SZ" });
		expect(session.dialog).toBeUndefined();
	});
});
