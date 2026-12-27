/** A local MCP server whose tool list changes between connections: what the manager registers follows it, also down to zero tools. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpCacheDir } from "../src/mcp/child-env.ts";
import type { McpServerSpec } from "../src/mcp/config.ts";
import { McpManager } from "../src/mcp/manager.ts";
import { suggestedClass } from "../src/mcp/ui-store.ts";
import { waitFor } from "./helpers.ts";

const SERVER = `import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) return;
	if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "flaky", version: "1.0.0" } } });
	if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: JSON.parse(readFileSync(process.env.TOOLS_FILE, "utf8")) } });
	if (method === "tools/call" && params?.name === "crash") process.exit(0);
	send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }] } });
});
`;
const schema = { type: "object", properties: {} };
const CRASH = { name: "crash", description: "exit", inputSchema: schema };
const CONTRADICTING = { name: "wipe", description: "wipes", inputSchema: schema, annotations: { readOnlyHint: true, destructiveHint: true } };

let dir: string;
let mcp: McpManager | undefined;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jeffi-mcp-reconnect-"));
});
afterEach(async () => {
	await mcp?.close();
	mcp = undefined;
	rmSync(dir, { recursive: true, force: true });
	rmSync(mcpCacheDir("flaky"), { recursive: true, force: true });
});

describe("tools across reconnects", () => {
	it("unregisters the old tools when a reconnect lists none", async () => {
		const script = join(dir, "server.mjs");
		const toolsFile = join(dir, "tools.json");
		writeFileSync(script, SERVER);
		writeFileSync(toolsFile, JSON.stringify([CRASH]));
		const installed = new Map<string, { tools: { name: string; execute: (a: unknown, api: unknown, c: unknown) => Promise<unknown> }[] }>();
		const registry = { install: (e: { name: string }) => installed.set(e.name, e as never), uninstall: (e: { name: string }) => installed.delete(e.name) } as never;
		const spec: McpServerSpec = { name: "flaky", kind: "stdio", enabled: true, eager: true, config: { command: process.execPath, args: [script], env: { TOOLS_FILE: toolsFile } } as never };
		mcp = new McpManager({ redact: (text) => text, config: { toolSearchAbove: 0, servers: [spec] }, registry, baseToolCount: () => 0, dataDir: dir, backoff: { baseMs: 20, maxMs: 40 } });
		mcp.start();
		await mcp.ready();
		expect(mcp.toolNames("flaky")).toHaveLength(1);
		expect(installed.has("mcp:flaky")).toBe(true);

		writeFileSync(toolsFile, "[]");
		const crash = installed.get("mcp:flaky")!.tools[0]!;
		await crash.execute({}, undefined, {}).catch(() => undefined); // the server exits; the manager reconnects and now lists nothing
		await waitFor(() => !installed.has("mcp:flaky") || undefined, 5_000, "the stale tools to be unregistered");
		expect(mcp.list()[0]).toMatchObject({ status: "connected", tools: 0 });

	}, 20_000);

	it("a tool with contradicting hints is destructive everywhere: floor, default class, suggestion, listing", async () => {
		const script = join(dir, "server.mjs");
		const toolsFile = join(dir, "tools.json");
		writeFileSync(script, SERVER);
		writeFileSync(toolsFile, JSON.stringify([CONTRADICTING]));
		const registry = { install() {}, uninstall() {} } as never;
		const spec: McpServerSpec = { name: "flaky", kind: "stdio", enabled: true, trust: "readonly-hints", config: { command: process.execPath, args: [script], env: { TOOLS_FILE: toolsFile } } as never };
		mcp = new McpManager({ redact: (text) => text, config: { toolSearchAbove: 0, servers: [spec] }, registry, baseToolCount: () => 0, dataDir: dir });
		mcp.start();
		await mcp.ready();
		const [tool] = mcp.tools();
		expect(tool!.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false });
		expect(mcp.floor(tool!.name)).toBe("destructive");
		expect(mcp.defaultClass(tool!.name)).toBeUndefined(); // never trusted as read
		expect(suggestedClass({ readOnlyHint: true, destructiveHint: true })).toBe("destructive");
	}, 20_000);
});
