import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serveStatic } from "../src/api/static.ts";
import { removeDir, tempDir } from "./helpers.ts";

let dir: string;
let server: Server | undefined;
beforeEach(async () => {
	dir = await tempDir("jeffi-static-");
});
afterEach(async () => {
	await new Promise((r) => (server ? server.close(r) : r(undefined)));
	server = undefined;
	await removeDir(dir);
});

async function start(webDist: string): Promise<(path: string) => Promise<Response>> {
	server = createServer((req, res) => serveStatic(webDist, new URL(req.url ?? "/", "http://x").pathname, res));
	await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return (path) => fetch(`${base}${path}`);
}

describe("serveStatic", () => {
	it("serves files with their type and cache headers, and the SPA fallback for anything else", async () => {
		const dist = join(dir, "dist");
		mkdirSync(join(dist, "assets"), { recursive: true });
		writeFileSync(join(dist, "index.html"), "<html>app</html>");
		writeFileSync(join(dist, "assets", "app.js"), "console.log(1)");
		writeFileSync(join(dist, "assets", "app.js.map"), '{"version":3}');
		writeFileSync(join(dist, "manifest.webmanifest"), "{}");
		mkdirSync(join(dist, "folder"));
		const get = await start(dist);

		const asset = await get("/assets/app.js");
		expect(asset.status).toBe(200);
		expect(asset.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
		expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(await asset.text()).toBe("console.log(1)");

		const map = await get("/assets/app.js.map");
		expect(map.headers.get("content-type")).toBe("application/json");
		expect(await map.text()).toBe('{"version":3}');

		const manifest = await get("/manifest.webmanifest");
		expect(manifest.headers.get("content-type")).toBe("application/manifest+json");
		expect(manifest.headers.get("cache-control")).toBe("no-cache");

		for (const path of ["/", "/settings/hosts", "/folder", "/assets/missing.js"]) {
			const page = await get(path);
			expect(page.headers.get("content-type"), path).toBe("text/html; charset=utf-8");
			expect(page.headers.get("cache-control"), path).toBe("no-cache");
			expect(await page.text(), path).toBe("<html>app</html>");
		}
	});

	it("refuses traversal and bad encodings, and says so when the UI is not built", async () => {
		const dist = join(dir, "dist");
		mkdirSync(dist);
		writeFileSync(join(dir, "secret.txt"), "outside");
		const get = await start(dist);
		expect((await get("/%E0%A4%A")).status).toBe(400);
		expect(await (await get("/..%2Fsecret.txt")).text()).not.toContain("outside");
		const unbuilt = await get("/");
		expect(unbuilt.status).toBe(200);
		expect(await unbuilt.text()).toContain("web UI is not built");
	});

	it.skipIf(process.getuid?.() === 0)("answers 500 (not a crash) for a file it may not read", async () => {
		const dist = join(dir, "dist");
		mkdirSync(dist);
		writeFileSync(join(dist, "index.html"), "ok");
		writeFileSync(join(dist, "locked.js"), "x");
		chmodSync(join(dist, "locked.js"), 0o000);
		const get = await start(dist);
		expect((await get("/locked.js")).status).toBe(500);
		expect((await get("/")).status).toBe(200);
	});
});
