#!/usr/bin/env node
// A tiny MCP server over stdio (newline-delimited JSON-RPC) for the server's tests and e2e.
// Tools: echo {text}, danger {text}, crash {} (the process exits without answering), env {} (says whether
// MCP_TEST_SECRET is set, never its value). MCP_TEST_EXTRA_TOOLS=n adds n dummy tools (tool_search deferral).
import { createInterface } from "node:readline";

const extra = Number(process.env.MCP_TEST_EXTRA_TOOLS ?? 0);
const text = { type: "object", properties: { text: { type: "string", description: "Some text" } } };
// MCP_TEST_BIG=1 adds big {} (a ~35 KB answer) and oracle_list_records {} (what an Oracle MCP server offers);
// MCP_TEST_NAME sets the server name announced in initialize.
const big = process.env.MCP_TEST_BIG === "1";
const tools = [
	{ name: "echo", description: "Echo the text back (read-only).", inputSchema: text },
	{ name: "danger", description: "Pretend to delete something (a mutating tool for approval tests).", inputSchema: text },
	{ name: "crash", description: "Crash the server process (reconnect tests).", inputSchema: { type: "object", properties: {} } },
	{ name: "env", description: "Report whether MCP_TEST_SECRET is set.", inputSchema: { type: "object", properties: {} } },
	...(big
		? [
				{ name: "big", description: "Answer with about 35 KB of numbered lines.", inputSchema: { type: "object", properties: {} } },
				{ name: "oracle_list_records", description: "List records (an Oracle-like tool).", inputSchema: { type: "object", properties: {} } },
			]
		: []),
	...Array.from({ length: extra }, (_, i) => ({ name: `dummy_${i}`, description: `Dummy tool number ${i} about widgets.`, inputSchema: { type: "object", properties: {} } })),
];

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });

createInterface({ input: process.stdin }).on("line", (line) => {
	if (line.trim() === "") return;
	let message;
	try {
		message = JSON.parse(line);
	} catch {
		return;
	}
	const { id, method, params } = message;
	if (id === undefined) return; // notifications
	switch (method) {
		case "initialize":
			return reply(id, { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: process.env.MCP_TEST_NAME ?? "jeffi-test", version: "1.0.0" } });
		case "ping":
			return reply(id, {});
		case "tools/list":
			return reply(id, { tools });
		case "tools/call": {
			const name = params?.name;
			const args = params?.arguments ?? {};
			// `rpc-error: …`: a JSON-RPC error that repeats the argument (diagnostic log tests).
			if (name === "echo" && String(args.text).startsWith("rpc-error:")) return send({ jsonrpc: "2.0", id, error: { code: -32000, message: String(args.text) } });
			if (name === "echo") return reply(id, { content: [{ type: "text", text: `echo: ${args.text ?? ""} (pid ${process.pid})` }] });
			if (name === "danger") return reply(id, { content: [{ type: "text", text: `danger done: ${args.text ?? ""}` }] });
			if (name === "big") return reply(id, { content: [{ type: "text", text: Array.from({ length: 1000 }, (_, i) => `line ${String(i + 1).padStart(4, "0")} ${"x".repeat(25)}`).join("\n") }] });
			if (name === "env") return reply(id, { content: [{ type: "text", text: process.env.MCP_TEST_SECRET ? "secret is set" : "secret is missing" }] });
			if (name === "crash") process.exit(3);
			if (typeof name === "string" && name.startsWith("dummy_")) return reply(id, { content: [{ type: "text", text: `${name} ok` }] });
			return reply(id, { content: [{ type: "text", text: `unknown tool ${name}` }], isError: true });
		}
		default:
			return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
	}
});
