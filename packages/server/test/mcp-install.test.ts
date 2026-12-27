/**
 * Local MCP servers end to end, without the daemon: the environment a spawned server sees (no Supervisor token), and installing a
 * server from a source through `mcp_save` (npm stubbed, the installed program is a real MCP server that really runs).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { McpServerFrame, McpServerView, McpTestResult } from "@jeffi/shared/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadGuard } from "../src/config/guard.ts";
import { handleMcpFrame, mcpView } from "../src/mcp/api.ts";
import { mcpCacheDir } from "../src/mcp/child-env.ts";
import type { McpServerSpec } from "../src/mcp/config.ts";
import type { CommandRunner } from "../src/mcp/fetch.ts";
import { McpManager } from "../src/mcp/manager.ts";
import { McpUiStore } from "../src/mcp/ui-store.ts";
import { SettingsStore } from "../src/store/settings.ts";
import type { AgentRuntime } from "../src/harness/runtime.ts";
import { testConfig, waitFor } from "./helpers.ts";

/** A tiny MCP server over stdio. It writes the environment it was started with to $DUMP_TO. Reads process.env.ACME_API_KEY (for the env scan). */
const SERVER = `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.env.DUMP_TO) writeFileSync(process.env.DUMP_TO, JSON.stringify({ env: process.env, cwd: process.cwd() }));
const key = process.env.ACME_API_KEY;
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) return;
	if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "acme", version: "1.0.0" } } });
	if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object", properties: {} } }] } });
	if (method === "tools/call") return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "key " + (key ? "set" : "missing") }] } });
	send({ jsonrpc: "2.0", id, result: {} });
});
`;

let dir: string;
let settings: SettingsStore;
let mcp: McpManager | undefined;
const touched: Record<string, string | undefined> = {};
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jeffi-mcp-install-"));
});
afterEach(async () => {
	await mcp?.close();
	mcp = undefined;
	settings?.close();
	for (const [key, value] of Object.entries(touched)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(dir, { recursive: true, force: true });
	for (const slot of ["acme", "envcheck", "renamed", "web_access"]) {
		rmSync(mcpCacheDir(slot), { recursive: true, force: true });
	}
});

const setEnv = (key: string, value: string) => {
	if (!(key in touched)) touched[key] = process.env[key];
	process.env[key] = value;
};

const registry = { install() {}, uninstall() {} } as never;
const guard = { audit() {}, redact: (s: string) => s, evaluate: () => ({ rule: "tool.unknown", class: "unknown" }) };

/** The manager and store of an install of `dir` (a restart builds them again from the same settings). */
function boot(installRun?: CommandRunner, installGitMirror?: (url: string) => string) {
	settings = SettingsStore.open(dir);
	const store = new McpUiStore(settings);
	mcp = new McpManager({ redact: (text) => text, config: { toolSearchAbove: 0, servers: [] }, registry, uiServers: store.servers().map((s) => store.spec(s)), baseToolCount: () => 0, dataDir: dir, ...(installRun ? { installRun } : {}), ...(installGitMirror ? { installGitMirror } : {}), backoff: { baseMs: 20, maxMs: 40 } });
	mcp.start();
	const runtime = { brain: { mcp, mcpUi: store }, guard, settings } as unknown as AgentRuntime;
	const sent: McpServerFrame[] = [];
	const frame = (f: Parameters<typeof handleMcpFrame>[1]) => handleMcpFrame(runtime, f, (x) => sent.push(x));
	const servers = async () => (await mcpView(runtime)).servers as McpServerView[];
	return { store, runtime, frame, sent, servers };
}

/** A stand-in for `npm install`: leaves what the real one would, with the test server as the package's bin. */
function fakeNpm() {
	const calls: string[][] = [];
	const run: CommandRunner = async (_command, args, { cwd }) => {
		calls.push([...args]);
		const pkg = join(cwd, "node_modules", "acme-mcp");
		mkdirSync(pkg, { recursive: true });
		writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "acme-mcp", version: "1.4.0", bin: { "acme-mcp": "cli.mjs" } }));
		writeFileSync(join(pkg, "cli.mjs"), SERVER);
	};
	return { run, calls };
}

describe("the environment of a local MCP server", () => {
	it("never carries the daemon's credentials: an allowlist, a private HOME, the server's own values", async () => {
		setEnv("SUPERVISOR_TOKEN", "supervisor-token-value");
		setEnv("JEFFI_SESSION_SECRET", "jeffi-value");
		setEnv("AGENT_DATA", "/data");
		setEnv("LANG", "C.UTF-8");
		const script = join(dir, "dump.mjs");
		writeFileSync(script, SERVER);
		const dump = join(dir, "env.json");
		const spec: McpServerSpec = { name: "envcheck", kind: "stdio", enabled: true, config: { command: process.execPath, args: [script], env: { DUMP_TO: dump, OWN_VALUE: "mine" } } as never };
		settings = SettingsStore.open(dir);
		mcp = new McpManager({ redact: (text) => text, config: { toolSearchAbove: 0, servers: [spec] }, registry, baseToolCount: () => 0, dataDir: dir });
		mcp.start();
		await mcp.ready();
		expect(mcp.list()[0]).toMatchObject({ status: "connected", tools: 1 });
		const seen = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
		const home = join(dir, "mcp", "config", "envcheck");
		expect(seen.env).toMatchObject({ PATH: process.env.PATH, LANG: "C.UTF-8", OWN_VALUE: "mine", HOME: home, PI_CODING_AGENT_DIR: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: mcpCacheDir("envcheck") });
		expect(Object.keys(seen.env).filter((k) => /SUPERVISOR|JEFFI|AGENT_DATA|HA_|TOKEN/.test(k))).toEqual([]);
		expect(JSON.stringify(seen)).not.toMatch(/supervisor-token-value|jeffi-value/);
		expect(statSync(home).mode & 0o777).toBe(0o700);
	});

	it("a built-in server is restarted by every rewrite, even with an unchanged spec", async () => {
		const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-test-server.mjs");
		const installed = new Map<string, { tools: { name: string; execute: (args: unknown, api: unknown, context: unknown) => Promise<{ output: { text: string }[] }> }[] }>();
		const capture = { install: (e: { name: string }) => installed.set(e.name, e as never), uninstall() {} } as never;
		const spec: McpServerSpec = { name: "web_access", kind: "stdio", enabled: true, eager: true, config: { command: process.execPath, args: [fixture] } as never };
		mcp = new McpManager({ redact: (text) => text, config: { toolSearchAbove: 0, servers: [] }, registry: capture, baseToolCount: () => 0, dataDir: dir });
		mcp.start();
		const pid = async () => {
			await mcp!.ready();
			const echo = installed.get("mcp:web_access")!.tools.find((t) => t.name === "mcp__web_access__echo")!;
			return /pid (\d+)/.exec((await echo.execute({ text: "x" }, {}, {})).output[0]!.text)![1];
		};
		await mcp.upsertBuiltin(spec);
		const first = await pid();
		await mcp.upsertBuiltin(spec);
		const second = await pid();
		expect(first).toMatch(/^\d+$/);
		expect(second).not.toBe(first);
		expect(mcp.list()).toEqual([]);
	}, 20_000);

	it("the guard keeps the agent out of the config directories (read) and the installed programs (write)", async () => {
		const guardLoaded = await loadGuard(testConfig(dir, [{ name: "self", host: "127.0.0.1", tier: "lab", tags: [] }]));
		const host = { name: "self", tier: "lab" as const, tags: [] };
		const verdict = (tool: string, path: string) => guardLoaded.evaluate({ tool, arguments: { host: "self", path, content: "x" } as never, host, origin: "interactive", conversationId: "1", callId: "c" });
		expect(verdict("read", join(dir, "mcp", "config", "web_access", "web-search.json"))).toMatchObject({ action: "ask", class: "unknown" });
		expect(verdict("write", join(dir, "mcp", "installed", "acme", "cli.mjs"))).toMatchObject({ action: "ask" });
		expect(verdict("write", join(dir, "mcp", "config", "acme", "x"))).toMatchObject({ action: "ask" });
	});
});

describe("installing a server from a source", () => {
	const draft = { name: "acme", transport: "stdio" as const, source: { source: "npm:acme-mcp@1.4.0" }, env: { ACME_API_KEY: "key-123", DUMP_TO: "" } };

	it("saves through mcp_save: installs, starts the real program in its own HOME, offers env variables, removes it all on remove", async () => {
		const npm = fakeNpm();
		const { frame, servers, store } = boot(npm.run);
		const dump = join(dir, "acme-env.json");
		await frame({ type: "mcp_save", draft: { ...draft, env: { ...draft.env, DUMP_TO: dump } } });
		expect(npm.calls).toHaveLength(1);
		expect(npm.calls[0]).toEqual(["install", "--ignore-scripts", "--omit=dev", "--omit=peer", "--legacy-peer-deps", "--no-audit", "--no-fund", "--", "acme-mcp@1.4.0"]);
		await waitFor(async () => (await servers())[0]?.status === "connected" || undefined, 10_000, "the installed server to connect");
		const view = (await servers())[0]!;
		expect(view).toMatchObject({ name: "acme", origin: "ui", transport: "stdio", source: { source: "npm:acme-mcp@1.4.0" }, installed: { source: "npm:acme-mcp@1.4.0", version: "1.4.0", bin: "acme-mcp", suggestedEnv: ["ACME_API_KEY", "DUMP_TO"] }, env: [{ name: "ACME_API_KEY", set: true }, { name: "DUMP_TO", set: true }] });
		expect(view.installPhase).toBeUndefined();
		expect(view.notInstalled).toBeUndefined();
		const installed = join(dir, "mcp", "installed", "acme");
		expect(JSON.stringify(view)).not.toContain("key-123");
		expect(store.get("acme")).toMatchObject({ command: "node", args: [join(installed, "node_modules", "acme-mcp", "cli.mjs")] });
		const seen = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
		expect(seen.env).toMatchObject({ HOME: join(dir, "mcp", "config", "acme"), ACME_API_KEY: "key-123" });
		expect(existsSync(join(dir, "mcp", "config", "acme"))).toBe(true);

		await frame({ type: "mcp_remove", name: "acme" });
		expect(existsSync(installed)).toBe(false);
		expect(existsSync(join(dir, "mcp", "config", "acme"))).toBe(false);
		expect((await servers())).toEqual([]);
	}, 20_000);

	it("installs a real local server from a git repository through the shared fetcher (real git and npm, no network)", async () => {
		const repo = join(dir, "local-mcp");
		mkdirSync(repo);
		writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "local-mcp", version: "0.3.0", type: "module", bin: { "local-mcp": "cli.mjs" } }));
		writeFileSync(join(repo, "cli.mjs"), SERVER);
		const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: repo, stdio: "ignore" });
		git("init", "-q");
		git("add", ".");
		git("commit", "-q", "-m", "init");
		const mirror = (url: string) => (url === "https://github.com/acme/local-mcp" ? pathToFileURL(repo).href : url);
		const { frame, servers } = boot(undefined, mirror);
		await frame({ type: "mcp_save", draft: { name: "acme", transport: "stdio", source: { source: "git:github.com/acme/local-mcp" }, env: {} } });
		await waitFor(async () => (await servers())[0]?.status === "connected" || undefined, 20_000, "the installed server to connect");
		expect((await servers())[0]).toMatchObject({ name: "acme", installed: { source: "git:github.com/acme/local-mcp", version: "0.3.0", bin: "local-mcp" }, tools: [{ name: "echo" }] });
		expect(existsSync(join(dir, "mcp", "installed", "acme", "src", "cli.mjs"))).toBe(true);
		expect(existsSync(join(dir, "mcp", "installed", "acme", "src", ".git"))).toBe(false);
		expect(existsSync(join(dir, "mcp", "staging")) ? readdirSync(join(dir, "mcp", "staging")) : []).toEqual([]);
	}, 60_000);

	it("tests a new source by installing it, and the save that follows does not install it twice", async () => {
		const npm = fakeNpm();
		const { frame } = boot(npm.run);
		const tested = (await frame({ type: "mcp_test", draft })) as unknown as McpTestResult;
		expect(tested).toMatchObject({ ok: true, serverName: "acme", tools: [{ name: "echo" }] });
		await frame({ type: "mcp_save", draft });
		expect(npm.calls).toHaveLength(1);
		// Once saved, a changed source cannot be tested without saving it: that would reinstall under the running server.
		const changed = (await frame({ type: "mcp_test", draft: { ...draft, previousName: "acme", source: { source: "npm:acme-mcp@2.0.0" } } })) as unknown as McpTestResult;
		expect(changed).toMatchObject({ ok: false, error: expect.stringMatching(/save it/) });
		expect(npm.calls).toHaveLength(1);
	}, 20_000);

	it("shows the install's phase while it runs, also as a row of its own for a first install", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const npm = fakeNpm();
		const { frame, servers, sent } = boot(async (command, args, options) => {
			await gate;
			await npm.run(command, args, options);
		});
		const saving = frame({ type: "mcp_save", draft });
		await waitFor(async () => (await servers()).find((s) => s.name === "acme")?.installPhase === "installing" || undefined, 5_000, "the installing phase");
		expect((await servers()).find((s) => s.name === "acme")).toMatchObject({ enabled: false, installPhase: "installing", status: "connecting" });
		release();
		await saving;
		await waitFor(async () => (await servers())[0]?.status === "connected" || undefined, 10_000, "connected");
		expect((await servers())[0]!.installPhase).toBeUndefined();
		expect(sent.length).toBeGreaterThan(0);
	}, 20_000);

	it("reinstalls on request, keeps the working install when an update fails, and moves a rename to its own install", async () => {
		const npm = fakeNpm();
		let failing = false;
		const { frame, servers } = boot(async (command, args, options) => {
			if (failing) throw new Error("npm install failed: network is down");
			await npm.run(command, args, options);
		});
		await frame({ type: "mcp_save", draft });
		await waitFor(async () => (await servers())[0]?.status === "connected" || undefined, 10_000, "connected");
		await frame({ type: "mcp_save", draft: { ...draft, previousName: "acme", trust: "readonly-hints" } });
		expect(npm.calls).toHaveLength(1); // same source: nothing to install
		await frame({ type: "mcp_save", draft: { ...draft, previousName: "acme", reinstall: true } });
		expect(npm.calls).toHaveLength(2);
		failing = true;
		await expect(frame({ type: "mcp_save", draft: { ...draft, previousName: "acme", reinstall: true } })).rejects.toThrow(/network is down/);
		expect(existsSync(join(dir, "mcp", "installed", "acme", "node_modules", "acme-mcp", "cli.mjs"))).toBe(true);
		failing = false;
		await frame({ type: "mcp_save", draft: { ...draft, name: "renamed", previousName: "acme" } });
		expect(npm.calls).toHaveLength(3);
		expect(existsSync(join(dir, "mcp", "installed", "acme"))).toBe(false);
		expect(existsSync(join(dir, "mcp", "installed", "renamed"))).toBe(true);
		expect(existsSync(join(dir, "mcp", "config", "acme"))).toBe(false);
		await waitFor(async () => (await servers()).find((s) => s.name === "renamed")?.status === "connected" || undefined, 10_000, "the renamed server");
		expect((await servers()).map((s) => s.name)).toEqual(["renamed"]);
	}, 30_000);

	it("a saved server whose files are gone (after a settings import) says so, does not retry, and Update installs it", async () => {
		const npm = fakeNpm();
		let boots = boot(npm.run);
		await boots.frame({ type: "mcp_save", draft });
		await waitFor(async () => (await boots.servers())[0]?.status === "connected" || undefined, 10_000, "connected");
		await mcp!.close();
		settings.close();
		rmSync(join(dir, "mcp", "installed"), { recursive: true, force: true });
		boots = boot(npm.run);
		await mcp!.ready();
		expect((await boots.servers())[0]).toMatchObject({ name: "acme", status: "failed", notInstalled: true, lastError: "not installed on disk — Update to install" });
		await new Promise((r) => setTimeout(r, 120)); // the failed server is not retried
		expect((await boots.servers())[0]!.status).toBe("failed");
		await boots.frame({ type: "mcp_save", draft: { ...draft, previousName: "acme", reinstall: true } });
		await waitFor(async () => (await boots.servers())[0]?.status === "connected" || undefined, 10_000, "connected after Update");
		expect((await boots.servers())[0]!.notInstalled).toBeUndefined();

		// A newer source persisted into the slot (as from a settings import) does not match the 1.4.0 install on disk:
		// it fails closed as notInstalled instead of running the old 1.4.0 binary, and uses the local installer's path once matching.
		await mcp!.close();
		settings.save((await import("../src/mcp/ui-store.ts")).MCP_SECTION, {
			servers: [
				{
					name: "acme",
					transport: "stdio",
					command: "/exported-machine/mcp/installed/acme/venv/bin/python",
					args: ["/exported-machine/mcp/installed/acme/cli.mjs"],
					headerNames: [],
					envNames: [],
					enabled: true,
					source: { source: "npm:acme-mcp@2.0.0" },
				},
			],
		});
		settings.close();
		boots = boot(npm.run);
		await mcp!.ready();
		expect((await boots.servers())[0]).toMatchObject({ name: "acme", status: "failed", notInstalled: true, lastError: "not installed on disk — Update to install" });
		await new Promise((r) => setTimeout(r, 120));
		expect((await boots.servers())[0]!.status).toBe("failed");

		// When the saved source DOES match the local install, McpManager ignores the exported machine's command/args and spawns the local install.
		await mcp!.close();
		settings.save((await import("../src/mcp/ui-store.ts")).MCP_SECTION, {
			servers: [
				{
					name: "acme",
					transport: "stdio",
					command: "/exported-machine/node",
					args: ["/exported-machine/mcp/installed/acme/node_modules/acme-mcp/cli.mjs"],
					headerNames: [],
					envNames: [],
					enabled: true,
					source: { source: "npm:acme-mcp@1.4.0" },
				},
			],
		});
		settings.close();
		boots = boot(npm.run);
		await waitFor(async () => (await boots.servers())[0]?.status === "connected" || undefined, 10_000, "connected via local installer record");
		expect((await boots.servers())[0]!.notInstalled).toBeUndefined();
	}, 30_000);

	it("an edit that sends a sourced server's command back without its source keeps the install", async () => {
		const npm = fakeNpm();
		const { frame, servers, store } = boot(npm.run);
		await frame({ type: "mcp_save", draft });
		await waitFor(async () => (await servers())[0]?.status === "connected" || undefined, 10_000, "connected");
		const saved = store.get("acme")!;
		await frame({ type: "mcp_save", draft: { name: "acme", transport: "stdio", command: saved.command, args: saved.args, trust: "readonly-hints", previousName: "acme" } });
		expect(npm.calls).toHaveLength(1);
		expect(store.get("acme")).toMatchObject({ trust: "readonly-hints", source: { source: "npm:acme-mcp@1.4.0" }, installed: { version: "1.4.0" } });
		expect(existsSync(join(dir, "mcp", "installed", "acme", "node_modules", "acme-mcp", "cli.mjs"))).toBe(true);
		await waitFor(async () => (await servers())[0]?.status === "connected" || undefined, 10_000, "connected again");
		// A different command is a different server: the program the install left is removed.
		await frame({ type: "mcp_save", draft: { name: "acme", transport: "stdio", command: process.execPath, args: ["other.mjs"], previousName: "acme" } });
		expect(store.get("acme")?.source).toBeUndefined();
		expect(existsSync(join(dir, "mcp", "installed", "acme"))).toBe(false);
	}, 30_000);

	it("refuses without starting an install when the draft is bad, or the name is a built-in server's", async () => {
		const npm = fakeNpm();
		const { frame } = boot(npm.run);
		await expect(frame({ type: "mcp_save", draft: { ...draft, name: "web_access" } })).rejects.toThrow(/fixed server/);
		await expect(frame({ type: "mcp_save", draft: { ...draft, name: "web-access" } })).rejects.toThrow(/fixed server/);
		await expect(frame({ type: "mcp_test", draft: { ...draft, name: "web_access" } })).rejects.toThrow(/fixed server/);
		await mcp!.upsertBuiltin({ name: "web_access", kind: "http", enabled: false, eager: true, auth: "oauth", config: { url: "https://x.example" } as never });
		await expect(frame({ type: "mcp_test", name: "web_access" })).rejects.toThrow(/no MCP server "web_access"/);
		await expect(frame({ type: "mcp_save", draft: { ...draft, source: { source: "npm:acme-mcp@1.4.0", bin: "../evil" } } })).rejects.toThrow(/bin/);
		await expect(frame({ type: "mcp_save", draft: { ...draft, source: { source: "npm:-rf" } } })).rejects.toThrow(/dash|not an npm/);
		await expect(frame({ type: "mcp_save", draft: { ...draft, source: { source: "pypi:bad name" } } })).rejects.toThrow(/spaces/);
		expect(npm.calls).toEqual([]);
	});

	it("trims empty source.bin before installing and serializes concurrent mcp_save calls so a losing create never deletes the live install", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const npm = fakeNpm();
		let first = true;
		const { frame, servers } = boot(async (command, args, options) => {
			if (first) {
				first = false;
				await gate;
			}
			await npm.run(command, args, options);
		});

		const save1 = frame({ type: "mcp_save", draft: { ...draft, source: { source: "npm:acme-mcp@1.4.0", bin: "   " } } });
		const save2 = frame({ type: "mcp_save", draft: { ...draft, source: { source: "npm:acme-mcp@1.4.0", bin: "" } } });
		await waitFor(async () => (await servers()).find((s) => s.name === "acme")?.installPhase === "installing" || undefined, 5_000, "first install running");
		release();

		await expect(save1).resolves.toBeUndefined();
		await expect(save2).rejects.toThrow(/already exists/);
		expect(npm.calls).toHaveLength(1);
		expect(existsSync(join(dir, "mcp", "installed", "acme", "node_modules", "acme-mcp", "cli.mjs"))).toBe(true);
		await waitFor(async () => (await servers())[0]?.status === "connected" || undefined, 10_000, "connected");
	}, 20_000);
});
