import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.ts";
import { type McpConfig, McpConfigError } from "../src/mcp/config.ts";
import { parseMcpConfig } from "./mcp-config-fixture.ts";
import { ask, bootBrain, realGuard, toolResults, waitFor } from "./brain-helpers.ts";
import { removeDir, tempDir } from "./helpers.ts";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-test-server.mjs");

let app: App | undefined;
let dir: string | undefined;

afterEach(async () => {
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
});

function testServer(env: Record<string, string> = {}, extra: Partial<McpConfig> = {}): McpConfig {
	return parseMcpConfig({ servers: { test: { command: process.execPath, args: [SERVER], env } }, ...extra }, "test servers");
}

describe("MCP server definitions", () => {
	it("validates entries, keeps the host field, and rejects unknown keys", () => {
		const config = parseMcpConfig(
			{ toolSearchAbove: 10, servers: { a: { command: "x" }, b: { url: "https://mcp.example/mcp", headers: { Authorization: "Bearer x" }, enabled: false }, c: { command: "y", host: "lab" } } },
			"servers",
			["lab"],
		);
		expect(config.toolSearchAbove).toBe(10);
		expect(config.servers.map((s) => [s.name, s.kind, s.enabled])).toEqual([["a", "stdio", true], ["b", "http", false], ["c", "stdio", true]]);
		expect(config.servers[2]).toMatchObject({ host: "lab" });
		expect(() => parseMcpConfig({ servers: { a: { command: "x", host: "nope" } } }, "f", ["lab"])).toThrow(/not in the inventory/);
		expect(() => parseMcpConfig({ servers: { a: { url: "https://x", host: "lab" } } }, "f", ["lab"])).toThrow(/only stdio/);
		expect(() => parseMcpConfig({ servers: { a: { command: "x", bogus: 1 } } }, "f")).toThrow(/bogus/);
		expect(() => parseMcpConfig({ servers: { "bad name": { command: "x" } } }, "f")).toThrow(McpConfigError);
	});
});

describe("MCP servers (in-repo stdio test server)", () => {
	it("connects, exposes mcp__test__* tools, an unlabelled tool asks and a labelled-read one does not", async () => {
		dir = await tempDir();
		const policy = { tools: { mcp__test__echo: "read", mcp__test__env: "read" } };
		app = await bootBrain({ dataDir: dir, guard: realGuard(dir, policy), brain: { mcp: testServer({ MCP_TEST_SECRET: "hunter2" }) } });
		await app.runtime.brain.mcp.ready();
		expect(app.runtime.brain.mcp.list()).toEqual([{ name: "test", transport: "stdio", status: "connected", tools: 4 }]);
		expect(app.runtime.brain.mcp.toolNames("test")).toEqual(["mcp__test__echo", "mcp__test__danger", "mcp__test__crash", "mcp__test__env"]);

		// Labelled read: runs without asking; the result is fenced as untrusted and tagged with its server.
		expect(await ask(app, "mcp echo test hi")).toMatch(/^The MCP tool echo answered: echo: hi/);
		const echo = (await toolResults(app, app.runtime.rootId as number)).find((r) => r.toolName === "mcp__test__echo")!;
		expect(echo.text).toMatch(/^<untrusted source="mcp:test\/echo">/);
		expect(echo.details.info).toEqual({ mcp: { server: "test", tool: "echo" } });
		expect(await ask(app, "mcp env")).toContain("secret is set");

		// Unlabelled: the guard classes it unknown and asks the owner.
		const conversation = (await app.runtime.conversation(app.runtime.rootId))!;
		const submission = await conversation.submit({ type: "input", content: "mcp danger test files", requestId: "d1" }, BACKGROUND_CONTEXT);
		const pending = await waitFor(() => app!.runtime.approvals.list()[0], 10_000, "approval");
		expect(pending).toMatchObject({ tool: "mcp__test__danger", verdict: { action: "ask", class: "unknown", rule: "tool.unknown" } });
		await app.runtime.approvals.answer(pending.id, "allow_once", undefined);
		await submission.wait(BACKGROUND_CONTEXT);
		expect(await (await import("./brain-helpers.ts")).lastAnswer(app, app.runtime.rootId as number)).toContain("danger done: files");

		// The same unlabelled tool in an unattended (or read-only subagent) conversation is refused outright.
		const verdict = app.runtime.guard.evaluate({ tool: "mcp__test__danger", arguments: {}, origin: "unattended", conversationId: "1", callId: "c" });
		expect(verdict.action).toBe("deny");
	}, 30_000);

	it("reconnects after the server crashes, and the same tool name works again", async () => {
		dir = await tempDir();
		const policy = { tools: { "mcp__test__*": "read" } };
		app = await bootBrain({ dataDir: dir, guard: realGuard(dir, policy), brain: { mcp: testServer(), mcpBackoff: { baseMs: 50, maxMs: 200 } } });
		await app.runtime.brain.mcp.ready();
		const first = await ask(app, "mcp echo test one");
		const pid1 = /pid (\d+)/.exec(first)?.[1];
		const statuses: string[] = [];
		app.runtime.brain.mcp.onChange(() => statuses.push(app!.runtime.brain.mcp.list()[0]!.status));
		const crashed = await ask(app, "mcp crash test");
		expect(crashed).toContain("error");
		await waitFor(() => app!.runtime.brain.mcp.list()[0]!.status === "connected" && statuses.includes("reconnecting"), 10_000, "reconnected");
		const second = await ask(app, "mcp echo test two");
		const pid2 = /pid (\d+)/.exec(second)?.[1];
		expect(second).toContain("echo: two");
		expect(pid2).not.toBe(pid1);
	});

	it("defers MCP tools behind tool_search when there are many, and tool_search loads them", async () => {
		dir = await tempDir();
		app = await bootBrain({ dataDir: dir, brain: { webAccessBin: null, mcp: testServer({ MCP_TEST_EXTRA_TOOLS: "60" }) } });
		await app.runtime.brain.mcp.ready();
		expect(app.runtime.brain.mcp.deferred).toBe(true);
		const root = (await app.runtime.conversation(app.runtime.rootId))!;
		let agent = await root.agent(BACKGROUND_CONTEXT);
		expect(agent.tools.some((t) => t.name.startsWith("mcp__"))).toBe(false);
		expect(agent.tools.some((t) => t.name === "tool_search")).toBe(true);
		expect(agent.deferred.filter((t) => t.name.startsWith("mcp__")).length).toBe(64);
		await ask(app, "find dummy widgets number 7");
		agent = await root.agent(BACKGROUND_CONTEXT);
		expect(agent.tools.some((t) => t.name === "mcp__test__dummy_7")).toBe(true);
	});

	it("host: a server on a managed host needs a real SSH connection; without one it fails clearly", async () => {
		// The remote path (pi-env openProcess over the host's SSH connection) is not exercised here: the local stand-in
		// hosts have no SSH connection and the rig hosts have no MCP server runtime.
		dir = await tempDir();
		const mcp = parseMcpConfig({ servers: { remote: { host: "lab", command: process.execPath, args: [SERVER] } } }, "test servers", ["lab", "prod"]);
		app = await bootBrain({ dataDir: dir, brain: { mcp } });
		await app.runtime.brain.mcp.ready();
		expect(app.runtime.brain.mcp.list()).toEqual([
			{ name: "remote", transport: "stdio", status: "failed", tools: 0, host: "lab", lastError: "MCP server remote.host: lab has no SSH connection (only real hosts can run MCP servers)" },
		]);
	});

	it("few tools: deferred by default (toolSearchAbove 0), even a small server", async () => {
		dir = await tempDir();
		app = await bootBrain({ dataDir: dir, brain: { mcp: testServer() } });
		await app.runtime.brain.mcp.ready();
		expect(app.runtime.brain.mcp.deferred).toBe(true);
		const agent = await (await app.runtime.conversation(app.runtime.rootId))!.agent(BACKGROUND_CONTEXT);
		expect(agent.deferred.some((t) => t.name === "mcp__test__echo")).toBe(true);
		expect(agent.tools.some((t) => t.name === "mcp__test__echo")).toBe(false);
		expect(agent.tools.some((t) => t.name === "tool_search")).toBe(true);
	});

	it("few tools with an explicit toolSearchAbove: not deferred, no tool_search", async () => {
		dir = await tempDir();
		app = await bootBrain({ dataDir: dir, brain: { mcp: testServer({}, { toolSearchAbove: 40 }) } });
		await app.runtime.brain.mcp.ready();
		expect(app.runtime.brain.mcp.deferred).toBe(false);
		const agent = await (await app.runtime.conversation(app.runtime.rootId))!.agent(BACKGROUND_CONTEXT);
		expect(agent.tools.some((t) => t.name === "mcp__test__echo")).toBe(true);
		expect(agent.deferred.some((t) => t.name === "mcp__test__echo")).toBe(false);
	});
});
