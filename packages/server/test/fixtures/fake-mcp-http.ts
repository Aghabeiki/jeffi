/**
 * An in-process MCP server over Streamable HTTP (JSON responses, no GET stream) for tests: bearer auth, server
 * `instructions`, and tools with annotations. Every tools/call is recorded so tests can assert what was (not) called.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeTool {
	name: string;
	description: string;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
	run: (args: Record<string, unknown>) => string;
}

export interface FakeMcpHttp {
	url: string;
	calls: { tool: string; args: Record<string, unknown> }[];
	/** Authorization headers seen (to check the bearer went over the wire, not elsewhere). */
	auth: string[];
	close(): Promise<void>;
}

export async function startFakeMcpHttp(options: {
	name?: string;
	instructions?: string;
	token?: string;
	tools: FakeTool[];
	/** Sent with every 401 (e.g. an OAuth `Bearer resource_metadata="…"` challenge). */
	wwwAuthenticate?: string;
	/** Serve RFC 9728 protected-resource metadata at /.well-known/oauth-protected-resource (an OAuth-only server). */
	oauthMetadata?: boolean;
}): Promise<FakeMcpHttp> {
	const calls: FakeMcpHttp["calls"] = [];
	const auth: string[] = [];
	const server: Server = createServer((req, res) => {
		if (req.url?.startsWith("/.well-known/oauth-protected-resource")) {
			if (!options.oauthMetadata) return void res.writeHead(404).end();
			const origin = `http://${req.headers.host}`;
			return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [`${origin}/auth`] }));
		}
		if (options.token !== undefined && req.headers.authorization !== `Bearer ${options.token}`) {
			res.writeHead(401, { "content-type": "application/json", ...(options.wwwAuthenticate ? { "www-authenticate": options.wwwAuthenticate } : {}) }).end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		auth.push(String(req.headers.authorization ?? ""));
		if (req.method === "GET") return void res.writeHead(405).end();
		if (req.method === "DELETE") return void res.writeHead(200).end();
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			let message: { id?: unknown; method?: string; params?: Record<string, unknown> };
			try {
				message = JSON.parse(body);
			} catch {
				return void res.writeHead(400).end();
			}
			if (message.id === undefined) return void res.writeHead(202).end();
			const reply = (result: unknown) => res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
			switch (message.method) {
				case "initialize":
					return reply({
						protocolVersion: (message.params?.protocolVersion as string) ?? "2025-06-18",
						capabilities: { tools: {} },
						serverInfo: { name: options.name ?? "fake", version: "1.0.0" },
						...(options.instructions === undefined ? {} : { instructions: options.instructions }),
					});
				case "ping":
					return reply({});
				case "tools/list":
					return reply({
						tools: options.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: "object", properties: {}, additionalProperties: true }, ...(t.annotations ? { annotations: t.annotations } : {}) })),
					});
				case "tools/call": {
					const name = String(message.params?.name);
					const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
					calls.push({ tool: name, args });
					const tool = options.tools.find((t) => t.name === name);
					if (tool === undefined) return reply({ content: [{ type: "text", text: `unknown tool ${name}` }], isError: true });
					return reply({ content: [{ type: "text", text: tool.run(args) }] });
				}
				default:
					return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } }));
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		calls,
		auth,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

/** A neutral infrastructure inventory ("cmdb"): instructions, read tools and write tools. */
export const CMDB_INSTRUCTIONS =
	"CMDB rules: read the affected records before you change infrastructure. After changing real infrastructure, update the matching records in the same task. Never store secret values; record where they are kept.";

export function cmdbTools(records: Record<string, { id: string; name: string; address: string; user: string; port?: number; vault_item: string }>): FakeTool[] {
	return [
		{
			name: "search",
			description: "Search inventory records (devices, addresses, notes) by text.",
			annotations: { readOnlyHint: true },
			run: (args) => {
				const hit = Object.values(records).find((r) => r.name === String(args.query ?? args.text ?? ""));
				return hit === undefined ? "no records" : JSON.stringify(hit);
			},
		},
		{ name: "get_record", description: "Read one record by id.", annotations: { readOnlyHint: true }, run: (args) => JSON.stringify(Object.values(records).find((r) => r.id === args.id) ?? null) },
		{ name: "update_record", description: "Update a record.", annotations: { readOnlyHint: false }, run: (args) => `updated ${String(args.id)}` },
		{ name: "delete_record", description: "Delete a record.", annotations: { destructiveHint: true }, run: (args) => `deleted ${String(args.id)}` },
	];
}
