/**
 * Per-person OAuth sign-in state for remote MCP servers, in `mcp_oauth_credentials` of `<data>/jeffi.sqlite`
 * (`mcp_oauth_credentials`): one row per (server name, person) holding pi-mcp's `McpOAuthState` (client information, tokens,
 * PKCE verifier, discovery) as JSON. Nothing here is ever sent to the browser. A person's rows go with the account
 * (ON DELETE CASCADE); a server's rows go with `deleteServer` (the server was removed or its URL changed).
 *
 * `allSecretValues` feeds the guard's known-secret redaction (a token echoed by a tool result is masked), and
 * `onChange` tells the owner of that list to refresh it.
 */
import type { DatabaseSync } from "node:sqlite";
import type { McpOAuthState } from "@earendil-works/pi-mcp/oauth";
import { SettingsDb } from "./db.ts";

export interface McpOAuthChange {
	serverName: string;
	/** Undefined: every person's state for the server. */
	userId: number | undefined;
}

export class McpOAuthStore {
	readonly #handle: SettingsDb;
	readonly #db: DatabaseSync;
	readonly #now: () => number;
	readonly #listeners = new Set<(change: McpOAuthChange) => void>();

	constructor(dataDir: string, now: () => number = Date.now) {
		this.#handle = SettingsDb.open(dataDir);
		this.#db = this.#handle.db;
		this.#now = now;
	}

	close(): void {
		this.#handle.close();
	}

	/** The state saved for this person and server; undefined when none (or the row is unreadable, which means signed out). */
	get(serverName: string, userId: number): McpOAuthState | undefined {
		const row = this.#db.prepare("SELECT state_json FROM mcp_oauth_credentials WHERE server_name = ? AND user_id = ?").get(serverName, userId) as { state_json: string } | undefined;
		return row === undefined ? undefined : parseState(row.state_json);
	}

	/** Replace the state (the server URL is the state's own `serverUrl`). */
	save(serverName: string, userId: number, state: McpOAuthState): void {
		this.#db
			.prepare(
				`INSERT INTO mcp_oauth_credentials (server_name, user_id, server_url, state_json, updated_at) VALUES (?, ?, ?, ?, ?)
				ON CONFLICT (server_name, user_id) DO UPDATE SET server_url = excluded.server_url, state_json = excluded.state_json, updated_at = excluded.updated_at`,
			)
			.run(serverName, userId, state.serverUrl, JSON.stringify(state), this.#now());
		this.#emit({ serverName, userId });
	}

	/** Sign one person out of one server. Returns whether there was a state to remove. */
	deleteUserServer(serverName: string, userId: number): boolean {
		const removed = Number(this.#db.prepare("DELETE FROM mcp_oauth_credentials WHERE server_name = ? AND user_id = ?").run(serverName, userId).changes) > 0;
		if (removed) this.#emit({ serverName, userId });
		return removed;
	}

	/** Forget every person's state for a server (removed, renamed or pointed at another URL). Returns how many rows went. */
	deleteServer(serverName: string): number {
		const removed = Number(this.#db.prepare("DELETE FROM mcp_oauth_credentials WHERE server_name = ?").run(serverName).changes);
		if (removed > 0) this.#emit({ serverName, userId: undefined });
		return removed;
	}

	/** The ids of the people who have a saved state for the server, oldest account first. */
	listServerUsers(serverName: string): number[] {
		return (this.#db.prepare("SELECT user_id FROM mcp_oauth_credentials WHERE server_name = ? ORDER BY user_id").all(serverName) as { user_id: number }[]).map((r) => Number(r.user_id));
	}

	/** Every stored secret value (access, refresh and id tokens, client secrets, PKCE verifiers), for redaction. */
	allSecretValues(): string[] {
		const values = new Set<string>();
		for (const row of this.#db.prepare("SELECT state_json FROM mcp_oauth_credentials").all() as { state_json: string }[]) {
			const state = parseState(row.state_json);
			if (state === undefined) continue;
			const info = state.clientInformation as { client_secret?: string } | undefined;
			for (const value of [state.tokens?.access_token, state.tokens?.refresh_token, state.tokens?.id_token, info?.client_secret, state.codeVerifier]) {
				if (typeof value === "string" && value !== "") values.add(value);
			}
		}
		return [...values];
	}

	/** Called after every write. Returns the unsubscribe. */
	onChange(listener: (change: McpOAuthChange) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(change: McpOAuthChange): void {
		for (const listener of this.#listeners) listener(change);
	}
}

function parseState(text: string): McpOAuthState | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && typeof (value as { serverUrl?: unknown }).serverUrl === "string" ? (value as McpOAuthState) : undefined;
	} catch {
		// a damaged row is the same as no sign-in: the person signs in again, which replaces it
		return undefined;
	}
}
