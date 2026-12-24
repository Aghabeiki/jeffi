/**
 * Downloads of one browser: CDP events tracked into a map, the size cap, the rename of a finished file from its guid
 * to a unique safe name, and the listing of downloads/. `BrowserSession` (session.ts) owns the map and calls these.
 */
import { readdir, rename, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { BrowserBackend } from "./backend.ts";
import type { CdpConnection } from "./cdp.ts";

export interface DownloadInfo {
	guid: string;
	name: string;
	state: "inProgress" | "completed" | "canceled";
	bytes: number;
	/** Why it was cancelled by the server (size cap). */
	note?: string;
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

export interface DownloadWatch {
	downloads: Map<string, DownloadInfo>;
	/** The browser's files directory (downloads/ inside). */
	filesDir: string;
	/** Backend name of the browser (for a remote browser's file). */
	name: string;
	backend: BrowserBackend;
	maxBytes: number;
	onChange: (() => void) | undefined;
}

/** Track `Browser.downloadWillBegin` / `downloadProgress` of one connection. */
export function watchDownloads(conn: CdpConnection, watch: DownloadWatch): void {
	const { downloads, filesDir, name, backend, maxBytes: cap } = watch;
	conn.on("Browser.downloadWillBegin", ({ guid, suggestedFilename }) => {
		downloads.set(guid, { guid, name: safeName(String(suggestedFilename ?? "download")), state: "inProgress", bytes: 0 });
	});
	conn.on("Browser.downloadProgress", ({ guid, state, receivedBytes, totalBytes }) => {
		const download = downloads.get(guid);
		if (download === undefined) return;
		download.bytes = Number(receivedBytes ?? 0);
		if (download.state === "inProgress" && state === "inProgress" && (download.bytes > cap || Number(totalBytes ?? 0) > cap)) {
			download.state = "canceled";
			download.note = `larger than the ${Math.round(cap / 1024 / 1024)} MB download limit`;
			void conn.send("Browser.cancelDownload", { guid }).catch(() => undefined);
			void backend.removeDownload?.(name, guid).catch(() => undefined);
			setTimeout(() => void rm(join(filesDir, "downloads", guid), { force: true }).catch(() => undefined), 500).unref();
			return;
		}
		if (download.state === "inProgress" && state === "canceled") download.state = "canceled";
		if (download.state === "inProgress" && state === "completed") {
			const finish = async (): Promise<void> => void Object.assign(download, { name: await finishDownload(filesDir, guid, download.name), state: "completed" });
			const pull = backend.pullDownload?.(name, guid, join(filesDir, "downloads", guid)); // a remote browser's file
			// A failed pull or a failed rename ends the download as canceled: nothing here may reject unhandled.
			void (pull ?? Promise.resolve())
				.then(finish)
				.catch((error: unknown) => void Object.assign(download, { state: "canceled", note: error instanceof Error ? error.message : "the download could not be finished" }))
				.finally(() => watch.onChange?.());
		}
	});
}

/** Rename a finished download from its guid to a unique, safe version of the suggested name. */
async function finishDownload(filesDir: string, guid: string, suggested: string): Promise<string> {
	const dir = join(filesDir, "downloads");
	const dot = suggested.lastIndexOf(".");
	const stem = dot > 0 ? suggested.slice(0, dot) : suggested;
	const ext = dot > 0 ? suggested.slice(dot) : "";
	let name = suggested;
	for (let i = 1; (await exists(join(dir, name))) && i < 1000; i++) name = `${stem} (${i})${ext}`;
	try {
		await rename(join(dir, guid), join(dir, name));
		return name;
	} catch {
		return guid;
	}
}

/** Files in downloads/ (name, bytes), without the ones still downloading. */
export async function listDownloadFiles(filesDir: string, downloads: Map<string, DownloadInfo>): Promise<{ name: string; bytes: number }[]> {
	const dir = join(filesDir, "downloads");
	const pending = new Set([...downloads.values()].filter((d) => d.state !== "completed").map((d) => d.guid));
	const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => !pending.has(name) && !name.endsWith(".crdownload"));
	const files = await Promise.all(names.map(async (name) => ({ name, bytes: (await stat(join(dir, name)).catch(() => undefined))?.size })));
	return files.filter((f): f is { name: string; bytes: number } => f.bytes !== undefined); // a file that vanished meanwhile is not listed
}

/** A file name without directories or control characters. */
export function safeName(name: string): string {
	const base = basename(name.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f]/g, "").replace(/^\.+/, "").trim();
	return base === "" ? "file" : base.slice(0, 120);
}
