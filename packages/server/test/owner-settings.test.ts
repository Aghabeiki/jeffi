/**
 * Settings → General, Web search, Browser and Notifications through the real app over the generic settings RPC
 * (`settings_get` / `settings_save` / `settings_view`): validation, a stale revision refused, live apply (no restart),
 * and no secret in a frame, a log or the audit.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { BrowserValues, GeneralValues, NotifyValues, ServerFrame, SettingsView } from "@jeffi/shared/protocol";
import { AgentDoc } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { createGuard } from "../src/guard/index.ts";
import { policyWithDefaultLabels } from "./policy-labels-fixture.ts";
import { withBrowserToolLabels } from "./policy-labels-fixture.ts";
import { FAKE_WEB_ACCESS_MCP, fauxModels, localHosts, removeDir, TestClient, tempDir, testConfig, waitFor } from "./helpers.ts";
import { auditFilesText, everywhereButSecrets } from "./secret-leaks.ts";

const BRAVE_KEY = "brave-key-SECRET-0123456789";
const NOTIFY_TOKEN = "notify-token-SECRET-9876543210";

let app: App | undefined;
let dir: string | undefined;
let client: TestClient | undefined;
const servers: Server[] = [];
afterEach(async () => {
	client?.close();
	client = undefined;
	await app?.close();
	app = undefined;
	for (const s of servers.splice(0)) s.close();
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
	vi.restoreAllMocks();
});

const logs: string[] = [];

async function start(): Promise<{ app: App; client: TestClient; dir: string }> {
	dir = await tempDir("jeffi-owner-settings-");
	logs.length = 0;
	for (const method of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
	const d = dir;
	const guard = createGuard({ auditDir: join(d, "audit"), dataDir: d, policy: withBrowserToolLabels(policyWithDefaultLabels(undefined)) });
	app = await startApp({
		config: testConfig(d, []),
		guard,
		port: 0,
		bind: "127.0.0.1",
		modelSetup: fauxModels().setup,
		envFactory: localHosts(d),
		webDist: join(d, "no-web"),
		brain: { webAccessBin: FAKE_WEB_ACCESS_MCP },
		onReport: () => undefined,
		notify: { coalesceMs: 5, pushTransport: async () => ({ statusCode: 201 }) },
		// No Docker in these tests: a browser that is on can start nothing.
		browser: { run: async () => ({ code: 1, stdout: "", stderr: "no docker here" }), deployment: { gatekeeperSocket: join(d, "no-gatekeeper.sock") } },
	});
	await app.runtime.brain.mcp.ready();
	client = await TestClient.connect(app.url);
	await client.next((f) => f.type === "hello");
	return { app, client, dir: d };
}

const toolNames = (a: App) => a.runtime.registry.snapshot().tools().map((t) => t.tool.name);

async function settingsView<T = unknown>(c: TestClient, section: string): Promise<T> {
	const ack = await c.request({ type: "settings_get", section } as never);
	expect(ack.ok, JSON.stringify(ack)).toBe(true);
	return (ack as unknown as { data: T }).data;
}

function filesText(root: string, skip: (path: string) => boolean): string {
	let out = "";
	for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath, entry.name);
		if (skip(path)) continue;
		try {
			if (statSync(path).size < 5_000_000) out += readFileSync(path).toString("latin1");
		} catch {
			/* vanished */
		}
	}
	return out;
}

describe("Settings → General", () => {
	it("has defaults, refuses bad values and a stale screen, and applies live", async () => {
		const { app: a, client: c } = await start();
		const view = await settingsView<{ revision: number; values: GeneralValues; defaults: GeneralValues }>(c, "general");
		expect(view.revision).toBe(0);
		expect(view.values).toEqual({ name: "Jeffi", maxTurns: 60, approvalTimeoutMinutes: 30, subagentsMaxConcurrent: 3, compactIdle: true, compactIdlePercent: 40, compactIdleMinutes: 65 });
		const health = async () => ((await (await fetch(`${a.url}/api/health`)).json()) as { name: string }).name;
		expect(await health()).toBe("Jeffi");

		for (const bad of [{ name: "" }, { maxTurns: 0 }, { approvalTimeoutMinutes: 100_000 }, { subagentsMaxConcurrent: 40 }]) {
			const ack = await c.request({ type: "settings_save", section: "general", revision: 0, values: { ...view.values, ...bad } });
			expect(ack.ok, JSON.stringify(bad)).toBe(false);
		}
		const root = a.runtime.rootId;
		expect((await a.runtime.harness.snapshot(AgentDoc, root, BACKGROUND_CONTEXT))?.maxTurns).toBe(60);

		const saved = await c.request({ type: "settings_save", section: "general", revision: 0, values: { ...view.values, name: "lab agent", maxTurns: 7 } });
		expect(saved.ok).toBe(true);
		expect(await health()).toBe("lab agent");
		// The open Main chat follows the new step limit, a new chat starts with it; no restart.
		await waitFor(async () => (await a.runtime.harness.snapshot(AgentDoc, root, BACKGROUND_CONTEXT))?.maxTurns === 7, 5000, "Main follows the step limit");
		const fresh = await a.runtime.createConversation({ kind: "chat" });
		expect((await a.runtime.harness.snapshot(AgentDoc, fresh.id, BACKGROUND_CONTEXT))?.maxTurns).toBe(7);
		const pushed = await c.next<Extract<ServerFrame, { type: "settings_view" }>>((f) => f.type === "settings_view" && f.view.section === "general" && f.view.revision === 1);
		expect((pushed.view.values as unknown as GeneralValues).name).toBe("lab agent");

		const stale = await c.request({ type: "settings_save", section: "general", revision: 0, values: view.values } as never);
		expect(stale).toMatchObject({ ok: false, error: expect.stringMatching(/^stale:/) });
		// Audited by field name, never values.
		const trail = await auditFilesText(a.runtime.config.dataDir, "owner saved General settings (maxTurns, name)");
		expect(trail).toContain("owner saved General settings (maxTurns, name)");
		expect(trail).not.toContain("lab agent");
	});
});

describe("Settings → Web search", () => {
	it("always offers fetch_content, offers web_search only while a provider is ready, and never shows or leaks the key", async () => {
		const { app: a, client: c, dir: d } = await start();
		expect(toolNames(a)).toContain("mcp__web_access__fetch_content");
		expect(toolNames(a)).not.toContain("mcp__web_access__web_search");
		const view = await settingsView<{ revision: number; values: { provider: string }; secrets?: Record<string, { set: boolean }>; meta?: { active: boolean; status: string } }>(c, "search");
		expect(view).toMatchObject({ values: { provider: "off" }, secrets: { brave: { set: false }, tavily: { set: false } }, meta: { active: false, status: "off" } });

		expect((await c.request({ type: "settings_save", section: "search", revision: 0, values: { provider: "searxng", url: "ftp://x" } })).ok).toBe(false);
		expect((await c.request({ type: "settings_save", section: "search", revision: 0, values: { provider: "searxng" } })).ok).toBe(false);
		expect(await c.request({ type: "settings_save", section: "search", revision: 0, values: { provider: "brave" }, secrets: { brave: "short" } })).toMatchObject({ ok: false });
		expect(toolNames(a)).not.toContain("mcp__web_access__web_search");

		// Saving a keyed provider without a key is allowed so the owner can add the key later, and search stays off.
		const unkeyed = await c.request({ type: "settings_save", section: "search", revision: 0, values: { provider: "brave" } });
		expect(unkeyed).toMatchObject({ ok: true, data: { meta: { active: false, problem: "Brave needs an API key", status: "off" } } });
		expect(toolNames(a)).not.toContain("mcp__web_access__web_search");
		expect(toolNames(a)).toContain("mcp__web_access__fetch_content");

		expect((await c.request({ type: "settings_save", section: "search", revision: 1, values: { provider: "searxng", url: "http://searx.lan:8080" } })).ok).toBe(true);
		expect(toolNames(a)).toContain("mcp__web_access__web_search");
		const brave = await c.request({ type: "settings_save", section: "search", revision: 2, values: { provider: "brave" }, secrets: { brave: BRAVE_KEY } });
		expect(brave.ok).toBe(true);
		expect(brave).toMatchObject({ data: { secrets: { brave: { set: true, last4: "6789" } }, meta: { active: true, status: "ready", keysSet: ["brave"] } } });
		expect(toolNames(a)).toContain("mcp__web_access__web_search");
		expect(a.runtime.settings.secrets.get("search/brave")).toBe(BRAVE_KEY);

		// Switching provider keeps the key; removing it with Brave selected turns web_search off while fetch_content stays.
		expect((await c.request({ type: "settings_save", section: "search", revision: 3, values: { provider: "brave" }, secrets: { brave: null } })).ok).toBe(true);
		expect(toolNames(a)).not.toContain("mcp__web_access__web_search");
		expect(toolNames(a)).toContain("mcp__web_access__fetch_content");
		expect((await c.request({ type: "settings_save", section: "search", revision: 4, values: { provider: "brave" }, secrets: { brave: BRAVE_KEY } })).ok).toBe(true);
		expect((await c.request({ type: "settings_save", section: "search", revision: 5, values: { provider: "off" } })).ok).toBe(true);
		expect(toolNames(a)).not.toContain("mcp__web_access__web_search");

		// The key is in the secret store (by design) and nowhere else: no web-search.json, frame, log, audit row or audit file.
		expect(JSON.stringify(c.frames)).not.toContain(BRAVE_KEY);
		expect(logs.join("\n")).not.toContain(BRAVE_KEY);
		expect(await everywhereButSecrets(d, a.runtime.settings.db)).not.toContain(BRAVE_KEY);
		expect(filesText(d, (p) => /jeffi\.sqlite/.test(p))).not.toContain(BRAVE_KEY);
		expect(a.runtime.guard.redact(`curl -H x:${BRAVE_KEY}`)).not.toContain(BRAVE_KEY);
	});
});

describe("Settings → Browser", () => {
	it("is off by default, caps its limits, and turns the browser tool on and off live", async () => {
		const { app: a, client: c } = await start();
		expect(toolNames(a)).not.toContain("browser");
		const view = await settingsView<SettingsView<BrowserValues>>(c, "browser");
		expect(view).toMatchObject({ revision: 0, values: { enabled: false, maxSessions: 2, idleMinutes: 10, maxLifetimeMinutes: 120, allowUnattended: false, downloadMaxMB: 50 } });
		expect(view.meta).toMatchObject({ caps: { maxSessions: 2, maxLifetimeMinutes: 120 }, backend: "direct" });
		const base: BrowserValues = { ...view.values, enabled: true };

		for (const bad of [{ maxSessions: 3 }, { maxSessions: 0 }, { maxLifetimeMinutes: 121 }, { idleMinutes: 0 }, { viewport: { width: 5, height: 5 } }, { downloadMaxMB: 0 }]) {
			const ack = await c.request({ type: "settings_save", section: "browser", revision: 0, values: { ...base, ...bad } });
			expect(ack.ok, JSON.stringify(bad)).toBe(false);
		}
		expect(toolNames(a)).not.toContain("browser");

		const ack = await c.request({ type: "settings_save", section: "browser", revision: 0, values: { ...base, maxSessions: 1, idleMinutes: 3, allowUnattended: true, downloadMaxMB: 5 } });
		expect(ack).toMatchObject({ ok: true, data: { values: { enabled: true } } });
		expect((ack as { data: { values: object } }).data.values).not.toHaveProperty("allowInternal");
		expect(toolNames(a)).toContain("browser");
		const cfg = a.runtime.browser.config;
		expect(cfg).toMatchObject({ maxSessions: 1, idleMs: 3 * 60_000, allowUnattended: true, downloadMaxBytes: 5 * 1024 * 1024 });
		expect(JSON.stringify(a.runtime.registry.snapshot().tools().find((t) => t.tool.name === "browser")?.tool)).toContain("normal network");

		// Off again: the tool goes, the limits stay as saved.
		expect((await c.request({ type: "settings_save", section: "browser", revision: 1, values: { ...base, enabled: false } })).ok).toBe(true);
		expect(toolNames(a)).not.toContain("browser");
		expect(await auditFilesText(a.runtime.config.dataDir, "owner saved Browser settings (")).toContain("owner saved Browser settings (");
	});
});

describe("Settings → Notifications", () => {
	function sink(): Promise<{ server: Server; url: string; hits: { url: string; auth?: string; body: string }[] }> {
		return new Promise((resolve) => {
			const hits: { url: string; auth?: string; body: string }[] = [];
			const server = createServer((req: IncomingMessage, res) => {
				let body = "";
				req.on("data", (c) => (body += c));
				req.on("end", () => {
					hits.push({ url: req.url ?? "", ...(req.headers.authorization === undefined ? {} : { auth: req.headers.authorization }), body });
					res.end("ok");
				});
			});
			servers.push(server);
			server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits }));
		});
	}

	it("sends to the saved URL with the saved token, follows changes live, pings the heartbeat, and never shows the token", async () => {
		const { app: a, client: c, dir: d } = await start();
		const one = await sink();
		const two = await sink();
		const beat = await sink();
		const view = await settingsView<{ revision: number; values: NotifyValues; secrets?: Record<string, { set: boolean }>; meta?: { pushDevices: number } }>(c, "notify");
		expect(view).toMatchObject({ revision: 0, values: { outboundFormat: "json", heartbeatIntervalSeconds: 60 }, secrets: { token: { set: false } }, meta: { pushDevices: 0 } });

		for (const bad of [{ outboundUrl: "ftp://x" }, { heartbeatUrl: "nope" }, { heartbeatIntervalSeconds: 1 }, { outboundFormat: "xml" }]) {
			const ack = await c.request({ type: "settings_save", section: "notify", revision: 0, values: { ...view.values, ...bad } as unknown as NotifyValues } as never);
			// An unknown format falls back to json; the rest are refused.
			if ("outboundFormat" in bad) expect(ack.ok).toBe(true);
			else expect(ack.ok, JSON.stringify(bad)).toBe(false);
		}
		const revision = (await settingsView<{ revision: number }>(c, "notify")).revision;
		expect((await c.request({ type: "settings_save", section: "notify", revision, values: { ...view.values, outboundUrl: `${one.url}/a` }, secrets: { token: "short" } })).ok).toBe(false);

		const notify = async (title: string) => {
			a.notify.notifier.notify({ category: "vault", title, body: "body", conversationId: undefined });
			await a.notify.notifier.flush();
		};
		await notify("before");
		expect(one.hits).toHaveLength(0);

		const saved = await c.request({ type: "settings_save", section: "notify", revision, values: { ...view.values, outboundUrl: `${one.url}/a`, outboundFormat: "ntfy" }, secrets: { token: NOTIFY_TOKEN } });
		expect(saved).toMatchObject({ ok: true, data: { secrets: { token: { set: true, last4: "3210" } } } });
		await notify("first");
		await waitFor(() => one.hits.length === 1, 5000, "first notification");
		expect(one.hits[0]).toMatchObject({ url: "/a", auth: `Bearer ${NOTIFY_TOKEN}`, body: "body" });

		// A new URL applies to the next notification, and so does removing the token.
		const rev2 = (saved as unknown as { data: { revision: number } }).data.revision;
		const moved = await c.request({ type: "settings_save", section: "notify", revision: rev2, values: { ...view.values, outboundUrl: `${two.url}/b`, heartbeatUrl: `${beat.url}/ping`, heartbeatIntervalSeconds: 5 }, secrets: { token: null } });
		expect(moved.ok).toBe(true);
		await a.notify.notifier.flush();
		await notify("second");
		await waitFor(() => two.hits.length === 1, 5000, "second notification");
		expect(two.hits[0]!.auth).toBeUndefined();
		expect(one.hits).toHaveLength(1);
		// The dead-man's switch pings its new URL without a restart.
		await waitFor(() => beat.hits.length >= 1, 5000, "heartbeat");
		expect(beat.hits[0]!.url).toBe("/ping");

		expect(JSON.stringify(c.frames)).not.toContain(NOTIFY_TOKEN);
		expect(logs.join("\n")).not.toContain(NOTIFY_TOKEN);
		expect(await everywhereButSecrets(d, a.runtime.settings.db)).not.toContain(NOTIFY_TOKEN);
		expect(filesText(d, (p) => /jeffi\.sqlite/.test(p))).not.toContain(NOTIFY_TOKEN);
	});
});