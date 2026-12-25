/** "Export your data" on a running server (src/api/data-export-file.ts): who may make and fetch the file, and what a start keeps. */
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/api/server.ts";
import { type App, startApp } from "../src/app.ts";
import { loadGuard } from "../src/config/guard.ts";
import { DATA_IN, DATA_OUT } from "../src/store/data-export.ts";
import { fauxModels, localHosts, removeDir, sessionCookie, TEST_ADMIN, tempDir, testConfig } from "./helpers.ts";
import { readExportFile } from "./data-export-reader.ts";
import { auditFilesText } from "./secret-leaks.ts";

let app: App | undefined;
let dir = "";
afterEach(async () => {
	vi.restoreAllMocks();
	await app?.close();
	app = undefined;
	if (dir !== "") await removeDir(dir);
});

/** Ingress too, with the test itself as the Supervisor. */
async function start(): Promise<{ url: string; ingressUrl: string; cookie: string }> {
	dir = await tempDir("jeffi-export-app-");
	app = await startApp({
		config: testConfig(dir),
		guard: await loadGuard(testConfig(dir)),
		port: 0,
		bind: "127.0.0.1",
		ingressPort: 0,
		ingressPeer: "127.0.0.1",
		modelSetup: fauxModels().setup,
		envFactory: localHosts(dir),
		webDist: join(dir, "no-web"),
		onReport: () => undefined,
	});
	return { url: app.url, ingressUrl: app.ingressUrl!, cookie: await sessionCookie(app.url) };
}

const filesBelow = (path: string): string[] => (statSync(path).isDirectory() ? readdirSync(path).flatMap((name) => filesBelow(join(path, name))) : statSync(path).isFile() ? [path] : []);

const post = (url: string, headers: Record<string, string>) => fetch(`${url}/api/data-export/file`, { method: "POST", headers });

describe("the data export over HTTP", () => {
	it("is in the In or the Out list: everything a full start creates", async () => {
		await start();
		const known = new Set([...DATA_IN.map((path) => path.split("/")[0]!), ...DATA_OUT]);
		expect(readdirSync(dir)).toEqual(expect.arrayContaining(["jeffi.sqlite", "agent.sqlite"]));
		expect(readdirSync(dir).filter((name) => !known.has(name))).toEqual([]);
	});

	it("is made and fetched by the admin only, from the app's own page, and its code is written nowhere", async () => {
		const { url, cookie } = await start();
		const said: unknown[][] = [];
		for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args) => void said.push(args));
		const member = app!.runtime.auth.upsertHaUser({ haUserId: "ha-2", username: "robin", displayName: "Robin", isHaAdmin: false });
		const memberCookie = `jeffi_session=${app!.runtime.auth.createSession(member.userId).id}`;
		for (const method of ["POST", "GET", "HEAD"]) {
			expect((await fetch(`${url}/api/data-export/file`, { method })).status, method).toBe(401);
			expect((await fetch(`${url}/api/data-export/file`, { method, headers: { cookie: memberCookie, Origin: url } })).status, method).toBe(403);
		}
		expect((await post(url, { cookie, Origin: "https://evil.example" })).status).toBe(403);
		expect((await fetch(`${url}/api/data-export/file`, { headers: { cookie } })).status).toBe(404);

		const made = await post(url, { cookie, Origin: url });
		expect(made.status).toBe(200);
		const { code, id, size } = (await made.json()) as { code: string; id: string; size: number };
		const file = `${url}/api/data-export/file?id=${id}`;
		expect((await fetch(file, { method: "HEAD", headers: { cookie } })).status).toBe(200);
		const download = await fetch(file, { headers: { cookie } });
		expect(download.headers.get("content-length")).toBe(String(size));
		expect(download.headers.get("content-disposition")).toMatch(/^attachment; filename="jeffi-data-\d{4}-\d{2}-\d{2}\.jeffi-data"$/);
		const { header, files } = readExportFile(Buffer.from(await download.arrayBuffer()), code);
		expect(header.app).toBe(VERSION);
		expect(files.get("jeffi.sqlite")!.includes(TEST_ADMIN.username)).toBe(true);
		expect(files.has("agent.sqlite")).toBe(true);
		// Deleted after the complete download.
		await vi.waitFor(async () => expect((await fetch(file, { headers: { cookie } })).status).toBe(404));
		await vi.waitFor(() => expect(readdirSync(join(dir, "export", "out"))).toEqual([]));

		const audit = await auditFilesText(dir, "exported all data");
		expect(audit.match(/owner exported all data/g)).toHaveLength(1);
		await app!.close();
		app = undefined;
		expect(JSON.stringify(said)).not.toContain(code);
		for (const path of filesBelow(dir)) expect(readFileSync(path).includes(code), path).toBe(false);
	});

	it("keeps the file when a download breaks off", async () => {
		const { url, cookie } = await start();
		mkdirSync(join(dir, "outputs"), { recursive: true });
		writeFileSync(join(dir, "outputs", "big"), randomBytes(32 * 1024 * 1024));
		const { id } = (await (await post(url, { cookie, Origin: url })).json()) as { id: string };
		const file = `${url}/api/data-export/file?id=${id}`;
		const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		await new Promise<void>((resolve) => {
			const get = request(file, { headers: { cookie } }, (res) => {
				res.once("data", () => {
					get.destroy();
					resolve();
				});
			});
			get.end();
		});
		await vi.waitFor(() => expect(warned).toHaveBeenCalledWith(expect.stringContaining("did not complete"), expect.any(Error)));
		expect((await fetch(file, { method: "HEAD", headers: { cookie } })).status).toBe(200);
	});

	it("sends a file only to the export that made it: after a second one, the first id gets nothing", async () => {
		const { url, cookie } = await start();
		const make = async () => (await (await post(url, { cookie, Origin: url })).json()) as { code: string; id: string };
		const first = await make();
		const second = await make();
		for (const query of [`?id=${first.id}`, "?id=", ""]) {
			for (const method of ["HEAD", "GET"]) expect((await fetch(`${url}/api/data-export/file${query}`, { method, headers: { cookie } })).status, `${method} ${query}`).toBe(404);
		}
		const download = await fetch(`${url}/api/data-export/file?id=${second.id}`, { headers: { cookie } });
		expect(readExportFile(Buffer.from(await download.arrayBuffer()), second.code).files.has("jeffi.sqlite")).toBe(true);
	});

	it("works through Ingress for an admin, with the same origin check", async () => {
		const { ingressUrl } = await start();
		app!.runtime.auth.linkHaUser(app!.runtime.auth.listUsers()[0]!.userId, "ha-9");
		const who = { "x-remote-user-id": "ha-9", "x-remote-user-name": "boss" };
		expect((await post(ingressUrl, { ...who, Origin: "https://evil.example" })).status).toBe(403);
		const made = await post(ingressUrl, { ...who, Origin: ingressUrl });
		const body = await made.text();
		expect(made.status, body).toBe(200);
		const { id, size } = JSON.parse(body) as { id: string; size: number };
		expect((await (await fetch(`${ingressUrl}/api/data-export/file?id=${id}`, { headers: who })).arrayBuffer()).byteLength).toBe(size);
	});
});
