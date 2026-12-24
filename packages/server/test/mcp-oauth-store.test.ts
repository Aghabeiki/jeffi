/**
 * Per-person OAuth state of remote MCP servers (src/store/mcp-oauth.ts, the `mcp_oauth_credentials` table).
 * Hermetic: a temp data dir (one small SQLite file) or an in-memory database.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { McpOAuthState } from "@earendil-works/pi-mcp/oauth";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { SettingsDb } from "../src/store/db.ts";
import { type McpOAuthChange, McpOAuthStore } from "../src/store/mcp-oauth.ts";

const dataDir = mkdtempSync(join(tmpdir(), "mcp-oauth-store-"));
const stores: McpOAuthStore[] = [];
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
});
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const state = (over: Partial<McpOAuthState> = {}): McpOAuthState => ({
	serverUrl: "https://mcp.example/mcp",
	clientInformation: { client_id: "cid", client_secret: "client-secret-1" },
	tokens: { access_token: "access-1", token_type: "Bearer", refresh_token: "refresh-1", id_token: "id-1" },
	tokensExpireAt: 5000,
	codeVerifier: "verifier-1",
	...over,
});

/** A store on the shared test database, emptied first (one connection per data dir, so tests would otherwise see each other's rows). */
function open(): { store: McpOAuthStore; db: DatabaseSync } {
	const store = new McpOAuthStore(dataDir, () => 1234);
	stores.push(store);
	const handle = SettingsDb.open(dataDir);
	// the store and this handle share one connection per data dir; closing the extra reference is safe
	handle.close();
	handle.db.exec("DELETE FROM mcp_oauth_credentials; DELETE FROM users");
	return { store, db: handle.db };
}

function addUser(db: DatabaseSync, id: number): void {
	db.prepare("INSERT OR IGNORE INTO users (id, username, role, created_at, updated_at) VALUES (?, ?, 'member', 0, 0)").run(id, `user${id}`);
}

describe("McpOAuthStore", () => {
	it("saves, reads back, replaces and deletes one person's state for one server", () => {
		const { store, db } = open();
		addUser(db, 11);
		addUser(db, 12);
		expect(store.get("linear", 11)).toBeUndefined();
		store.save("linear", 11, state());
		store.save("linear", 12, state({ tokens: { access_token: "access-12", token_type: "Bearer" } }));
		expect(store.get("linear", 11)).toEqual(state());
		expect(store.get("linear", 12)?.tokens?.access_token).toBe("access-12");
		expect(store.get("notion", 11)).toBeUndefined();

		store.save("linear", 11, state({ tokens: { access_token: "access-2", token_type: "Bearer" } }));
		expect(store.get("linear", 11)?.tokens?.access_token).toBe("access-2");
		expect(db.prepare("SELECT server_url, updated_at FROM mcp_oauth_credentials WHERE server_name = 'linear' AND user_id = 11").get()).toEqual({ server_url: "https://mcp.example/mcp", updated_at: 1234 });

		expect(store.listServerUsers("linear")).toEqual([11, 12]);
		expect(store.deleteUserServer("linear", 11)).toBe(true);
		expect(store.deleteUserServer("linear", 11)).toBe(false);
		expect(store.get("linear", 11)).toBeUndefined();
		expect(store.get("linear", 12)).toBeDefined();
		expect(store.listServerUsers("linear")).toEqual([12]);
	});

	it("deleteServer forgets every person's state for that server only", () => {
		const { store, db } = open();
		addUser(db, 21);
		addUser(db, 22);
		store.save("a", 21, state());
		store.save("a", 22, state());
		store.save("b", 21, state());
		expect(store.deleteServer("a")).toBe(2);
		expect(store.deleteServer("a")).toBe(0);
		expect(store.listServerUsers("a")).toEqual([]);
		expect(store.get("b", 21)).toBeDefined();
		store.deleteServer("b");
	});

	it("goes with the account (ON DELETE CASCADE)", () => {
		const { store, db } = open();
		addUser(db, 31);
		addUser(db, 32);
		store.save("cascade", 31, state());
		store.save("cascade", 32, state());
		db.prepare("DELETE FROM users WHERE id = 31").run();
		expect(store.get("cascade", 31)).toBeUndefined();
		expect(store.listServerUsers("cascade")).toEqual([32]);
		expect(() => store.save("cascade", 999, state())).toThrow(/FOREIGN KEY/);
		store.deleteServer("cascade");
	});

	it("lists every secret value for redaction: tokens, client secret and PKCE verifier, once each", () => {
		const { store, db } = open();
		addUser(db, 41);
		addUser(db, 42);
		store.save("secrets", 41, state());
		store.save("secrets", 42, state({ clientInformation: { client_id: "cid", client_secret: "client-secret-1" }, tokens: { access_token: "access-42", token_type: "Bearer" }, codeVerifier: undefined }));
		expect(store.allSecretValues().sort()).toEqual(["access-1", "access-42", "client-secret-1", "id-1", "refresh-1", "verifier-1"]);
		store.deleteServer("secrets");
		expect(store.allSecretValues()).toEqual([]);
	});

	it("treats a damaged row as signed out and keeps listing the others", () => {
		const { store, db } = open();
		addUser(db, 51);
		addUser(db, 52);
		store.save("damaged", 51, state());
		db.prepare("INSERT INTO mcp_oauth_credentials (server_name, user_id, server_url, state_json, updated_at) VALUES ('damaged', 52, 'u', '{not json', 0)").run();
		expect(store.get("damaged", 52)).toBeUndefined();
		expect(store.allSecretValues()).toContain("access-1");
		store.deleteServer("damaged");
	});

	it("tells listeners about writes after they commit, until unsubscribed", () => {
		const { store, db } = open();
		addUser(db, 61);
		const seen: McpOAuthChange[] = [];
		const off = store.onChange((change) => seen.push(change));
		store.save("events", 61, state());
		store.deleteUserServer("events", 61);
		store.deleteUserServer("events", 61);
		store.save("events", 61, state());
		store.deleteServer("events");
		off();
		store.save("events", 61, state());
		expect(seen).toEqual([
			{ serverName: "events", userId: 61 },
			{ serverName: "events", userId: 61 },
			{ serverName: "events", userId: 61 },
			{ serverName: "events", userId: undefined },
		]);
		store.deleteServer("events");
	});
});

