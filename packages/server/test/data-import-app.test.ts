/** "Import your data" on a running server: who may send the file, and a whole move of an install through `main.ts`. */
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { ServerFrame } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleDataImportFile, PART_MAX_BYTES } from "../src/api/data-import-file.ts";
import { type App, startApp } from "../src/app.ts";
import { loadGuard } from "../src/config/guard.ts";
import { REPO_ROOT } from "../src/config/index.ts";
import { content } from "./applets-service-rig.ts";
import { DataExport } from "../src/store/data-export.ts";
import { DataImport } from "../src/store/data-import.ts";
import { answer, boot, fauxModels, localHosts, removeDir, sessionCookie, TEST_ADMIN, TestClient, tempDir, testConfig, waitFor } from "./helpers.ts";
import { all, exportOf, install, seal, upload } from "./data-import-rig.ts";
import { realGuard } from "./brain-helpers.ts";
import { auditFilesText } from "./secret-leaks.ts";

let app: App | undefined;
const dirs: string[] = [];
const clients: TestClient[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
	for (const client of clients.splice(0)) client.close();
	for (const child of children.splice(0)) child.kill("SIGKILL");
	await app?.close();
	app = undefined;
	for (const dir of dirs.splice(0)) await removeDir(dir);
});

const newDir = async () => {
	const dir = await tempDir("jeffi-import-app-");
	dirs.push(dir);
	return dir;
};

const post = (url: string, path: string, body: string | Buffer, headers: Record<string, string>) => fetch(`${url}/api/data-import${path}`, { method: "POST", headers, body: typeof body === "string" ? body : new Uint8Array(body) });
const json = async <T>(res: Response | Promise<Response>): Promise<T> => (await (await res).json()) as T;

/** The whole upload and finish, as the screen does it. */
async function importFile(url: string, headers: Record<string, string>, file: Buffer, code: string): Promise<Response> {
	let id = "";
	for (let at = 0; at < file.length; at += PART_MAX_BYTES) {
		const res = await post(url, `/part?offset=${at}${id === "" ? "" : `&id=${id}`}`, file.subarray(at, at + PART_MAX_BYTES), headers);
		expect(res.status).toBe(200);
		id = (await json<{ id: string }>(res)).id;
	}
	return post(url, "/finish", JSON.stringify({ id, code }), headers);
}

const records = (): [string, string][] => [["jeffi.sqlite", "a"], ["agent.sqlite", "b"]];

/** A promise to resolve from outside. */
function signal(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => (resolve = done));
	return { promise, resolve };
}

describe("the import routes", () => {
	const restart = vi.fn();
	async function start(dir: string): Promise<App> {
		restart.mockReset();
		app = await startApp({
			config: testConfig(dir, []),
			guard: await loadGuard(testConfig(dir, [])),
			port: 0,
			bind: "127.0.0.1",
			ingressPort: 0,
			ingressPeer: "127.0.0.1",
			modelSetup: fauxModels().setup,
			envFactory: localHosts(dir),
			webDist: join(dir, "no-web"),
			brain: { webAccessBin: null },
			restart,
			onReport: () => undefined,
		});
		return app;
	}

	it("are the admin's only, from the app's own page, on an empty install, in small parts in order", async () => {
		const { url, runtime } = await start(await newDir());
		const cookie = await sessionCookie(url);
		const own = { cookie, Origin: url };
		const member = runtime.auth.upsertHaUser({ haUserId: "ha-2", username: "robin", displayName: "Robin", isHaAdmin: false });
		const theirs = { cookie: `jeffi_session=${runtime.auth.createSession(member.userId).id}`, Origin: url };
		for (const [method, path] of [["GET", ""], ["POST", "/part?offset=0"], ["POST", "/finish"]] as const) {
			const ask = (headers: Record<string, string>) => fetch(`${url}/api/data-import${path}`, { method, headers, ...(method === "GET" ? {} : { body: "{}" }) });
			expect((await ask({ Origin: url })).status, `stranger ${path}`).toBe(401);
			expect((await ask(theirs)).status, `member ${path}`).toBe(403);
			expect((await ask({ cookie, Origin: "https://evil.example" })).status, `origin ${path}`).toBe(403);
		}
		expect(await json(fetch(`${url}/api/data-import`, { headers: { cookie } }))).toEqual({ empty: true });
		expect((await post(url, "/part?offset=0", Buffer.alloc(PART_MAX_BYTES + 1), own)).status).toBe(413);
		expect((await post(url, "/part", "abc", own)).status).toBe(400);
		const { id } = await json<{ id: string }>(post(url, "/part?offset=0", Buffer.alloc(PART_MAX_BYTES), own));
		expect((await post(url, `/part?offset=1&id=${id}`, "abc", own)).status).toBe(409);
		expect((await post(url, "/finish", "nonsense", own)).status).toBe(400);
		expect((await post(url, "/finish", JSON.stringify({ id, code: "x" }), own)).status).toBe(400);

		runtime.applets.draft(content({}, "return 1"));
		expect(await json(fetch(`${url}/api/data-import`, { headers: { cookie } }))).toEqual({ empty: false });
		expect((await post(url, "/part?offset=0", "abc", own)).status).toBe(409);
		expect(restart).not.toHaveBeenCalled();
	});

	it("through Ingress take a file whose admin is the same person, and restart once", async () => {
		const source = await newDir();
		const from = await boot({ dataDir: source, guard: realGuard(source), faux: fauxModels() });
		await sessionCookie(from.url);
		from.runtime.auth.linkHaUser(from.runtime.auth.listUsers()[0]!.userId, "ha-9");
		const exporter = new DataExport({ dataDir: source, appVersion: "1.0.0" });
		const { code } = await exporter.build();
		const file = readFileSync(exporter.ready()!.path);
		await from.close();

		const dir = await newDir();
		const { url, ingressUrl, runtime } = await start(dir);
		await sessionCookie(url);
		runtime.auth.linkHaUser(runtime.auth.listUsers()[0]!.userId, "ha-9");
		const who = { "x-remote-user-id": "ha-9", "x-remote-user-name": "boss" };
		expect((await post(ingressUrl!, "/part?offset=0", "abc", { ...who, Origin: "https://evil.example" })).status).toBe(403);
		const done = await importFile(ingressUrl!, { ...who, Origin: ingressUrl! }, file, code);
		expect(await done.text()).toBe('{"ok":true}');
		await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
		expect((await post(ingressUrl!, "/part?offset=0", "abc", { ...who, Origin: ingressUrl! })).status).toBe(409);
	});

	it("restart once also when the page left while the file was checked", async () => {
		const [source, dir] = [await newDir(), await newDir()];
		await install(source, "boss");
		await install(dir, "fresh");
		const file = await exportOf(source);
		const data = new DataImport({ dataDir: dir });
		const id = await upload(data, file.bytes);
		const asked = signal();
		const left = signal();
		const check = data.finish.bind(data);
		// The check starts only once the server has seen the connection close.
		data.finish = async (...args) => {
			asked.resolve();
			await left.promise;
			await check(...args);
		};
		const restarted = vi.fn();
		let handled: Promise<void> | undefined;
		const server = createServer((req, res) => {
			res.once("close", () => left.resolve());
			handled = handleDataImportFile({ data, uploader: {}, originAllowed: () => true, restart: restarted }, req, res);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const page = new AbortController();
			const sent = fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/data-import/finish`, { method: "POST", body: JSON.stringify({ id, code: file.code }), signal: page.signal });
			await asked.promise;
			page.abort();
			await expect(sent).rejects.toThrow();
			await handled;
			expect(restarted).toHaveBeenCalledTimes(1);
		} finally {
			server.close();
		}
	});

	it("say why a file is refused", async () => {
		const { url } = await start(await newDir());
		const own = { cookie: await sessionCookie(url), Origin: url };
		const { bytes, code } = seal([...records(), ["../x", "evil"]]);
		const res = await importFile(url, own, bytes, code);
		expect([res.status, await json(res)]).toEqual([400, { error: "The file holds something Jeffi does not accept. Nothing was changed." }]);
		expect(restart).not.toHaveBeenCalled();
	});
});

/** `main.ts` on `dir`, as an install without the Supervisor runs it. */
async function main(dir: string): Promise<{ url: string; child: ChildProcess; exited: Promise<number | null> }> {
	const env: NodeJS.ProcessEnv = { ...process.env, AGENT_DATA: dir, PORT: "0", BIND: "127.0.0.1", AGENT_DEV_FAUX: "1" };
	delete env.SUPERVISOR_TOKEN;
	delete env.INGRESS_PORT;
	const child = spawn(process.execPath, [join(REPO_ROOT, "packages", "server", "src", "main.ts")], { env, stdio: ["ignore", "pipe", "inherit"] });
	children.push(child);
	const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
	let said = "";
	child.stdout!.on("data", (chunk: Buffer) => (said += chunk.toString()));
	const url = await waitFor(() => /listening on (\S+)/.exec(said)?.[1], 20_000, "the server");
	return { url, child, exited };
}

describe("a whole install through export and import", () => {
	it("restarts itself after the import and then has the hosts, the chat and the applet", async () => {
		const source = await newDir();
		const faux = fauxModels();
		faux.faux.setResponses([answer("The answer that moves.")]);
		app = await boot({ dataDir: source, guard: realGuard(source), faux });
		const before = await TestClient.connect(app.url);
		clients.push(before);
		const hello = await before.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		await before.request({ type: "subscribe", conversationId: hello.rootConversationId });
		await before.request({ type: "submit", conversationId: hello.rootConversationId, text: "a question that moves", requestId: "r1" });
		await waitFor(() => JSON.stringify(before.frames).includes("The answer that moves."), 15_000, "the answer");
		const draft = app.runtime.applets.draft(content({}, "return 1"));
		app.runtime.applets.approve(draft.id, draft);
		const cookie = await sessionCookie(app.url);
		const made = await json<{ code: string; id: string }>(fetch(`${app.url}/api/data-export/file`, { method: "POST", headers: { cookie, Origin: app.url } }));
		const file = Buffer.from(await (await fetch(`${app.url}/api/data-export/file?id=${made.id}`, { headers: { cookie } })).arrayBuffer());
		before.close();
		await app.close();
		app = undefined;

		const target = await newDir();
		const first = await main(target);
		const account = { username: "fresh", password: "another-password-123456" };
		const auth = (path: string) => fetch(`${first.url}/api/auth/${path}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: first.url }, body: JSON.stringify(account) });
		expect((await auth("setup")).status).toBeLessThan(300);
		const own = { cookie: (await auth("login")).headers.get("set-cookie")!.split(";")[0]!, Origin: first.url };
		expect((await importFile(first.url, own, file, made.code)).status).toBe(200);
		expect(await first.exited).toBe(0);

		const second = await main(target);
		expect((await fetch(`${second.url}/api/data-export/file`, { headers: { cookie: own.cookie } })).status).toBe(401);
		const login = await fetch(`${second.url}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: second.url }, body: JSON.stringify(TEST_ADMIN) });
		expect(login.status).toBe(200);
		const session = login.headers.get("set-cookie")!.split(";")[0]!;
		// In the audit log that came with the import, not only in the one it replaced.
		expect((await auditFilesText(target, "imported all data")).match(/owner imported all data/g)).toHaveLength(1);
		const after = await TestClient.connect(second.url, session);
		clients.push(after);
		const welcome = await after.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
		expect(welcome.hosts.map((h) => h.name).sort()).toEqual(["lab", "prod"]);
		await after.request({ type: "subscribe", conversationId: welcome.rootConversationId });
		await waitFor(() => ["a question that moves", "The answer that moves."].every((text) => JSON.stringify(after.frames).includes(text)), 15_000, "the chat");
		expect((await json<{ empty: boolean }>(fetch(`${second.url}/api/data-import`, { headers: { cookie: session } }))).empty).toBe(false);
		second.child.kill("SIGTERM");
		await second.exited;
		expect(all(target, "jeffi.sqlite", "SELECT id FROM applets")).toHaveLength(1);
	});
});
