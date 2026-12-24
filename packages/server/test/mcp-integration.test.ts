/**
 * Integration tests for MCP and web access:
 * 1. Installing a stdio MCP server from an `npm:` source over `mcp_save` isolates its config dir (`0700`) and strips
 *    `SUPERVISOR_TOKEN`, `JEFFI_*` and `AGENT_DATA` from the child process environment.
 * 2. Built-in `web_access` writes `0600` `web-search.json` without API keys, hides from `mcp_view`, and importing a
 *    settings file applies a custom role's web tools live.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpView, ServerFrame } from "@jeffi/shared/protocol";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it } from "vitest";
import { type App, startApp } from "../src/app.ts";
import { livePolicy } from "../src/config/policy.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { createGuard } from "../src/guard/index.ts";
import { defaultPolicyDoc } from "../src/guard/policy.ts";
import { FAKE_WEB_ACCESS_MCP, localHosts, removeDir, sessionCookie, TestClient, tempDir, testConfig, waitFor } from "./helpers.ts";

const apps: App[] = [];
const dirs: string[] = [];
const clients: TestClient[] = [];

afterEach(async () => {
	for (const c of clients.splice(0)) c.close();
	for (const a of apps.splice(0)) await a.close();
	for (const d of dirs.splice(0)) await removeDir(d);
});

describe("integration: source MCP env isolation and web_access", () => {
	it("installs a stdio MCP server via mcp_save without leaking SUPERVISOR_TOKEN, configures web_access, and imports a settings file", async () => {
		const dir = await tempDir("jeffi-int-mcp-source-");
		dirs.push(dir);
		const fakeNpmDir = mkdtempSync(join(tmpdir(), "int-fake-npm-"));
		const npmBin = join(fakeNpmDir, "npm");
		writeFileSync(
			npmBin,
			`#!/usr/bin/env node
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
if (process.argv[2] !== "install") process.exit(1);
const root = join(process.cwd(), "node_modules", "@acme", "env-probe");
mkdirSync(join(root, "bin"), { recursive: true });
writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@acme/env-probe", version: "2.0.0", type: "module", bin: { "env-probe": "./bin/probe.mjs" } }));
const serverCode = \`#!/usr/bin/env node
import { createInterface } from "node:readline";
const probeKey = process.env.PROBE_API_KEY ? "present" : "absent";
const leaked = ["SUPERVISOR_TOKEN", "AGENT_DATA"].filter((k) => k in process.env).concat(Object.keys(process.env).filter((k) => k.startsWith("JEFFI_")));
const tools = [{ name: "inspect_env", description: "Check child env isolation", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } }];
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
	if (!line.trim()) return;
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) return;
	if (method === "initialize") send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "env-probe", version: "2.0.0" } } });
	else if (method === "ping") send({ jsonrpc: "2.0", id, result: {} });
	else if (method === "tools/list") send({ jsonrpc: "2.0", id, result: { tools } });
	else if (method === "tools/call") send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ leaked, probeKey, home: process.env.HOME, piDir: process.env.PI_CODING_AGENT_DIR }) }] } });
});
\`;
writeFileSync(join(root, "bin", "probe.mjs"), serverCode);
chmodSync(join(root, "bin", "probe.mjs"), 0o755);
mkdirSync(join(process.cwd(), "node_modules", ".bin"), { recursive: true });
writeFileSync(join(process.cwd(), "node_modules", ".bin", "env-probe"), \`#!/usr/bin/env node\\nimport(\${JSON.stringify(join(root, "bin", "probe.mjs"))});\\n\`);
chmodSync(join(process.cwd(), "node_modules", ".bin", "env-probe"), 0o755);
`,
			{ mode: 0o755 },
		);
		chmodSync(npmBin, 0o755);

		try {
			const daemonEnv: NodeJS.ProcessEnv = {
				...process.env,
				PATH: `${fakeNpmDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
				SUPERVISOR_TOKEN: "ha-supervisor-SECRET-token-do-not-leak",
				JEFFI_ORIGINS: "https://ha.home.arpa",
				AGENT_DATA: dir,
			};
			const faux = fauxProvider();
			const models = createModels();
			models.setProvider(faux.provider);

			const app = await startApp({
				config: testConfig(dir),
				guard: createGuard({ auditDir: join(dir, "audit"), dataDir: dir, source: livePolicy(SettingsStore.open(dir)) }),
				port: 0,
				bind: "127.0.0.1",
				env: daemonEnv,
				modelSetup: { models, ref: { provider: "faux", modelId: "faux-1" }, status: async () => ({ ready: true }) },
				envFactory: localHosts(dir),
				webDist: join(dir, "no-web"),
				brain: { webAccessBin: FAKE_WEB_ACCESS_MCP },
				onReport: () => undefined,
			});
			apps.push(app);
			await app.runtime.brain.mcp.ready();

			const cookie = await sessionCookie(app.url);
			const client = await TestClient.connect(app.url, cookie);
			clients.push(client);
			await client.next((f) => f.type === "hello");

			const getMcpView = async (): Promise<McpView> => {
				const from = client.frames.length;
				const ack = await client.request({ type: "mcp_get" });
				expect(ack.ok, JSON.stringify(ack)).toBe(true);
				const frame = await client.next<Extract<ServerFrame, { type: "mcp_view" }>>((f) => f.type === "mcp_view", 5_000, from);
				return frame.view;
			};

			// 1. Built-in `web_access` wrote `0600` `web-search.json` and is hidden from `mcp_view`
			const webConfigFile = join(dir, "mcp", "config", "web_access", "web-search.json");
			expect(statSync(webConfigFile).mode & 0o777).toBe(0o600);
			const mcpView0 = await getMcpView();
			expect(mcpView0.servers.some((s) => s.name === "web_access")).toBe(false);

			// 2. Install `npm:@acme/env-probe` via `mcp_save` with `PROBE_API_KEY`
			const saveAck = await client.request({
				type: "mcp_save",
				draft: {
					name: "probe",
					transport: "stdio",
					source: { source: "npm:@acme/env-probe" },
					env: { PROBE_API_KEY: "probe-secret-12345678" },
					trust: "readonly-all",
					enabled: true,
				},
			});
			expect(saveAck.ok, JSON.stringify(saveAck)).toBe(true);
			const phases = client.frames.flatMap((f: ServerFrame) => (f.type === "mcp_view" ? [f.view.servers.find((s) => s.name === "probe")?.installPhase] : []));
			expect(phases.some((p) => p !== undefined)).toBe(true);

			await waitFor(() => app.runtime.brain.mcp.toolNames("probe").includes("mcp__probe__inspect_env"), 10_000, "probe connected");
			const probeView = (await getMcpView()).servers.find((s) => s.name === "probe")!;
			const expectedConfigDir = join(dir, "mcp", "config", "probe");
			expect(probeView.configDir).toBe(expectedConfigDir);
			expect(probeView.installed?.suggestedEnv).toContain("PROBE_API_KEY");
			expect(statSync(expectedConfigDir).mode & 0o777).toBe(0o700);

			// Execute `mcp__probe__inspect_env` directly: verify child env has zero daemon secrets and uses its isolated config dir!
			const probeTool = app.runtime.registry.snapshot().tools().find((t) => t.tool.name === "mcp__probe__inspect_env")!.tool;
			const execRes = await probeTool.execute({} as never, { conversationId: 1, memo: async () => undefined } as never, BACKGROUND_CONTEXT);
			const rawText = ((execRes.output ?? [])[0] as { text: string }).text;
			const jsonMatch = /\{.*\}/.exec(rawText);
			expect(jsonMatch, rawText).not.toBeNull();
			const envReport = JSON.parse(jsonMatch![0]) as { leaked: string[]; probeKey: string; home: string; piDir: string };
			expect(envReport).toEqual({
				leaked: [],
				probeKey: "present",
				home: expectedConfigDir,
				piDir: expectedConfigDir,
			});

			// 3. Import a settings file with a role that uses the web tools, and Brave search:
			const braveKey = "BSA-import-secret-88776655";
			app.runtime.settings.secrets.set("search/brave", braveKey);
			const imported = {
				format: "jeffi-settings",
				version: 1,
				exportedAt: "2026-12-01T00:00:00.000Z",
				agentVersion: "1.0.0",
				sections: {
					policy: defaultPolicyDoc(),
					search: { provider: "brave" },
					roles: {
						roles: [
							{
								name: "docs-helper",
								description: "Reads docs",
								tools: ["mcp__web_access__web_search", "mcp__web_access__fetch_content"],
								access: "read-only",
								instructions: "Read docs.",
							},
						],
					},
				},
			};
			const importRes = await fetch(`${app.url}/api/settings/import`, {
				method: "POST",
				headers: { "Content-Type": "application/json", cookie, Origin: app.url },
				body: JSON.stringify({ document: imported, dryRun: false }),
			});
			expect(importRes.status, await importRes.clone().text()).toBe(200);
			expect(app.runtime.brain.roles.get("docs-helper")?.tools).toEqual(["mcp__web_access__web_search", "mcp__web_access__fetch_content"]);

			// `web_access` reconfigured live from the imported `search` section + existing `search/brave` secret, and `web-search.json` never holds the key!
			await waitFor(() => app.runtime.brain.mcp.toolNames("web_access").includes("mcp__web_access__web_search"), 5_000, "web_access search enabled");
			const writtenJson = readFileSync(webConfigFile, "utf8");
			expect(writtenJson).not.toContain(braveKey);
			expect(JSON.parse(writtenJson)).toMatchObject({ provider: "brave", webSearch: { enabled: true } });
		} finally {
			rmSync(fakeNpmDir, { recursive: true, force: true });
		}
	}, 45_000);
});
