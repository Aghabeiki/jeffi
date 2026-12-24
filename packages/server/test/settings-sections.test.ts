/**
 * The generic settings RPC (settings_get / settings_save / settings_view) over the live WebSocket: a round-trip that
 * bumps the revision, a stale revision refused without changing anything, write-only secrets (set / keep / delete, and
 * never the value in a frame, a log or an audit), and Policy validation, floors, reset and audit.
 */
import { join } from "node:path";
import type { ServerFrame, SettingsView } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { createGuard } from "../src/guard/index.ts";
import { policyWithDefaultLabels } from "./policy-labels-fixture.ts";
import { withBrowserToolLabels } from "./policy-labels-fixture.ts";
import { FAKE_WEB_ACCESS_MCP, fauxModels, localHosts, removeDir, TestClient, tempDir, testConfig } from "./helpers.ts";
import { auditFilesText, everywhereAfterRemoval } from "./secret-leaks.ts";

const doc = <T>(view: SettingsView): T => view.values as T;

const BRAVE_KEY = "brave-key-SECRET-0123456789";
const NOTIFY_TOKEN = "notify-token-SECRET-9876543210";

let app: App | undefined;
let dir: string | undefined;
let client: TestClient | undefined;
const logs: string[] = [];

afterEach(async () => {
	client?.close();
	client = undefined;
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
	vi.restoreAllMocks();
});

async function start(): Promise<{ app: App; client: TestClient; dir: string }> {
	dir = await tempDir("jeffi-settings-sections-");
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
		browser: { run: async () => ({ code: 1, stdout: "", stderr: "no docker here" }), deployment: { gatekeeperSocket: join(d, "no-gatekeeper.sock") } },
	});
	await app.runtime.brain.mcp.ready();
	client = await TestClient.connect(app.url);
	await client.next((f) => f.type === "hello");
	return { app: app, client: client, dir: d };
}

async function get(c: TestClient, section: string): Promise<SettingsView> {
	const ack = await c.request({ type: "settings_get", section } as never);
	expect(ack.ok, JSON.stringify(ack)).toBe(true);
	return (ack as unknown as { data: SettingsView }).data;
}

async function save(c: TestClient, frame: Record<string, any>): Promise<{ ok: boolean; view?: SettingsView; error?: string }> {
	const ack = await c.request(frame as never);
	if (!ack.ok) return { ok: false, error: ack.error };
	return { ok: true, view: (ack as unknown as { data: SettingsView }).data };
}

describe("settings_get / settings_save round-trip", () => {
	it("general: defaults, a save that bumps the revision, a broadcast view and a stale revision", async () => {
		const { client: c } = await start();
		const view = await get(c, "general");
		expect(view.section).toBe("general");
		expect(view.revision).toBe(0);
		expect(view.defaults).toEqual(view.values);
		expect(view.values).toMatchObject({ name: "Jeffi", maxTurns: 60 });

		const saved = await save(c, { type: "settings_save", section: "general", revision: 0, values: { ...doc<Record<string, unknown>>(view), name: "lab agent" } });
		expect(saved.ok, saved.error).toBe(true);
		expect(saved.view!.revision).toBe(1);
		expect(saved.view!.values).toMatchObject({ name: "lab agent" });
		const pushed = await c.next<Extract<ServerFrame, { type: "settings_view" }>>((f) => f.type === "settings_view" && f.view.section === "general" && f.view.revision === 1);
		expect(pushed.view.values).toMatchObject({ name: "lab agent" });
		expect(await auditFilesText(dir!, "owner saved General settings (name)")).toContain("owner saved General settings (name)");

		const stale = await save(c, { type: "settings_save", section: "general", revision: 0, values: { ...doc<Record<string, unknown>>(view), name: "old screen" } });
		expect(stale.ok).toBe(false);
		const after = await get(c, "general");
		expect(after.revision).toBe(1);
		expect(after.values).toMatchObject({ name: "lab agent" });
	});

	it("browser: values, meta and defaults", async () => {
		const { client: c } = await start();
		const view = await get(c, "browser");
		expect(view.meta).toMatchObject({ backend: "direct", caps: { source: "gatekeeper-defaults" } });
		expect(view.defaults).toMatchObject({ enabled: false });
		const saved = await save(c, { type: "settings_save", section: "browser", revision: 0, values: { ...doc<Record<string, unknown>>(view), enabled: true } });
		expect(saved.ok, saved.error).toBe(true);
		expect(saved.view!.values).toMatchObject({ enabled: true });
		expect(saved.view!.values).not.toHaveProperty("allowInternal");
		const bad = await save(c, { type: "settings_save", section: "browser", revision: saved.view!.revision, values: { ...doc<Record<string, unknown>>(saved.view!), maxSessions: 99_999 } });
		expect(bad.ok).toBe(false);
	});

	it("refuses an unknown section", async () => {
		const { client: c } = await start();
		const ack = await c.request({ type: "settings_get", section: "nope" } as never);
		expect(ack).toMatchObject({ ok: false, error: expect.stringContaining("unknown settings section") });
	});
});

describe("write-only secrets", () => {
	it("search: brave without a key stays inactive; a key is set, kept when omitted and deleted with null", async () => {
		const { app: a, client: c } = await start();
		const view = await get(c, "search");
		expect(view.secrets).toMatchObject({ brave: { set: false }, tavily: { set: false } });

		const unkeyed = await save(c, { type: "settings_save", section: "search", revision: 0, values: { provider: "brave" } });
		expect(unkeyed.ok, unkeyed.error).toBe(true);
		expect(unkeyed.view!.meta).toMatchObject({ active: false, problem: "Brave needs an API key" });

		const saved = await save(c, { type: "settings_save", section: "search", revision: 1, values: { provider: "brave" }, secrets: { brave: BRAVE_KEY } });
		expect(saved.ok, saved.error).toBe(true);
		expect(saved.view!.secrets).toMatchObject({ brave: { set: true, last4: BRAVE_KEY.slice(-4) } });
		expect(saved.view!.meta).toMatchObject({ active: true, status: "ready", keysSet: ["brave"] });
		// No frame carries the value back.
		expect(JSON.stringify(c.frames)).not.toContain(BRAVE_KEY);

		// Omitted on a later save: kept.
		const kept = await save(c, { type: "settings_save", section: "search", revision: 2, values: { provider: "brave", fetchTimeoutSeconds: 45 } });
		expect(kept.ok, kept.error).toBe(true);
		expect(kept.view!.secrets).toMatchObject({ brave: { set: true, last4: BRAVE_KEY.slice(-4) } });
		expect(await get(c, "search")).toMatchObject({ secrets: { brave: { set: true } } });

		// A weak key is refused.
		const weak = await save(c, { type: "settings_save", section: "search", revision: 3, values: { provider: "brave" }, secrets: { brave: "short" } });
		expect(weak).toMatchObject({ ok: false, error: expect.stringContaining("8 to 4096 characters") });

		// null deletes it.
		const removed = await save(c, { type: "settings_save", section: "search", revision: 3, values: { provider: "off" }, secrets: { brave: null } });
		expect(removed.ok, removed.error).toBe(true);
		expect(removed.view!.secrets).toMatchObject({ brave: { set: false } });
		expect(await everywhereAfterRemoval(dir!, a.runtime.settings.db)).not.toContain(BRAVE_KEY);
		expect(logs.join("\n")).not.toContain(BRAVE_KEY);
	});

	it("notify: a token is set, kept and deleted the same way", async () => {
		const { app: a, client: c } = await start();
		const view = await get(c, "notify");
		expect(view.secrets).toEqual({ token: { set: false } });
		const saved = await save(c, { type: "settings_save", section: "notify", revision: 0, values: view.values, secrets: { token: NOTIFY_TOKEN } });
		expect(saved.ok, saved.error).toBe(true);
		expect(saved.view!.secrets).toEqual({ token: { set: true, last4: NOTIFY_TOKEN.slice(-4) } });
		expect(JSON.stringify(c.frames)).not.toContain(NOTIFY_TOKEN);
		const kept = await save(c, { type: "settings_save", section: "notify", revision: 1, values: { ...doc<Record<string, unknown>>(view), heartbeatIntervalSeconds: 90 } });
		expect(kept.ok, kept.error).toBe(true);
		expect(kept.view!.secrets).toEqual({ token: { set: true, last4: NOTIFY_TOKEN.slice(-4) } });
		const removed = await save(c, { type: "settings_save", section: "notify", revision: 2, values: { ...doc<Record<string, unknown>>(view), heartbeatIntervalSeconds: 90 }, secrets: { token: null } });
		expect(removed.ok, removed.error).toBe(true);
		expect(removed.view!.secrets).toEqual({ token: { set: false } });
		expect(await everywhereAfterRemoval(dir!, a.runtime.settings.db)).not.toContain(NOTIFY_TOKEN);
	});

	it("rejects an unknown secret key and a bad revision", async () => {
		const { client: c } = await start();
		expect(await save(c, { type: "settings_save", section: "notify", revision: 0, values: {}, secrets: { nope: "abcdefgh" } })).toMatchObject({ ok: false, error: expect.stringContaining("unknown secret") });
		expect(await save(c, { type: "settings_save", section: "general", revision: -1, values: {} })).toMatchObject({ ok: false });
		expect(await save(c, { type: "settings_save", section: "general", revision: 1.5, values: {} })).toMatchObject({ ok: false });
	});
});

describe("policy", () => {
	it("validates, enforces the MCP floor, resets to defaults and audits", async () => {
		const { client: c } = await start();
		const view = await get(c, "policy");
		expect(view.meta).toMatchObject({ locked: { tools: expect.any(Array), paths: expect.any(Array) }, limits: expect.objectContaining({ maxRules: expect.any(Number) }) });
		expect(Array.isArray((view.meta as Record<string, unknown>).mcpTools)).toBe(true);

		const policy = doc<{ interactive: { read: Record<string, string> }; grants: Record<string, unknown> }>(view);
		const bad = await save(c, { type: "settings_save", section: "policy", revision: 0, values: { ...policy, interactive: { ...policy.interactive, read: { ...policy.interactive.read, lab: "write" } } } });
		expect(bad.ok).toBe(false);

		const saved = await save(c, { type: "settings_save", section: "policy", revision: 0, values: { ...policy, grants: { ...policy.grants, minutes: 1 } } });
		expect(saved.ok, saved.error).toBe(true);
		expect(saved.view!.revision).toBe(1);

		const reset = await save(c, { type: "settings_save", section: "policy", revision: 1, reset: true });
		expect(reset.ok, reset.error).toBe(true);
		expect(reset.view!.values).toEqual(view.values);
		expect(await auditFilesText(dir!, "owner reset Policy settings to the defaults (")).toContain("owner reset Policy settings to the defaults (");

		// No section supports reset silently: a section without defaults says so.
		const noReset = await save(c, { type: "settings_save", section: "notify", revision: 0, reset: true });
		expect(noReset).toMatchObject({ ok: false, error: expect.stringContaining("does not support reset") });
	});
});