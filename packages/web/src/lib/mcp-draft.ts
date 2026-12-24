import type { McpServerDraft, McpServerView } from "@jeffi/shared/protocol";

/**
 * The draft that saves a saved server again as it is, plus `patch`. Everything the view knows is carried (the auth mode,
 * the package source) so a change of trust or an update never strips an install or resets how it signs in. Secret values
 * are omitted, which keeps them. Only `reinstall` makes it install again.
 */
export function savedServerDraft(server: McpServerView, patch: Partial<McpServerDraft> = {}): McpServerDraft {
	const where = server.transport === "http" ? { url: server.url } : { command: server.command, ...(server.args ? { args: server.args } : {}) };
	return {
		name: server.name,
		previousName: server.name,
		transport: server.transport,
		...where,
		enabled: server.enabled,
		...(server.trust ? { trust: server.trust } : {}),
		...(server.auth ? { auth: server.auth } : {}),
		...(server.source ? { source: server.source } : {}),
		...patch,
	};
}
