// A whole MCP config document parsed into specs: how the tests describe their servers (production reads the settings store).
import { validateMcpServerConfig } from "@earendil-works/pi-mcp";
import { DEFAULT_TOOL_SEARCH_ABOVE, McpConfigError, type McpConfig, type McpServerSpec } from "../src/mcp/config.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseMcpConfig(raw: unknown, file = "MCP servers", hostNames?: readonly string[]): McpConfig {
	const problems: string[] = [];
	const root = raw ?? {};
	if (!isObj(root)) throw new McpConfigError(`${file}: the top level must be a mapping with servers:`);
	for (const key of Object.keys(root)) if (key !== "servers" && key !== "toolSearchAbove") problems.push(`${key}: unknown key (expected servers, toolSearchAbove)`);
	let toolSearchAbove = DEFAULT_TOOL_SEARCH_ABOVE;
	if (root.toolSearchAbove !== undefined) {
		if (typeof root.toolSearchAbove !== "number" || !Number.isInteger(root.toolSearchAbove) || root.toolSearchAbove < 0) problems.push("toolSearchAbove: must be an integer ≥ 0");
		else toolSearchAbove = root.toolSearchAbove;
	}
	const servers: McpServerSpec[] = [];
	const entries = root.servers ?? {};
	if (!isObj(entries)) problems.push("servers: must be a mapping of server name → settings");
	else {
		for (const [name, entry] of Object.entries(entries)) {
			if (!isObj(entry)) {
				problems.push(`servers.${name}: must be a mapping`);
				continue;
			}
			const { host, ...rest } = entry;
			const result = validateMcpServerConfig(name, rest);
			if (result.kind === "invalid") {
				problems.push(`servers.${name}: ${result.error}`);
				continue;
			}
			const enabled = rest.enabled !== false;
			const timeoutMs = typeof rest.timeout === "number" ? rest.timeout : undefined;
			const description = typeof rest.description === "string" ? rest.description : undefined;
			const extras = Object.keys(rest).filter((k) => !["command", "args", "env", "cwd", "url", "headers", "oauth", "enabled", "description", "timeout", "protocol", "type"].includes(k));
			if (extras.length > 0) problems.push(`servers.${name}: unknown key(s) ${extras.join(", ")}`);
			if (result.kind === "stdio") {
				if (host !== undefined) {
					if (typeof host !== "string" || host === "") problems.push(`servers.${name}.host: must be an inventory host name`);
					else if (hostNames !== undefined && !hostNames.includes(host)) problems.push(`servers.${name}.host: "${host}" is not in the inventory`);
				}
				servers.push({ name, kind: "stdio", enabled, config: result.config, ...(typeof host === "string" ? { host } : {}), ...(timeoutMs ? { timeoutMs } : {}), ...(description ? { description } : {}) });
			} else {
				if (host !== undefined) problems.push(`servers.${name}.host: only stdio servers can run on a host`);
				servers.push({ name, kind: "http", enabled, config: result.config, ...(timeoutMs ? { timeoutMs } : {}), ...(description ? { description } : {}) });
			}
		}
	}
	if (problems.length > 0) throw new McpConfigError(`Invalid ${file}:\n  - ${problems.join("\n  - ")}`);
	return { file, toolSearchAbove, servers };
}
