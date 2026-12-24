#!/usr/bin/env node
// Hermetic stdio MCP fixture standing in for `/opt/pi-web-access/node_modules/.bin/pi-web-access-mcp` in host tests & E2E.
// Reads `$PI_CODING_AGENT_DIR/web-search.json` at startup, exposes the exact tool set enabled by `buildWebAccessSpec` /
// `webSearchConfigJson` (`fetch_content`, `web_search`, `get_search_content`, `source_check`), and never touches the public web.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const configDir = process.env.PI_CODING_AGENT_DIR ?? "";
let cfg = {};
try {
	if (configDir !== "") cfg = JSON.parse(readFileSync(join(configDir, "web-search.json"), "utf8"));
} catch {
	cfg = {};
}

const searchEnabled = cfg?.webSearch?.enabled !== false;
const getSearchEnabled = searchEnabled && cfg?.tools?.getSearchContent?.enabled !== false;
const provider = cfg?.provider ?? "auto";

const KEY_ENV_BY_PROVIDER = {
	brave: "BRAVE_API_KEY",
	exa: "EXA_API_KEY",
	tavily: "TAVILY_API_KEY",
	perplexity: "PERPLEXITY_API_KEY",
	gemini: "GEMINI_API_KEY",
	kagi: "KAGI_API_KEY",
	jina: "JINA_API_KEY",
};

const readOnly = { readOnlyHint: true, destructiveHint: false };
const tools = [
	{
		name: "fetch_content",
		description: "Fetch and extract readable markdown content from one or more URLs.",
		annotations: readOnly,
		inputSchema: {
			type: "object",
			properties: {
				url: { type: "string", description: "URL to fetch" },
				urls: { type: "array", items: { type: "string" }, description: "Multiple URLs to fetch" },
			},
		},
	},
	...(searchEnabled
		? [
				{
					name: "web_search",
					description: "Search the web and return ranked results.",
					annotations: readOnly,
					inputSchema: {
						type: "object",
						properties: {
							query: { type: "string", description: "Search query" },
							numResults: { type: "number", description: "Max results" },
						},
						required: ["query"],
					},
				},
				{
					name: "source_check",
					description: "Verify source metadata and provider availability.",
					annotations: readOnly,
					inputSchema: {
						type: "object",
						properties: { url: { type: "string" } },
					},
				},
			]
		: []),
	...(getSearchEnabled
		? [
				{
					name: "get_search_content",
					description: "Read cached content from a previous search result.",
					annotations: readOnly,
					inputSchema: {
						type: "object",
						properties: { responseId: { type: "string" }, index: { type: "number" } },
					},
				},
			]
		: []),
];

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });

async function handleFetchContent(args) {
	const target = typeof args.url === "string" ? args.url : Array.isArray(args.urls) && typeof args.urls[0] === "string" ? args.urls[0] : "";
	let parsed;
	try {
		parsed = new URL(target);
	} catch {
		return { content: [{ type: "text", text: `Invalid URL: ${target}` }], isError: true };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { content: [{ type: "text", text: `Unsupported protocol: ${parsed.protocol}` }], isError: true };
	}
	const isLocalTestServer = (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && parsed.port !== "";
	if (isLocalTestServer) {
		try {
			const res = await fetch(parsed.href, { redirect: "follow" });
			const raw = await res.text();
			const plain = raw
				.replace(/<script[\s\S]*?<\/script>/gi, "")
				.replace(/<style[\s\S]*?<\/style>/gi, "")
				.replace(/<[^>]+>/g, " ")
				.replace(/\s+/g, " ")
				.trim();
			return {
				content: [{ type: "text", text: `HTTP ${res.status} ${res.url}\n<untrusted source="web:${res.url}">\n${plain}\n</untrusted>` }],
			};
		} catch (err) {
			return { content: [{ type: "text", text: `Fetch failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
		}
	}
	return {
		content: [
			{
				type: "text",
				text: `HTTP 200 ${parsed.href}\n<untrusted source="web:${parsed.href}">\n# Fetched ${parsed.hostname}\n\nReadable markdown content for ${parsed.href}.\n</untrusted>`,
			},
		],
	};
}

function handleWebSearch(args) {
	const query = String(args.query ?? "").trim();
	const envVar = KEY_ENV_BY_PROVIDER[provider];
	const keyPresent = envVar ? Boolean(process.env[envVar]) : true;
	const searxngUrl = cfg?.searxngBaseUrl ?? "";
	return {
		content: [
			{
				type: "text",
				text: [
					`<untrusted source="web-search">`,
					`1. Documentation for ${query}`,
					`   https://docs.example.com/search?q=${encodeURIComponent(query)}`,
					`   Provider: ${provider} (keyPresent=${keyPresent}${searxngUrl ? `, baseUrl=${searxngUrl}` : ""})`,
					`</untrusted>`,
				].join("\n"),
			},
		],
	};
}

createInterface({ input: process.stdin }).on("line", async (line) => {
	if (line.trim() === "") return;
	let message;
	try {
		message = JSON.parse(line);
	} catch {
		return;
	}
	const { id, method, params } = message;
	if (id === undefined) return;
	switch (method) {
		case "initialize":
			return reply(id, {
				protocolVersion: params?.protocolVersion ?? "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "pi-web-access", version: "0.48.0" },
			});
		case "ping":
			return reply(id, {});
		case "tools/list":
			return reply(id, { tools });
		case "tools/call": {
			const name = params?.name;
			const args = params?.arguments ?? {};
			if (name === "fetch_content") return reply(id, await handleFetchContent(args));
			if (name === "web_search" && searchEnabled) return reply(id, handleWebSearch(args));
			if (name === "get_search_content" && getSearchEnabled) {
				return reply(id, { content: [{ type: "text", text: `Cached content for ${args.responseId ?? "0"}#${args.index ?? 0}` }] });
			}
			if (name === "source_check" && searchEnabled) {
				return reply(id, {
					content: [
						{
							type: "text",
							text: `source_check ok (provider=${provider}, hasSupervisorToken=${Boolean(process.env.SUPERVISOR_TOKEN)}, hasJeffiEnv=${Object.keys(process.env).some((k) => k.startsWith("JEFFI_"))})`,
						},
					],
				});
			}
			return reply(id, { content: [{ type: "text", text: `unknown or disabled tool ${name}` }], isError: true });
		}
		default:
			return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
	}
});
