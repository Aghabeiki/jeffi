import type { McpServerDraft, McpServerView } from "@jeffi/shared/protocol";

/**
 * The draft that saves a saved server again as it is, plus `patch` (an update, a switch to sign-in). The auth mode and the
 * package source are carried so neither is lost. The address, command, arguments and secret values are omitted, which
 * keeps them: the view hides what is secret in them. Only `reinstall` makes it install again.
 */
export function savedServerDraft(server: McpServerView, patch: Partial<McpServerDraft> = {}): McpServerDraft {
	return {
		name: server.name,
		previousName: server.name,
		transport: server.transport,
		enabled: server.enabled,
		...(server.trust ? { trust: server.trust } : {}),
		...(server.auth ? { auth: server.auth } : {}),
		...(server.source ? { source: server.source } : {}),
		...patch,
	};
}
