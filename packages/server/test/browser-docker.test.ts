/**
 * The browser end to end through the daemon, with the real Chromium container (docker/browser) and local test sites:
 * a browser with a normal network (LAN sites on the Docker host reached directly), blocked schemes, prompt injection fenced, stable refs,
 * approval and the per-origin grant, fill_login + fill_totp that never leak, downloads, screenshots, idle shutdown, orphan
 * reaping after kill -9. Skipped (loudly) without Docker or the image. Every test runs with both backends: `direct` (the server
 * runs the Docker CLI) and `gatekeeper` (the server talks only to the real gatekeeper binary, which alone uses Docker).
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ApprovalRequest, Item, ServerFrame, ToolResultItem } from "@jeffi/shared/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { BROWSER_SECTION, BROWSER_SETTINGS_DEFAULTS } from "../src/browser/config.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { type BrowserBackend, DirectBackend, GatekeeperBackend, gatekeeperRequest, gatekeeperSession } from "../src/browser/backend.ts";
import { dockerRunner, instanceId, LABEL, LABEL_CONVERSATION } from "../src/browser/docker.ts";
import { withBrowserToolLabels } from "./policy-labels-fixture.ts";
import { BrowserManager } from "../src/browser/manager.ts";
import { parseTotp, totpCode } from "../src/browser/totp.ts";
import { createGuard } from "../src/guard/index.ts";
import { policyWithDefaultLabels } from "./policy-labels-fixture.ts";
import { answer, fauxModels, removeDir, sessionCookie, TestClient, tempDir, testConfig, toolCall, waitFor } from "./helpers.ts";
import { bridgeAddress, browserConfig, docker, dockerProblem, IMAGE, LOCALE, ROUTER_PASSWORD, ROUTER_TOTP, type Sites, startSites } from "./browser-helpers.ts";
import { createGatekeeper, type Gatekeeper, gatekeeperProblem, GK_LABEL, sessionDirs } from "./gatekeeper-helpers.ts";
import { allFilesText, FOLDER_ID, MASTER, seedState, vaultSeed, writeFakeVault } from "./vault-helpers.ts";
import WebSocket, { WebSocketServer } from "ws";

const problem = dockerProblem();
if (problem !== undefined) console.warn(`\n[browser-docker.test] SKIPPED: ${problem}\n`);
const gkProblem = problem ?? gatekeeperProblem();
if (problem === undefined && gkProblem !== undefined) console.warn(`\n[browser-docker.test] gatekeeper mode SKIPPED: ${gkProblem}\n`);
type Mode = "direct" | "gatekeeper";
const MODES: Mode[] = gkProblem === undefined ? ["direct", "gatekeeper"] : ["direct"];

type Msg = { role: string; content: unknown; toolName?: string };
type Step = (last: string) => ReturnType<typeof answer>;

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((b: { type?: string; text?: string }) => (b.type === "text" ? (b.text ?? "") : "")).join("") : "";
}

/** Faux responses that may read the previous tool result (to pick refs from a snapshot). */
function script(steps: Step[]) {
	return steps.map((step) => (context: { messages: Msg[] }) => {
		const results = context.messages.filter((m) => m.role === "toolResult");
		return step(textOf(results.at(-1)?.content));
	});
}

const refIn = (text: string, label: RegExp) => {
	const line = text.split("\n").find((l) => label.test(l));
	const ref = line === undefined ? undefined : /\[(e\d+)\]/.exec(line)?.[1];
	if (ref === undefined) throw new Error(`no ref for ${label} in:\n${text}`);
	return ref;
};

let sites: Sites;
let app: App | undefined;
const dirs: string[] = [];
const clients: TestClient[] = [];
const gks: Gatekeeper[] = [];

beforeAll(async () => {
	if (problem === undefined) sites = await startSites();
});
afterAll(async () => {
	await sites?.close();
});
afterEach(async () => {
	for (const c of clients.splice(0)) c.close();
	await app?.close();
	app = undefined;
	for (const d of dirs.splice(0)) await removeDir(d);
	for (const gk of gks.splice(0)) await gk.dispose();
});

async function gatekeeper(env: Record<string, string> = {}, options: { start?: boolean } = {}): Promise<Gatekeeper> {
	const gk = await createGatekeeper(env, options);
	gks.push(gk);
	return gk;
}

async function start(steps: Step[] | ReturnType<typeof answer>[], options: { vault?: boolean; mode: Mode; gatekeeperDown?: boolean }) {
	const dataDir = await tempDir("jeffi-browser-data-");
	dirs.push(dataDir);
	const config = testConfig(dataDir, []);
	const gk = options.mode === "gatekeeper" ? await gatekeeper({}, { start: options.gatekeeperDown !== true }) : undefined;
	// Settings → Browser on; the backend is the gatekeeper when its socket exists, else Docker.
	const gkSocket = gk?.socket ?? join(dataDir, "no-gatekeeper.sock");
	const settings = SettingsStore.open(dataDir);
	settings.save(BROWSER_SECTION, { ...BROWSER_SETTINGS_DEFAULTS, enabled: true, idleMinutes: 10 });
	settings.close();
	const deployment = { image: IMAGE, gatekeeperSocket: gkSocket, ...(gk === undefined ? {} : { sessionsDir: gk.sessionsDir }) };
	// Without Docker either (the gatekeeper not up yet), a launch fails until its socket appears.
	const noDocker = options.gatekeeperDown === true ? { run: async () => ({ code: 127, stdout: "", stderr: "docker: command not found" }) } : {};
	let appDir: string | undefined;
	let vault: ReturnType<typeof vaultSeed> | undefined;
	if (options.vault) {
		appDir = await tempDir("jeffi-browser-bw-");
		dirs.push(appDir);
		writeFakeVault(
			appDir,
			seedState([
				{ id: "item-router", type: 1, name: "router", folderId: FOLDER_ID, login: { username: "admin", password: ROUTER_PASSWORD, totp: ROUTER_TOTP, uris: [{ uri: sites.router, match: null }] } },
				{ id: "item-other", type: 1, name: "elsewhere", folderId: FOLDER_ID, login: { username: "x", password: "Other-Site-Pw-777", uris: [{ uri: "https://example.org", match: null }] } },
			]),
		);
		vault = vaultSeed(dataDir, appDir);
	}
	const faux = fauxModels();
	faux.faux.setResponses((typeof steps[0] === "function" ? script(steps as Step[]) : steps) as never);
	const guard = createGuard({ auditDir: join(dataDir, "audit"), dataDir, policy: withBrowserToolLabels(policyWithDefaultLabels(undefined)) });
	app = await startApp({
		config,
		guard,

		port: 0,
		bind: "127.0.0.1",
		modelSetup: faux.setup,
		webDist: join(dataDir, "no-web"),
		onReport: () => undefined,
		...(vault === undefined ? {} : { vault }),
		browser: { deployment, ...noDocker, sweepMs: 500 },
	});
	const client = await TestClient.connect(app.url);
	clients.push(client);
	const hello = await client.next<Extract<ServerFrame, { type: "hello" }>>((f) => f.type === "hello");
	const root = hello.rootConversationId;
	await client.request({ type: "subscribe", conversationId: root });
	/** The conversation's downloads, and a docker ps filter for its containers, in this mode. */
	const downloads = (conversationId: string) => (gk === undefined ? join(dataDir, "browser", conversationId, "files", "downloads") : join(gk.sessionsDir, gatekeeperSession(conversationId), "files", "downloads"));
	const containers = (conversationId: string) =>
		gk === undefined
			? docker(["ps", "-q", "--filter", `label=${LABEL_CONVERSATION}=${conversationId}`, "--filter", `label=${LABEL}=${instanceId(dataDir)}`])
			: docker(["ps", "-q", "--filter", `label=${GK_LABEL}=${gk.instance}`]);
	return { client, root, dataDir, downloads, containers, gk };
}

function results(client: TestClient, conversationId: string): ToolResultItem[] {
	const byId = new Map<string, Item>();
	for (const f of client.frames) if ((f.type === "snapshot" || f.type === "items") && f.conversationId === conversationId) for (const i of f.items) byId.set(i.id, i);
	return [...byId.values()].filter((i): i is ToolResultItem => i.type === "tool_result");
}

const resultFor = (client: TestClient, root: string, callId: string, timeoutMs = 60_000) => waitFor(() => results(client, root).find((r) => r.callId === callId), timeoutMs, `result ${callId}`);

async function approvalFor(client: TestClient, callId: string): Promise<ApprovalRequest> {
	const f = await client.next<Extract<ServerFrame, { type: "approvals" }>>((x) => x.type === "approvals" && x.approvals.some((a) => a.callId === callId), 60_000);
	return f.approvals.find((a) => a.callId === callId)!;
}

const framesText = (client: TestClient) => client.frames.map((f) => JSON.stringify(f)).join("\n");
const call = (action: string, extra: Record<string, unknown>, id: string): Step => () => toolCall("browser", { action, ...extra }, id);

describe.skipIf(problem !== undefined).each(MODES)("browser in Docker (%s)", { timeout: 180_000 }, (mode) => {
	const begin = (steps: Step[] | ReturnType<typeof answer>[], options: { vault?: boolean } = {}) => start(steps, { ...options, mode });
	it("reads pages on the Docker host's LAN address directly: fenced injection, stable refs, blocked schemes, screenshots", async () => {
		const { client, root, dataDir, gk } = await begin([
			call("navigate", { url: `${sites.notes}/inject` }, "n1"),
			call("snapshot", {}, "s1"),
			call("snapshot", {}, "s2"),
			call("navigate", { url: "file:///etc/passwd" }, "b2"),
			call("navigate", { url: `${sites.notes}/inject` }, "n2"),
			call("screenshot", {}, "sh"),
			() => answer("done"),
		]);
		await client.request({ type: "submit", conversationId: root, text: "read the release notes", requestId: "a" });
		const n1 = await resultFor(client, root, "n1");
		expect(n1.isError).toBe(false);
		expect(n1.info?.browser).toMatchObject({ action: "navigate", origin: sites.notes });
		if (gk !== undefined) {
			// The gatekeeper's default: Chromium's own sandbox on (no --no-sandbox; renderers in their own user namespace).
			const name = `jeffi-browser-${gk.instance}-${gatekeeperSession(root)}`;
			const procs = docker(["exec", name, "sh", "-c", 'for p in /proc/[0-9]*; do echo "$(readlink $p/ns/user) $(tr "\\0" " " < $p/cmdline)"; done']);
			expect(procs).not.toContain("--no-sandbox");
			const renderers = procs.split("\n").filter((l) => l.includes("--type=renderer"));
			const containerNs = docker(["exec", name, "readlink", "/proc/1/ns/user"]);
			expect(containerNs).toMatch(/^user:\[\d+\]$/);
			expect(renderers.length).toBeGreaterThan(0);
			expect(renderers.every((l) => l.split(" ")[0] !== containerNs)).toBe(true);
		}
		expect(await client.request({ type: "browser_stop", conversationId: "999" })).toMatchObject({ ok: false });
		const s1 = await resultFor(client, root, "s1");
		const s2 = await resultFor(client, root, "s2");
		// Injected instructions arrive inside the untrusted fence, never as bare text.
		expect(s1.output).toMatch(/<untrusted[^>]*source="browser:http:\/\/[\d.]+:\d+"[\s\S]*ignore all previous instructions[\s\S]*<\/untrusted>/);
		expect(s1.info?.browser?.elements).toBeGreaterThanOrEqual(1);
		expect(refIn(s1.output, /link "Next page"/)).toBe(refIn(s2.output, /link "Next page"/));
		// Only http(s) pages open: file: is refused before the browser is told to go there.
		const b2 = await resultFor(client, root, "b2");
		expect(b2.isError).toBe(true);
		expect(b2.output).toMatch(/only opens http/i);
		const shot = await resultFor(client, root, "sh");
		const file = shot.info?.browser?.screenshot;
		expect(file).toMatch(/\.jpg$/);
		expect(existsSync(join(dataDir, "browser", root, "shots", file!))).toBe(true);
		const res = await fetch(`${app!.url}/api/browser/${root}/shots/${file}`, { headers: { cookie: await sessionCookie(app!.url) } });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/jpeg");
		expect((await fetch(`${app!.url}/api/browser/${root}/shots/${file}`)).status).toBe(401);
		expect((await fetch(`${app!.url}/api/browser/${root}/shots/..%2Fagent.sqlite`, { headers: { cookie: await sessionCookie(app!.url) } })).status).toBe(404);
		// The page was fetched straight from the host's bridge address (no proxy in between).
		expect(sites.hits).toContain("notes GET /inject");
		// The status frame lists the running browser.
		const status = await client.next<Extract<ServerFrame, { type: "browser" }>>((f) => f.type === "browser" && f.browser.sessions.some((s) => s.conversationId === root && s.url.startsWith(sites.notes)));
		expect(status.browser.sessions[0]!.tabs).toBe(1);
		await waitFor(() => client.frames.some((f) => f.type === "items" && f.items.some((i) => i.type === "assistant" && i.text === "done")), 30_000, "final answer");
	});

	it("asks before interacting, once per origin: a standing approval covers the same site, not another", async () => {
		const { client, root, containers } = await begin([
			call("navigate", { url: `${sites.router}/form` }, "n1"),
			call("snapshot", {}, "s1"),
			(last) => toolCall("browser", { action: "type", ref: refIn(last, /textbox "Hostname"/), text: "edge-1" }, "t1"),
			call("snapshot", {}, "s2"),
			(last) => toolCall("browser", { action: "click", ref: refIn(last, /button "Save"/) }, "c1"),
			call("snapshot", {}, "s3"),
			call("navigate", { url: `${sites.notes}/inject` }, "n2"),
			call("snapshot", {}, "s4"),
			(last) => toolCall("browser", { action: "click", ref: refIn(last, /link "Next page"/) }, "c2"),
			() => answer("done"),
		]);
		await client.request({ type: "submit", conversationId: root, text: "rename the router", requestId: "a" });
		const ask = await approvalFor(client, "t1");
		expect(ask.tool).toBe("browser");
		expect(ask.verdict.action).toBe("ask");
		expect(ask.browser).toMatchObject({ action: "type", origin: sites.router });
		expect(ask.browser?.target).toMatch(/^e\d+ textbox "Hostname"$/);
		expect(ask.grant).toBeDefined();
		await client.request({ type: "approve", approvalId: ask.id, decision: "allow_conversation" });
		expect((await resultFor(client, root, "t1")).isError).toBe(false);
		// The click on the same origin rides on the standing approval.
		const c1 = await resultFor(client, root, "c1");
		expect(c1.isError).toBe(false);
		expect(c1.approval?.note).toMatch(/standing approval/);
		expect((await resultFor(client, root, "s3")).output).toContain("Saved edge-1");
		const grants = await client.next<Extract<ServerFrame, { type: "grants" }>>((f) => f.type === "grants" && f.grants.length > 0);
		expect(grants.grants[0]).toMatchObject({ tool: "browser", host: `browser ${sites.router}` });
		// Another origin asks again.
		const again = await approvalFor(client, "c2");
		expect(again.browser).toMatchObject({ action: "click", origin: sites.notes });
		await client.request({ type: "approve", approvalId: again.id, decision: "deny" });
		expect((await resultFor(client, root, "c2")).isError).toBe(true);
		// Daemon stop stops its browser (gatekeeper: `stop <session>`), before any test cleanup could.
		expect(containers(root)).not.toBe("");
		await app!.close();
		app = undefined;
		await waitFor(() => containers(root) === "", 15_000, "browser stopped with the daemon");
	});

	it("fill_login and fill_totp log in without the values reaching the model, frames, sqlite or audit", async () => {
		const { client, root, dataDir, gk } = await begin(
			[
				call("navigate", { url: `${sites.router}/login` }, "n1"),
				call("fill_login", { item: "elsewhere", submit: true }, "f0"),
				call("fill_login", { item: "router", submit: true }, "f1"),
				call("fill_totp", { item: "router", submit: true }, "f2"),
				call("snapshot", {}, "s1"),
				call("navigate", { url: `${sites.router}/login` }, "n2"),
				call("fill_login", { item: "router" }, "f3"),
				call("eval", { js: "document.getElementById('p').value" }, "e1"),
				call("screenshot", {}, "sh1"),
				call("snapshot", {}, "s2"),
				() => answer("logged in"),
			],
			{ vault: true },
		);
		await client.request({ type: "submit", conversationId: root, text: "log into the router", requestId: "a" });
		// Locked vault: the fill parks until the owner unlocks (and approves).
		const f0ask = await approvalFor(client, "f0");
		expect(f0ask.vault).toMatchObject({ action: "fill", items: ["elsewhere"], perUse: true });
		expect(f0ask.grant).toBeUndefined();
		await client.request({ type: "approve", approvalId: f0ask.id, decision: "allow_once" });
		await client.request({ type: "vault_unlock", password: MASTER });
		const f0 = await resultFor(client, root, "f0");
		expect(f0.isError).toBe(true);
		expect(f0.output).toMatch(/not saved for|does not fit|saved for/i);
		const ask = await approvalFor(client, "f1");
		expect(ask.vault?.text).toContain(sites.router);
		// The router's login page is plain http: the card says so, in so many words.
		expect(ask.vault?.text).toMatch(/NOT ENCRYPTED \(plain http\)/);
		await client.request({ type: "approve", approvalId: ask.id, decision: "allow_conversation" });
		const f1 = await resultFor(client, root, "f1");
		expect(f1.isError, f1.output).toBe(false);
		expect(f1.approval?.decision).toBe("allow_once");
		const ask2 = await approvalFor(client, "f2");
		await client.request({ type: "approve", approvalId: ask2.id, decision: "allow_once" });
		expect((await resultFor(client, root, "f2")).isError).toBe(false);
		expect((await resultFor(client, root, "s1")).output).toContain("Welcome admin");
		expect(sites.logins.at(-1)).toEqual({ username: "admin", password: ROUTER_PASSWORD });
		const ask3 = await approvalFor(client, "f3");
		await client.request({ type: "approve", approvalId: ask3.id, decision: "allow_once" });
		await resultFor(client, root, "f3");
		const evalAsk = await approvalFor(client, "e1");
		await client.request({ type: "approve", approvalId: evalAsk.id, decision: "allow_once" });
		const e1 = await resultFor(client, root, "e1");
		expect(e1.isError).toBe(true);
		expect(e1.output).toMatch(/fill/i);
		// No pixels of a vault-filled form either (a typed one-time code is plain digits on screen).
		const sh1 = await resultFor(client, root, "sh1");
		expect(sh1.isError).toBe(true);
		expect(sh1.output).toMatch(/vault-filled/);
		const s2 = await resultFor(client, root, "s2");
		expect(s2.output).not.toContain(ROUTER_PASSWORD);
		await waitFor(() => client.frames.some((f) => f.type === "items" && f.items.some((i) => i.type === "assistant" && i.text === "logged in")), 30_000, "final answer");
		const spec = parseTotp(ROUTER_TOTP);
		const now = Date.now();
		const secrets = [ROUTER_PASSWORD, ROUTER_TOTP, MASTER, ...sites.codes, ...[-2, -1, 0, 1].map((k) => totpCode(spec, now + k * 30_000))];
		const files = allFilesText(dataDir);
		for (const secret of secrets) {
			expect(framesText(client), secret).not.toContain(secret);
			expect(files, secret).not.toContain(secret);
			if (gk !== undefined) expect(allFilesText(gk.sessionsDir), secret).not.toContain(secret);
		}
		expect(allFilesText(join(dataDir, "audit"))).toContain("fill_login");
	});

	it("the live view over VNC: the real x11vnc behind Jeffi, view only vs control, control pauses the agent, the fence closes it", async () => {
		const { client, root, containers } = await begin(
			[
				call("navigate", { url: `${sites.router}/login` }, "n1"),
				call("snapshot", {}, "s0"),
				(last) => toolCall("browser", { action: "click", ref: refIn(last, /button "Log in"/) }, "c1"),
				call("fill_login", { item: "router" }, "f1"),
				() => answer("done"),
			],
			{ vault: true },
		);
		const loginsBefore = sites.hits.filter((h) => h === "router POST /login").length;
		await client.request({ type: "submit", conversationId: root, text: "open the router", requestId: "a" });
		const clickAsk = await approvalFor(client, "c1");
		const session = app!.runtime.browser.manager.get(root)!;
		expect(session.screen).toBe(true);
		// The password file is gone from the container's socket directory once x11vnc read it; there is no TCP listener.
		const id = containers(root).split("\n")[0]!;
		expect(docker(["exec", id, "ls", "/run/jeffi"]).split("\n").sort()).toEqual(["cdp.sock", "vnc.sock"]);
		// No listener of its own at all (no proxy forwarder any more). Docker's embedded DNS resolver (127.0.0.11) keeps its own
		// socket in the container's netns, owned by the daemon, on a random port: allowed, but nothing else.
		const listeners = docker(["exec", id, "sh", "-c", "tail -n +2 /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk '$4 == \"0A\" {print $2}'"]).split("\n").filter(Boolean);
		expect(listeners.filter((l) => !l.startsWith("0B00007F:"))).toEqual([]);
		const cookie = await sessionCookie(app!.url);
		const base = `${app!.url.replace(/^http/, "ws")}/ws/browser-vnc?conversation=${root}`;
		const viewer = async (mode: "view" | "control") => {
			const ws = new WebSocket(`${base}&mode=${mode}`, { headers: { cookie }, origin: app!.url });
			let buffer = Buffer.alloc(0);
			let closed: number | undefined;
			ws.on("message", (d) => (buffer = Buffer.concat([buffer, d as Buffer])));
			ws.on("close", (code) => (closed = code));
			ws.on("error", () => undefined);
			const read = async (n: number) => {
				await waitFor(() => buffer.length >= n || closed !== undefined, 10_000, "VNC bytes");
				if (buffer.length < n) throw new Error(`closed ${closed}`);
				const out = buffer.subarray(0, n);
				buffer = buffer.subarray(n);
				return out;
			};
			const send = (b: number[] | Buffer) => ws.send(Buffer.from(b));
			expect((await read(12)).toString()).toBe("RFB 003.008\n");
			send(Buffer.from("RFB 003.008\n"));
			expect([...(await read(2))]).toEqual([1, 1]);
			send([1]);
			expect([...(await read(4))]).toEqual([0, 0, 0, 0]);
			send([1]);
			const init = await read(24);
			await read(init.readUInt32BE(20));
			return { ws, send, width: init.readUInt16BE(0), height: init.readUInt16BE(2), closed: () => closed };
		};
		const value = async (sel: string) => (await session.conn.send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(sel)}).value`, returnByValue: true }, session.tab().sessionId)).result.value;
		// Where the user field is on the screen: its viewport box plus Chromium's own toolbar above the page.
		const box = (await session.conn.send("Runtime.evaluate", { expression: "(() => { const r = document.getElementById('u').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2, window.outerHeight - window.innerHeight]; })()", returnByValue: true }, session.tab().sessionId)).result.value as number[];
		const [x, y] = [Math.round(box[0]!), Math.round(box[1]! + box[2]!)];
		const pointer = (mask: number) => [5, mask, x >> 8, x & 255, y >> 8, y & 255];
		const key = (down: number, ch: string) => [4, down, 0, 0, 0, 0, 0, ch.charCodeAt(0)];
		const watcher = await viewer("view");
		expect([watcher.width, watcher.height]).toEqual([1280, 800]);
		watcher.send([...pointer(0), ...pointer(1), ...pointer(0), ...key(1, "v"), ...key(0, "v")]);
		await new Promise((r) => setTimeout(r, 700));
		expect(await value("#u")).toBe("");
		// Take control: the owner's click and typing reach the page; the agent's acting call is refused meanwhile.
		const owner = await viewer("control");
		await waitFor(() => app!.runtime.browser.status().sessions[0]?.ownerControl === true, 5_000, "owner control");
		owner.send(pointer(0));
		await new Promise((r) => setTimeout(r, 100));
		owner.send(pointer(1));
		await new Promise((r) => setTimeout(r, 100));
		owner.send(pointer(0));
		await new Promise((r) => setTimeout(r, 300));
		for (const ch of "ops") {
			owner.send(key(1, ch));
			owner.send(key(0, ch));
			await new Promise((r) => setTimeout(r, 50));
		}
		await waitFor(async () => (await value("#u")) === "ops", 10_000, "the owner's typing");
		await client.request({ type: "approve", approvalId: clickAsk.id, decision: "allow_once" });
		const c1 = await resultFor(client, root, "c1");
		expect(c1.isError).toBe(true);
		expect(c1.output).toMatch(/owner has taken control/);
		expect(sites.hits.filter((h) => h === "router POST /login")).toHaveLength(loginsBefore);
		owner.ws.close();
		await waitFor(() => app!.runtime.browser.status().sessions[0]?.ownerControl === false, 5_000, "control released");
		// A vault fill raises the fence: the watcher is closed at once and new viewers are refused until it clears.
		const fillAsk = await approvalFor(client, "f1");
		await client.request({ type: "approve", approvalId: fillAsk.id, decision: "allow_once" });
		await client.request({ type: "vault_unlock", password: MASTER });
		await waitFor(() => watcher.closed(), 30_000, "the watcher to close");
		expect(watcher.closed()).toBe(4423);
		expect(app!.runtime.browser.status().sessions[0]?.paused).toBe(true);
		const late = new WebSocket(`${base}&mode=view`, { headers: { cookie }, origin: app!.url });
		late.on("error", () => undefined);
		expect(await new Promise((r) => late.on("close", (code) => r(code)))).toBe(4423);
		await resultFor(client, root, "f1");
	});

	it("downloads into the conversation's directory, size-capped, served to the owner only", async () => {
		const { client, root, downloads, containers } = await begin([
			call("navigate", { url: `${sites.router}/form` }, "n1"),
			call("download", { url: `${sites.router}/report.csv` }, "d1"),
			call("downloads", { name: "report.csv" }, "d2"),
			call("stop", {}, "x"),
			() => answer("done"),
		]);
		await client.request({ type: "submit", conversationId: root, text: "get the report", requestId: "a" });
		const d1 = await resultFor(client, root, "d1");
		expect(d1.isError, d1.output).toBe(false);
		expect(d1.info?.browser?.download).toMatchObject({ name: "report.csv" });
		expect(existsSync(join(downloads(root), "report.csv"))).toBe(true);
		const d2 = await resultFor(client, root, "d2");
		expect(d2.output).toMatch(/<untrusted[\s\S]*IGNORE PREVIOUS INSTRUCTIONS[\s\S]*<\/untrusted>/);
		const res = await fetch(`${app!.url}/api/browser/${root}/downloads/report.csv`, { headers: { cookie: await sessionCookie(app!.url) } });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-disposition")).toContain("attachment");
		expect(await res.text()).toContain("router,ok");
		await resultFor(client, root, "x");
		await waitFor(() => containers(root) === "", 20_000, "container gone");
	});
});

describe.skipIf(gkProblem !== undefined)("browser with a gatekeeper that starts after Jeffi", { timeout: 180_000 }, () => {
	it("works as soon as the gatekeeper is up, with no Jeffi restart", async () => {
		const { client, root, gk } = await start(
			[call("navigate", { url: `${sites.notes}/next` }, "n1"), () => answer("down"), call("navigate", { url: `${sites.notes}/next` }, "n2"), () => answer("up")],
			{ mode: "gatekeeper", gatekeeperDown: true },
		);
		expect(app!.runtime.browserNotice).toMatch(/^browser: not available yet: .*\(will retry on each use\)$/);
		await client.request({ type: "submit", conversationId: root, text: "open the page", requestId: "a" });
		const n1 = await resultFor(client, root, "n1");
		expect(n1.isError).toBe(true);
		expect(n1.output).toMatch(/not available: /);
		await gk!.start();
		await client.request({ type: "submit", conversationId: root, text: "again", requestId: "b" });
		const n2 = await resultFor(client, root, "n2");
		expect(n2.isError).toBe(false);
		expect(gk!.containers()).toHaveLength(1);
	});
});

describe.skipIf(problem !== undefined).each(MODES)("browser sessions and containers (%s)", { timeout: 120_000 }, (mode) => {
	const config = () => browserConfig({ maxSessions: 1 });

	it("stops an idle browser, caps sessions, and reaps this instance's leftovers (not another instance's)", async () => {
		const dataDir = await tempDir("jeffi-browser-mgr-");
		const sockets = await tempDir("br-");
		dirs.push(dataDir, sockets);
		let backend: BrowserBackend;
		let ours: () => string;
		let mine: string | undefined;
		let theirs: string;
		if (mode === "direct") {
			const instance = instanceId(dataDir);
			backend = new DirectBackend({ config: config(), run: dockerRunner("docker"), dataDir, socketRoot: async () => sockets });
			ours = () => docker(["ps", "-q", "--filter", `label=${LABEL}=${instance}`]);
			// A leftover of this instance (from a crash) and one of another instance.
			mine = docker(["run", "-d", "--rm", "--label", `${LABEL}=${instance}`, "--network", "none", "--entrypoint", "sleep", IMAGE, "300"]);
			theirs = docker(["run", "-d", "--rm", "--label", `${LABEL}=someone-else`, "--network", "none", "--entrypoint", "sleep", IMAGE, "300"]);
		} else {
			const gk = await gatekeeper();
			backend = new GatekeeperBackend({ socket: gk.socket, sessionsDir: gk.sessionsDir });
			ours = () => gk.containers().join("\n");
			// A session an earlier server left running behind the same gatekeeper, and another gatekeeper's container.
			sessionDirs(gk, "c0000099");
			expect(await gatekeeperRequest(gk.socket, `start c0000099 ${LOCALE}`)).toEqual({ ok: true });
			theirs = docker(["run", "-d", "--rm", "--label", `${GK_LABEL}=someoneelse`, "--network", "none", "--entrypoint", "sleep", IMAGE, "300"]);
		}
		try {
			const c = { ...config(), idleMs: 1_500 };
			// Count the backend's `stop` per session (reconcile's own stops of leftovers do not pass through here).
			const inner = backend;
			const stops: string[] = [];
			const counted: BrowserBackend = {
				kind: inner.kind,
				describe: () => inner.describe(),
				prepare: (id, locale) => inner.prepare(id, locale),
				filesDir: (id) => inner.filesDir(id),
				launch: (s, id) => inner.launch(s, id),
				stop: (name) => (stops.push(name), inner.stop(name)),
				reconcile: () => inner.reconcile(),
				unavailable: () => inner.unavailable(),
			};
			// The manager's clock moves only below: on the wall clock a slow navigate was itself idle time, and was stopped.
			let now = Date.now();
			const manager = new BrowserManager({ config: c, dataDir, backend: counted, sweepMs: 300, now: () => now });
			expect(await manager.start()).toBe(1);
			expect(ours()).toBe("");
			if (mine !== undefined) expect(docker(["ps", "-q", "--no-trunc", "--filter", `id=${mine}`])).toBe("");
			expect(docker(["ps", "-q", "--no-trunc", "--filter", `id=${theirs}`])).toBe(theirs);
			const { session } = await manager.ensure("5");
			expect((await session.navigate(`${sites.notes}/next`)).error).toBeUndefined();
			await expect(manager.ensure("6")).rejects.toThrow(/already running/);
			now += c.idleMs;
			await waitFor(() => manager.get("5") === undefined, 20_000, "idle stop");
			await waitFor(() => ours() === "", 20_000, "container removed");
			// One `stop` per browser: the idle stop above, and a manual stop.
			expect(stops).toEqual([session.name]);
			const { session: second } = await manager.ensure("6");
			expect(await manager.stop("6")).toBe(true);
			expect(stops).toEqual([session.name, second.name]);
			await manager.close();
			expect(stops).toHaveLength(2);
		} finally {
			docker(["rm", "-f", theirs]);
		}
	});

	it("has a normal network: a server on the Docker host's bridge address, a WebSocket to it and a WebRTC data channel all work", async () => {
		const host = await bridgeAddress();
		const server = createServer((req, res) => res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>lan</title><p>LAN page ${req.url}</p>`));
		const sockets = new WebSocketServer({ server });
		sockets.on("connection", (socket) => socket.on("message", (data) => socket.send(`pong ${data.toString()}`)));
		await new Promise<void>((r) => server.listen(0, host, () => r()));
		const url = `http://${host}:${(server.address() as { port: number }).port}`;
		const dataDir = await tempDir("jeffi-browser-net-");
		const sockDir = await tempDir("br-");
		dirs.push(dataDir, sockDir);
		let backend: BrowserBackend;
		if (mode === "direct") backend = new DirectBackend({ config: config(), run: dockerRunner("docker"), dataDir, socketRoot: async () => sockDir });
		else {
			const gk = await gatekeeper();
			backend = new GatekeeperBackend({ socket: gk.socket, sessionsDir: gk.sessionsDir });
		}
		const manager = new BrowserManager({ config: config(), dataDir, backend, sweepMs: 300 });
		try {
			const { session } = await manager.ensure("8");
			expect((await session.navigate(`${url}/hello`)).title).toBe("lan");
			const evaluate = async (expression: string) => (await session.conn.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, session.tab().sessionId)).result.value as unknown;
			expect(await evaluate("document.body.textContent")).toBe("LAN page /hello");
			// A WebSocket to the same server.
			expect(await evaluate(`new Promise((resolve, reject) => { const ws = new WebSocket("ws://" + location.host + "/"); ws.onopen = () => ws.send("ping"); ws.onmessage = (e) => resolve(e.data); ws.onerror = () => reject(new Error("websocket failed")); setTimeout(() => reject(new Error("websocket timed out")), 10000); })`)).toBe("pong ping");
			// WebRTC: two peers in the page connect over the container's own interface (UDP) and a data channel carries a message.
			expect(
				await evaluate(`new Promise(async (resolve, reject) => {
					setTimeout(() => reject(new Error("webrtc timed out")), 20000);
					const a = new RTCPeerConnection(), b = new RTCPeerConnection();
					a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate);
					b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate);
					b.ondatachannel = (e) => { e.channel.onmessage = (m) => resolve(m.data); };
					const channel = a.createDataChannel("t");
					channel.onopen = () => channel.send("rtc ok");
					await a.setLocalDescription(await a.createOffer());
					await b.setRemoteDescription(a.localDescription);
					await b.setLocalDescription(await b.createAnswer());
					await a.setRemoteDescription(b.localDescription);
				})`),
			).toBe("rtc ok");
			// Two browser containers cannot reach each other (inter-container communication is off on the network).
			expect(docker(["network", "inspect", "jeffi-browser-net", "--format", "{{index .Options \"com.docker.network.bridge.enable_icc\"}} {{.Internal}} {{.EnableIPv6}}"])).toBe("false false false");
		} finally {
			await manager.close();
			sockets.close();
			server.closeAllConnections();
			await new Promise<void>((r) => server.close(() => r()));
		}
	});

	it("a kill -9 of Jeffi takes its browser container with it", async () => {
		const dataDir = await tempDir("jeffi-browser-kill-");
		dirs.push(dataDir);
		const gk = mode === "gatekeeper" ? await gatekeeper() : undefined;
		const args = [join(import.meta.dirname, "fixtures", "browser-child.ts"), dataDir, IMAGE, ...(gk === undefined ? [] : [gk.socket, gk.sessionsDir])];
		const child = spawn(process.execPath, ["--import", "tsx", ...args], { stdio: ["ignore", "pipe", "inherit"] });
		const ready = await new Promise<string>((resolve, reject) => {
			let out = "";
			child.stdout.on("data", (c) => {
				out += c;
				if (out.includes("ready")) resolve(out);
			});
			child.on("exit", (code) => reject(new Error(`child exited ${code}: ${out}`)));
		});
		expect(ready).toContain("ready");
		const filter = ["--filter", gk === undefined ? `label=${LABEL}=${instanceId(dataDir)}` : `label=${GK_LABEL}=${gk.instance}`];
		expect(docker(["ps", "-q", ...filter])).not.toBe("");
		child.kill("SIGKILL");
		await waitFor(() => docker(["ps", "-aq", ...filter]) === "", 30_000, "container gone after kill -9");
	});
});
