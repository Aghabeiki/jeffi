import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleBrowserHttp } from "../src/browser/api.ts";
import type { BrowserRuntime } from "../src/browser/index.ts";
import { removeDir, tempDir } from "./helpers.ts";

let dir: string;
let server: Server | undefined;
let crashes: unknown[];
const onCrash = (e: unknown) => crashes.push(e);
beforeEach(async () => {
	dir = await tempDir("jeffi-browser-dl-");
	crashes = [];
	process.on("uncaughtException", onCrash);
	process.on("unhandledRejection", onCrash);
});
afterEach(async () => {
	process.off("uncaughtException", onCrash);
	process.off("unhandledRejection", onCrash);
	await new Promise((r) => (server ? server.close(r) : r(undefined)));
	server = undefined;
	await removeDir(dir);
});

async function start(files: Record<string, string>): Promise<number> {
	const browser = { file: (_c: string, _k: string, name: string) => files[name] } as unknown as BrowserRuntime;
	server = createServer((req, res) => {
		if (!handleBrowserHttp(browser, req, new URL(req.url ?? "/", "http://x"), res)) res.writeHead(404).end();
	});
	await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
	return (server.address() as AddressInfo).port;
}

describe("the browser download route", () => {
	it("serves a download as an attachment, and a screenshot as an image", async () => {
		writeFileSync(join(dir, "report.pdf"), "pdf-bytes");
		writeFileSync(join(dir, "s.jpg"), "jpeg-bytes");
		const port = await start({ "report.pdf": join(dir, "report.pdf"), "s.jpg": join(dir, "s.jpg") });
		const dl = await fetch(`http://127.0.0.1:${port}/api/browser/1/downloads/report.pdf`);
		expect(dl.headers.get("content-disposition")).toBe('attachment; filename="report.pdf"');
		expect(dl.headers.get("content-length")).toBe("9");
		expect(await dl.text()).toBe("pdf-bytes");
		const shot = await fetch(`http://127.0.0.1:${port}/api/browser/1/shots/s.jpg`);
		expect(shot.headers.get("content-type")).toBe("image/jpeg");
		expect((await fetch(`http://127.0.0.1:${port}/api/browser/1/downloads/report.pdf`, { method: "HEAD" })).status).toBe(200);
	});

	it("a download deleted before it is read answers 404 and the daemon lives (it used to crash on the stream's error event)", async () => {
		writeFileSync(join(dir, "gone.bin"), "x");
		const port = await start({ "gone.bin": join(dir, "gone.bin"), "dir": dir });
		rmSync(join(dir, "gone.bin"));
		expect((await fetch(`http://127.0.0.1:${port}/api/browser/1/downloads/gone.bin`)).status).toBe(404);
		expect((await fetch(`http://127.0.0.1:${port}/api/browser/1/downloads/dir`)).status).toBe(404); // not a regular file
		await new Promise((r) => setTimeout(r, 50));
		expect(crashes).toEqual([]);
	});

	it("a client that leaves mid-download, or a folder deleted under it, does not crash anything", async () => {
		mkdirSync(join(dir, "files"));
		writeFileSync(join(dir, "files", "big.bin"), Buffer.alloc(24 * 1024 * 1024, 1));
		const port = await start({ "big.bin": join(dir, "files", "big.bin") });
		await new Promise<void>((resolve) => {
			const req = request({ port, path: "/api/browser/1/downloads/big.bin", host: "127.0.0.1" }, (res) => {
				res.once("data", () => {
					rmSync(join(dir, "files"), { recursive: true, force: true }); // the conversation is deleted while it streams
					res.destroy();
					resolve();
				});
			});
			req.on("error", () => undefined);
			req.end();
		});
		await new Promise((r) => setTimeout(r, 100));
		expect(crashes).toEqual([]);
		expect((await fetch(`http://127.0.0.1:${port}/api/browser/1/downloads/big.bin`)).status).toBe(404);
	});
});
