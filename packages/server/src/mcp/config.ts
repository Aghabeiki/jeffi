/**
 * The shape of an MCP server definition and its validator. The owner's servers are added in Settings → MCP servers
 * (src/mcp/ui-store.ts); this validator also builds the servers fixed in code that tests inject (`BrainOverrides.mcp`).
 * There is no MCP config file; values are used as written and never logged.
 */
import type { McpHttpAuthMode, McpSourceSpec, McpTrustMode } from "@jeffi/shared/protocol";
import { type McpClient, type McpHttpServerConfig, type McpStdioServerConfig, type Tool as McpTool } from "@earendil-works/pi-mcp";

export const DEFAULT_TOOL_SEARCH_ABOVE = 0;
/** The built-in Web access server (src/mcp/web-access.ts): its name is reserved. */
export const WEB_ACCESS_SERVER = "web_access";

/** The OAuth client settings of an http server whose `auth` is `oauth` (the client secret is a stored secret; tokens are never here). */
export interface McpOAuthSpec {
	clientId?: string;
	clientSecret?: string;
	scope?: string;
	authServerMetadataUrl?: string;
}

interface McpSpecBase {
	name: string;
	enabled: boolean;
	timeoutMs?: number;
	description?: string;
	trust?: McpTrustMode;
	/** Tools of the server that are not registered (the built-in web access hides its search tools while search is off). */
	excludeTools?: readonly string[];
	/** Register the tools directly in the tool list instead of behind `tool_search`. */
	eager?: boolean;
	/** An admin opened the server to household chats: everyone there uses it with its stored credentials. */
	household?: boolean;
}

export type McpServerSpec =
	| (McpSpecBase & { kind: "stdio"; config: McpStdioServerConfig; host?: string; /** Installed on the daemon from this source (src/mcp/installer.ts). */ source?: McpSourceSpec })
	| (McpSpecBase & {
			kind: "http";
			config: McpHttpServerConfig;
			/** `oauth`: each person signs in and a call uses the caller's own connection (`McpOAuthClients`); no anonymous connection is made. */
			auth?: McpHttpAuthMode;
			oauth?: McpOAuthSpec;
			/** Tools an OAuth server offered when someone last signed in: known on a cold boot, before anybody has. */
			cachedTools?: readonly McpTool[];
	  });

/**
 * Per-person connections to the OAuth servers (src/mcp/oauth.ts). Structural: the manager only needs these three calls.
 * `clientFor` throws an error named `McpOAuthSignInRequired` when the person must sign in.
 */
export interface McpOAuthClients {
	/** A connected client for (server, user), created lazily and pooled. */
	clientFor(server: { name: string; url: string; timeoutMs?: number }, userId: number, signal?: AbortSignal): Promise<McpClient>;
	/** The person may use this server's tools (admin or member, not restricted, enabled account). */
	mayUse(userId: number): boolean;
	/** Drop pooled clients (and with purge: stored sign-ins) of a server: removed, renamed, URL or auth mode changed. */
	forget(server: string, options?: { purge?: boolean }): Promise<void>;
}

export interface McpConfig {
	file?: string;
	toolSearchAbove: number;
	servers: McpServerSpec[];
}

export class McpConfigError extends Error {
	override name = "McpConfigError";
}

/**
 * A tool that says both "read-only" and "destructive" is destructive: every reader of the hints (the guard's floor, the
 * trust default, the policy suggestion, the listings) then agrees, because the contradiction is gone before any of them looks.
 */
export function consistentHints(tool: McpTool): McpTool {
	return tool.annotations?.destructiveHint === true && tool.annotations.readOnlyHint === true ? { ...tool, annotations: { ...tool.annotations, readOnlyHint: false } } : tool;
}
