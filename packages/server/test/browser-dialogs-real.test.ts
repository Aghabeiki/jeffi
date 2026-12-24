/**
 * A foreground tab's JavaScript dialog in a REAL Chromium (headless, over CDP) while a second CDP session (the passkey
 * guard's) is attached to the same page: both sessions are told about the dialog, and only the tab's own may decide.
 * Skipped (loudly) when no Chromium is installed (`npx playwright install chromium`).
 */
import type { ChildProcess } from "node:child_process";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpConnection } from "../src/browser/cdp.ts";
import { type OpenDialog, watchDialogs } from "../src/browser/dialogs.ts";
import { removeDir, tempDir, waitFor } from "./helpers.ts";
import { launch, problem, wsTransport } from "./real-chromium.ts";

describe.skipIf(problem !== undefined)("JavaScript dialogs in a real Chromium", { timeout: 60_000 }, () => {
	let chrome: ChildProcess;
	let conn: CdpConnection;
	let profile: string;
	let targetId: string;
	let own: string;
	let dialog: OpenDialog | undefined;

	beforeAll(async () => {
		profile = await tempDir("jeffi-chrome-");
		const launched = await launch(profile);
		chrome = launched.child;
		const ws = new WebSocket(launched.url);
		await new Promise<void>((resolve, reject) => (ws.once("open", () => resolve()), ws.once("error", reject)));
		conn = new CdpConnection(wsTransport(ws));
		const tabs = new Map<string, { sessionId: string }>();
		watchDialogs(conn, tabs, () => targetId, (d) => void (dialog = d));
		({ targetId } = await conn.send("Target.createTarget", { url: "about:blank" }));
		own = (await conn.send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
		tabs.set(targetId, { sessionId: own });
		// The passkey guard's session on the same page: it enables Page too, so it hears every dialog.
		const second = (await conn.send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
		await Promise.all([own, second].map((sessionId) => conn.send("Page.enable", {}, sessionId)));
	}, 60_000);

	afterAll(async () => {
		conn?.close();
		// Wait for Chromium to be gone before its profile is removed (it writes into it while it exits).
		if (chrome !== undefined && chrome.exitCode === null && chrome.signalCode === null) {
			const gone = new Promise<void>((resolve) => chrome!.once("exit", () => resolve()));
			chrome.kill("SIGKILL");
			await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5_000))]);
		}
		await removeDir(profile);
	});

	it("keeps the dialog open for the agent to answer, instead of dismissing it from the second session", async () => {
		await conn.send("Runtime.evaluate", { expression: "setTimeout(() => confirm('Leave this page?'), 0); 1" }, own);
		await waitFor(() => dialog, 10_000, "dialog event");
		expect(dialog).toEqual({ type: "confirm", message: "Leave this page?" });
		await new Promise((resolve) => setTimeout(resolve, 500));
		// Still showing: answering it works (a dismissed one answers "No dialog is showing").
		await conn.send("Page.handleJavaScriptDialog", { accept: true }, own);
		await waitFor(() => dialog === undefined, 5_000, "dialog closed");
	});
});
