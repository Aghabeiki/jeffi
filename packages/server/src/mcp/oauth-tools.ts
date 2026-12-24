/**
 * Which connection an OAuth MCP server's tool call runs on: the one of the person whose run it is, never another's. A call
 * with no person (an unattended run nobody owns, a room satellite no one is linked to), from a person who may not use
 * OAuth servers, or from one who has not signed in is refused with words the model passes on; nothing falls back to
 * anybody else's sign-in.
 */
import type { McpClient } from "@earendil-works/pi-mcp";
import type { McpOAuthClients } from "./config.ts";

export type OAuthTarget = { client: McpClient } | { refusal: string; authRequired?: boolean };

/**
 * `McpOAuthSignInRequired` (src/mcp/oauth.ts) and pi-mcp's `McpOAuthAuthorizationRequiredError` (thrown by a pooled
 * transport's authProvider when token refresh fails or the server demands more scope) are recognised by name, so this
 * module does not import src/mcp/oauth.ts.
 */
export function isSignInRequired(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
		if (current.name === "McpOAuthSignInRequired" || current.name === "McpOAuthAuthorizationRequiredError") return true;
		current = current.cause;
	}
	return false;
}

export const SIGN_IN_PATH = "Settings → Account → Connected services";

export function signInRefusal(serverName: string): { refusal: string; authRequired: true } {
	return { refusal: `${serverName} needs you to sign in (${SIGN_IN_PATH}).`, authRequired: true };
}

export async function oauthTarget(
	oauth: McpOAuthClients | undefined,
	server: { name: string; url: string; timeoutMs?: number },
	userId: number | undefined,
	signal?: AbortSignal,
): Promise<OAuthTarget> {
	if (oauth === undefined) return { refusal: `"${server.name}" needs OAuth sign-in, which is not available here.` };
	if (userId === undefined) return { refusal: `"${server.name}" signs in per person, and this run has no signed-in person (a room satellite needs a person linked to it).` };
	if (!oauth.mayUse(userId)) return { refusal: `"${server.name}" is not available to this account.` };
	try {
		return { client: await oauth.clientFor(server, userId, signal) };
	} catch (error) {
		if (isSignInRequired(error)) return signInRefusal(server.name);
		throw error;
	}
}

