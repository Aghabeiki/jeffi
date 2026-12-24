/**
 * The transport an MCP server connects over: Streamable HTTP, a stdio process on the daemon (with a scrubbed environment,
 * src/mcp/child-env.ts), or a process on an inventory host through pi-env's openProcess.
 */
import { isAbsolute } from "node:path";
import { openProcess } from "@earendil-works/pi-env";
import { type McpTransport, PipeTransport, StdioTransport, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import type { HostManager } from "../hosts/manager.ts";
import { mcpChildEnv } from "./child-env.ts";
import { McpConfigError, type McpServerSpec } from "./config.ts";
import type { McpInstaller } from "./installer.ts";
import { pathExists } from "../store/exists.ts";

export interface TransportDeps {
	hosts: HostManager | undefined;
	installer: McpInstaller | undefined;
	dataDir: string | undefined;
	env: NodeJS.ProcessEnv | undefined;
}

export async function createTransport(spec: McpServerSpec, deps: TransportDeps): Promise<McpTransport> {
	const where = `MCP server ${spec.name}`;
	if (spec.kind === "http") {
		const headers = spec.config.headers as Record<string, string> | undefined;
		return new StreamableHttpTransport({ url: String(spec.config.url), ...(headers ? { headers } : {}) });
	}
	let command = spec.config.command;
	let args = (spec.config.args ?? []).map((a) => String(a));
	const own = spec.config.env as Record<string, string> | undefined;
	const cwd = spec.config.cwd;
	if (spec.host !== undefined) {
		const hosts = deps.hosts;
		if (hosts === undefined) throw new McpConfigError(`${where}.host: no host manager`);
		const connection = await hosts.connection(spec.host);
		if (connection === undefined) throw new McpConfigError(`${where}.host: ${spec.host} has no SSH connection (only real hosts can run MCP servers)`);
		const host = spec.host;
		return new PipeTransport({
			open: (handlers) => openProcess(connection, { cwd: cwd ?? hosts.cwd(host) ?? ".", argv: [command, ...args], ...(own ? { env: own } : {}), ...handlers }),
		});
	}
	if (spec.source !== undefined) {
		const installed = (await deps.installer?.matches(spec.name, spec.source)) ? await deps.installer?.installed(spec.name) : undefined;
		if (installed === undefined) throw new McpConfigError("not installed on disk — Update to install");
		command = installed.command;
		args = installed.args;
	}
	if (isAbsolute(command) && !(await pathExists(command))) throw new McpConfigError(`${command} does not exist on this machine`);
	// Never the daemon's own environment (it holds the Supervisor token): an allowlist, a private config and cache directory, the server's own values.
	const env = await mcpChildEnv(spec.name, { ...(deps.dataDir === undefined ? {} : { dataDir: deps.dataDir }), ...(deps.env ? { env: deps.env } : {}), ...(own ? { own } : {}) });
	return new StdioTransport({ command, args, inheritEnv: false, env, ...(cwd ? { cwd } : {}), stderr: "pipe" });
}
