/**
 * Small edges of a browser session: which CDP session's dialog events count, who gets files chowned to nobody, and how a
 * finished download ends. Hermetic: a fake CDP connection and a temp directory.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserBackend } from "../src/browser/backend.ts";
import type { CdpConnection } from "../src/browser/cdp.ts";
import { type OpenDialog, watchDialogs } from "../src/browser/dialogs.ts";
import { type DownloadInfo, watchDownloads } from "../src/browser/downloads.ts";
import { handOver } from "../src/browser/launch.ts";
import { removeDir, tempDir } from "./helpers.ts";

type Handler = (params: Record<string, unknown>, sessionId?: string) => void;

function fakeConn() {
	const handlers = new Map<string, Handler[]>();
	const sent: { method: string; params: unknown; sessionId?: string }[] = [];
	const conn = {
		on: (method: string, handler: Handler) => void handlers.set(method, [...(handlers.get(method) ?? []), handler]),
		send: (method: string, params: unknown, sessionId?: string) => {
			sent.push({ method, params, ...(sessionId === undefined ? {} : { sessionId }) });
			return Promise.resolve({});
		},
	};
	return { conn: conn as unknown as CdpConnection, sent, emit: (method: string, params: Record<string, unknown>, sessionId?: string) => (handlers.get(method) ?? []).forEach((h) => h(params, sessionId)) };
}

describe("dialogs of several tabs", () => {
	it("a background tab's dialog being closed does not clear the foreground tab's open dialog", () => {
		const c = fakeConn();
		const tabs = new Map([["A", { sessionId: "sA" }], ["B", { sessionId: "sB" }]]);
		const seen: (OpenDialog | undefined)[] = [];
		watchDialogs(c.conn, tabs, () => "A", (d) => void seen.push(d));
		c.emit("Page.javascriptDialogOpening", { type: "confirm", message: "Leave?" }, "sA");
		c.emit("Page.javascriptDialogOpening", { type: "alert", message: "bg" }, "sB"); // dismissed, never kept
		c.emit("Page.javascriptDialogClosed", { result: false }, "sB");
		expect(seen).toEqual([{ type: "confirm", message: "Leave?" }]);
		expect(c.sent).toEqual([{ method: "Page.handleJavaScriptDialog", params: { accept: false }, sessionId: "sB" }]);
		c.emit("Page.javascriptDialogClosed", { result: true }, "sA");
		expect(seen.at(-1)).toBeUndefined();
		expect(seen).toHaveLength(2);
	});
});

describe("a kept dialog outlives the tab being in front", () => {
	it("is cleared by its own tab's close or detach even after another tab became current", () => {
		const c = fakeConn();
		const tabs = new Map([["A", { sessionId: "sA" }], ["B", { sessionId: "sB" }]]);
		let current = "A";
		const seen: (OpenDialog | undefined)[] = [];
		watchDialogs(c.conn, tabs, () => current, (d) => void seen.push(d));
		c.emit("Page.javascriptDialogOpening", { type: "confirm", message: "Leave?" }, "sA");
		current = "B"; // the agent switched tabs; A's dialog is still its own
		c.emit("Page.javascriptDialogClosed", { result: true }, "sA");
		expect(seen.at(-1)).toBeUndefined();
		c.emit("Page.javascriptDialogOpening", { type: "alert", message: "again" }, "sB");
		c.emit("Target.detachedFromTarget", { sessionId: "sB" }); // the tab went away with its dialog open
		expect(seen.at(-1)).toBeUndefined();
		expect(seen).toHaveLength(4);
	});
});

describe("handing paths to the container user", () => {
	afterEach(() => vi.restoreAllMocks());

	it("chowns only when the backend asked for it (direct) and Jeffi is root", async () => {
		vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue(0);
		const missing = "/nonexistent-jeffi-test/path";
		await expect(handOver(missing, false)).resolves.toBeUndefined(); // gatekeeper / remote: untouched
		await expect(handOver(missing, true)).rejects.toThrow(/ENOENT/); // direct as root: it tries
		vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue(1000);
		await expect(handOver(missing, true)).resolves.toBeUndefined(); // not root: nothing to hand over
	});
});

describe("a finished download", () => {
	const dirs: string[] = [];
	afterEach(async () => {
		for (const d of dirs.splice(0)) await removeDir(d);
	});

	async function rig(pull: BrowserBackend["pullDownload"]) {
		const filesDir = await tempDir("jeffi-dl-");
		dirs.push(filesDir);
		await mkdir(join(filesDir, "downloads"), { recursive: true });
		await writeFile(join(filesDir, "downloads", "g1"), "data");
		const c = fakeConn();
		const downloads = new Map<string, DownloadInfo>();
		const changed = vi.fn();
		watchDownloads(c.conn, { downloads, filesDir, name: "s", backend: { pullDownload: pull } as BrowserBackend, maxBytes: 1_000_000, onChange: changed });
		c.emit("Browser.downloadWillBegin", { guid: "g1", suggestedFilename: "report.txt" });
		c.emit("Browser.downloadProgress", { guid: "g1", state: "completed", receivedBytes: 4, totalBytes: 4 });
		await vi.waitFor(() => expect(changed).toHaveBeenCalled());
		return downloads.get("g1")!;
	}

	it("is renamed to its suggested name", async () => {
		expect(await rig(undefined)).toMatchObject({ state: "completed", name: "report.txt" });
	});

	it("ends as canceled with a note when the remote copy fails, and nothing is left unhandled", async () => {
		expect(await rig(() => Promise.reject(new Error("remote said no")))).toMatchObject({ state: "canceled", note: "remote said no" });
	});
});
