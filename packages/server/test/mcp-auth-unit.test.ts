/** Remote MCP servers that sign in per person (auth modes, OAuth settings, tool calls on the caller's own connection) and servers Jeffi manages itself. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServerDraft } from "@jeffi/shared/protocol";
import type { McpClient, Tool as McpTool } from "@earendil-works/pi-mcp";
import { McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type McpOAuthClients, type McpServerSpec } from "../src/mcp/config.ts";
import { McpManager } from "../src/mcp/manager.ts";
import { MCP_OUTPUT_TOOL, outputReadExtension, pruneMcpOutputs, removeSavedOutputs } from "../src/mcp/outputs.ts";
import { adaptTool } from "../src/mcp/tool-adapter.ts";
import { createAfterToolHook } from "../src/approvals/after-tool.ts";
import { redactKeyShapes, redactText } from "../src/guard/redact.ts";
import type { Guard } from "../src/guard/types.ts";
import { SecretMask } from "../src/vault/mask.ts";
import { MCP_SECTION, McpUiError, McpUiStore, specFrom, validateStoredServer } from "../src/mcp/ui-store.ts";
import { SettingsStore } from "../src/store/settings.ts";

let dir: string;
let settings: SettingsStore;
let store: McpUiStore;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jeffi-mcp-auth-"));
	settings = SettingsStore.open(dir);
	store = new McpUiStore(settings);
});
afterEach(() => {
	settings.close();
	rmSync(dir, { recursive: true, force: true });
});

const SECRET_NAME = (server: string) => `mcp/${server}/oauth/client_secret`;
const oauthDraft = (extra: Partial<McpServerDraft> = {}): McpServerDraft => ({ name: "notes", transport: "http", url: "https://mcp.example/mcp", auth: "oauth", oauth: { clientId: "client-1", clientSecret: "s3cret-value", scope: "read write" }, ...extra });
const tool = (name: string, annotations?: McpTool["annotations"]): McpTool => ({ name, description: `${name} tool`, inputSchema: { type: "object", properties: {} }, ...(annotations ? { annotations } : {}) }) as McpTool;

describe("authentication of a remote server in the store", () => {
	it("keeps `headers` for servers saved before the auth field, and `none` clears them", () => {
		const legacy = store.save({ name: "old", transport: "http", url: "https://x.example/mcp", headers: { Authorization: "Bearer t" } }, []);
		expect(legacy).toMatchObject({ auth: "headers", headerNames: ["Authorization"] });
		expect(store.save({ name: "old", transport: "http", url: "https://x.example/mcp", auth: "none", previousName: "old" }, [])).toMatchObject({ auth: "none", headerNames: [] });
		expect(settings.secrets.names("mcp/old/")).toEqual([]);
		expect(store.save({ name: "plain", transport: "http", url: "https://y.example/mcp" }, [])).toMatchObject({ auth: "none" });
	});

	it("stores OAuth settings in the section and the client secret as a write-only secret", () => {
		const server = store.save(oauthDraft(), []);
		expect(server).toMatchObject({ auth: "oauth", oauth: { clientId: "client-1", scope: "read write" }, headerNames: [] });
		expect(JSON.stringify(settings.value(MCP_SECTION))).not.toContain("s3cret-value");
		expect(settings.secrets.get(SECRET_NAME("notes"))).toBe("s3cret-value");
		expect(store.hasOAuthSecret("notes")).toBe(true);
		expect(specFrom(server, {}, {}, "s3cret-value")).toMatchObject({ kind: "http", auth: "oauth", oauth: { clientId: "client-1", clientSecret: "s3cret-value", scope: "read write" } });
	});

	it("keeps the client secret across edits and renames, and removes it only when told to", () => {
		store.save(oauthDraft(), []);
		store.save({ ...oauthDraft({ trust: "readonly-hints", previousName: "notes" }), oauth: undefined }, []);
		expect(settings.secrets.get(SECRET_NAME("notes"))).toBe("s3cret-value");
		expect(store.get("notes")?.oauth).toEqual({ clientId: "client-1", scope: "read write" });
		store.save({ ...oauthDraft({ name: "renamed", previousName: "notes" }), oauth: { scope: "read" } }, []);
		expect(settings.secrets.get(SECRET_NAME("renamed"))).toBe("s3cret-value");
		expect(settings.secrets.get(SECRET_NAME("notes"))).toBeUndefined();
		store.save({ ...oauthDraft({ name: "renamed", previousName: "renamed" }), oauth: { clientSecret: null } }, []);
		expect(store.hasOAuthSecret("renamed")).toBe(false);
		expect(store.get("renamed")?.oauth).toEqual({ clientId: "client-1", scope: "read" });
		store.remove("renamed");
		expect(settings.secrets.names("mcp/")).toEqual([]);
	});

	it("refuses a secret without a client ID and bad OAuth settings (including non-HTTPS non-loopback metadata URLs)", () => {
		expect(() => store.save({ ...oauthDraft(), oauth: { clientSecret: "x" } }, [])).toThrow(/needs the client ID/);
		expect(() => store.save({ ...oauthDraft(), oauth: { authServerMetadataUrl: "ftp://x" } }, [])).toThrow(McpUiError);
		expect(() => store.save({ ...oauthDraft(), oauth: { authServerMetadataUrl: "http://remote.example/.well-known/oauth-authorization-server" } }, [])).toThrow(McpUiError);
		expect(() => store.save({ ...oauthDraft(), oauth: { authServerMetadataUrl: "https://[bad" } }, [])).toThrow(McpUiError);
		expect(() => validateStoredServer({ name: "imp", transport: "http", url: "https://mcp.example/mcp", auth: "oauth", oauth: { authServerMetadataUrl: "http://remote.example/meta" } }, [])).toThrow(McpUiError);
		expect(store.save({ ...oauthDraft(), oauth: { clientId: "c", authServerMetadataUrl: "http://127.0.0.1:8080/.well-known/oauth-authorization-server" } }, []).oauth?.authServerMetadataUrl).toBe("http://127.0.0.1:8080/.well-known/oauth-authorization-server");
		expect(() => store.save({ ...oauthDraft(), oauth: { clientId: "has space" } }, [])).toThrow(McpUiError);
		expect(() => store.save({ name: "x", transport: "http", url: "https://x.example", auth: "basic" as never }, [])).toThrow(/auth must be/);
	});

	it("remembers the tools an OAuth server offered, until its address, client, or metadata URL changes", () => {
		store.save(oauthDraft({ oauth: { clientId: "client-1", authServerMetadataUrl: "https://auth-a.example/meta" } }), []);
		store.setCachedTools("notes", [tool("search"), tool("create", { readOnlyHint: false })]);
		expect(store.get("notes")?.cachedTools?.map((t) => t.name)).toEqual(["search", "create"]);
		store.save(oauthDraft({ previousName: "notes", trust: "readonly-all", oauth: { clientId: "client-1", authServerMetadataUrl: "https://auth-a.example/meta" } }), []);
		expect(store.get("notes")?.cachedTools).toHaveLength(2);
		expect(specFrom(store.get("notes")!, {}, {}, "s")).toMatchObject({ cachedTools: [{ name: "search" }, { name: "create" }] });
		store.save(oauthDraft({ previousName: "notes", oauth: { clientId: "client-1", authServerMetadataUrl: "https://auth-b.example/meta" } }), []);
		expect(store.get("notes")?.cachedTools).toBeUndefined();
		store.setCachedTools("notes", [tool("search")]);
		store.save(oauthDraft({ previousName: "notes", url: "https://other.example/mcp" }), []);
		expect(store.get("notes")?.cachedTools).toBeUndefined();
		store.setCachedTools("notes", []);
		expect(store.get("notes")?.cachedTools).toBeUndefined();
		store.save({ name: "plain", transport: "http", url: "https://y.example/mcp" }, []);
		store.setCachedTools("plain", [tool("x")]);
		expect(store.get("plain")?.cachedTools).toBeUndefined();
	});

	it("keeps the names of fixed and built-in servers, and of servers sharing a tool namespace, out of reach", () => {
		const reserved = ["web_access", "grafana"];
		expect(() => store.save({ name: "web_access", transport: "http", url: "https://x.example" }, reserved)).toThrow(/fixed server/);
		expect(() => store.save({ name: "web-access", transport: "http", url: "https://x.example" }, reserved)).toThrow(/fixed server/);
		store.save({ name: "a-b", transport: "http", url: "https://x.example" }, reserved);
		expect(() => store.save({ name: "a_b", transport: "http", url: "https://x.example" }, reserved)).toThrow(/share its tool names/);
		expect(() => validateStoredServer({ name: "web-access", transport: "http", url: "https://x.example" }, reserved)).toThrow(/fixed server/);
	});

	it("saves a server installed from a source with what the install left, and checks an imported one", () => {
		const outcome = { installed: { source: "npm:@acme/mcp@1.0.0", version: "1.0.0", bin: "acme", installedAt: 5 }, command: "node", args: ["/data/mcp/installed/acme/cli.js"], suggestedEnv: ["ACME_TOKEN"] };
		const draft: McpServerDraft = { name: "acme", transport: "stdio", source: { source: "npm:@acme/mcp@1.0.0", bin: "acme" }, env: { ACME_TOKEN: "t" } };
		expect(store.resolve(draft, []).server).toMatchObject({ command: "node", args: [] }); // checked before installing
		const saved = store.save(draft, [], outcome);
		expect(saved).toMatchObject({ command: "node", args: ["/data/mcp/installed/acme/cli.js"], source: { source: "npm:@acme/mcp@1.0.0", bin: "acme" }, installed: outcome.installed, suggestedEnv: ["ACME_TOKEN"], envNames: ["ACME_TOKEN"] });
		expect(specFrom(saved, {}, { ACME_TOKEN: "t" })).toMatchObject({ kind: "stdio", source: { source: "npm:@acme/mcp@1.0.0" }, config: { command: "node" } });
		expect(() => store.save({ ...draft, name: "bad", source: { source: "npm:-x" } }, [])).toThrow(/dash|not an npm/);
		// An exported section carries the source; the program is not on the new machine, the entry is still valid.
		const imported = validateStoredServer({ ...saved, command: undefined, args: undefined, suggestedEnv: ["GOOD_KEY", "bad name", 5] }, []);
		expect(imported).toMatchObject({ source: { source: "npm:@acme/mcp@1.0.0", bin: "acme" }, installed: outcome.installed, suggestedEnv: ["GOOD_KEY"] });
		expect(() => validateStoredServer({ name: "x", transport: "stdio", source: { source: "pypi:a b" } }, [])).toThrow(/spaces/);
		expect(() => validateStoredServer({ name: "x", transport: "stdio" }, [])).toThrow(/command is required/);
		// Trims empty bin to undefined and rejects invalid non-empty bin before installing.
		expect(store.resolve({ name: "emptybin", transport: "stdio", source: { source: "npm:tool", bin: "   " } }, []).server.source).toEqual({ source: "npm:tool" });
		expect(store.resolve({ name: "trimbin", transport: "stdio", source: { source: "npm:tool", bin: " my-tool " } }, []).server.source).toEqual({ source: "npm:tool", bin: "my-tool" });
		for (const badBin of [".", "..", "../evil", "sub/bin", "bad bin"]) {
			expect(() => store.resolve({ name: "badbin", transport: "stdio", source: { source: "npm:tool", bin: badBin } }, []), badBin).toThrow(McpUiError);
			expect(() => validateStoredServer({ name: "badbin", transport: "stdio", source: { source: "npm:tool", bin: badBin } }, []), badBin).toThrow(McpUiError);
		}
	});

	it("filters specs strictly to declared headerNames/envNames, drops headers for none/oauth, and carries auth on HTTP specs", () => {
		// Simulate orphaned secret rows left over after a settings import.
		settings.secrets.set("mcp/api/header/Authorization", "Bearer keep");
		settings.secrets.set("mcp/api/header/X-Orphan", "leaked");
		settings.secrets.set("mcp/local/env/KEEP_KEY", "k1");
		settings.secrets.set("mcp/local/env/ORPHAN_KEY", "leaked-env");

		const headersSpec = store.spec({ name: "api", transport: "http", url: "https://api.example/mcp", auth: "headers", headerNames: ["Authorization"], envNames: [], enabled: true });
		expect(headersSpec).toMatchObject({ kind: "http", auth: "headers", config: { url: "https://api.example/mcp", headers: { Authorization: "Bearer keep" } } });
		if (headersSpec.kind !== "http") throw new Error("http expected");
		expect(headersSpec.config.headers).toEqual({ Authorization: "Bearer keep" });

		for (const auth of ["none", "oauth"] as const) {
			const noHeaderSpec = store.spec({ name: "api", transport: "http", url: "https://api.example/mcp", auth, headerNames: ["Authorization"], envNames: [], enabled: true });
			expect(noHeaderSpec).toMatchObject({ kind: "http", auth });
			if (noHeaderSpec.kind !== "http") throw new Error("http expected");
			expect(noHeaderSpec.config.headers).toBeUndefined();
		}

		const stdioSpec = store.spec({ name: "local", transport: "stdio", command: "node", args: ["a.js"], headerNames: [], envNames: ["KEEP_KEY"], enabled: true });
		if (stdioSpec.kind !== "stdio") throw new Error("stdio expected");
		expect(stdioSpec.config.env).toEqual({ KEEP_KEY: "k1" });
	});
});

/** A registry that keeps the extensions installed, by name. */
function fakeRegistry() {
	const installed = new Map<string, { name: string; tools: { name: string; deferred?: boolean; execute: (args: unknown, api: unknown, context: unknown) => Promise<{ output: { text: string }[]; isError?: boolean; details?: { info?: { mcp?: Record<string, unknown> } } }> }[] }>();
	return { registry: { install: (e: never) => installed.set((e as { name: string }).name, e), uninstall: (e: never) => installed.delete((e as { name: string }).name) } as never, installed };
}

const run = (userId?: number) => ({ memo: async () => (userId === undefined ? { entry: 1 } : { entry: 1, userId }) });

class SignInRequired extends Error {
	override name = "McpOAuthSignInRequired";
}

function fakeOAuth(options: { allowed?: (userId: number) => boolean; signedIn?: (userId: number) => boolean; tools?: McpTool[] } = {}) {
	const calls: string[] = [];
	const forgotten: { server: string; purge?: boolean }[] = [];
	const oauth: McpOAuthClients = {
		async clientFor(server, userId) {
			calls.push(`clientFor ${server.name} ${userId}`);
			if (options.signedIn?.(userId) === false) throw new SignInRequired("sign in");
			return {
				instructions: "use it well",
				listTools: async () => options.tools ?? [],
				callTool: async (name: string, args: unknown) => ({ content: [{ type: "text", text: `${name} for user ${userId}: ${JSON.stringify(args)}` }] }),
			} as unknown as McpClient;
		},
		mayUse: (userId) => options.allowed?.(userId) ?? true,
		async forget(server, opts) {
			forgotten.push({ server, ...(opts?.purge === undefined ? {} : { purge: opts.purge }) });
		},
	};
	return { oauth, calls, forgotten };
}

const oauthSpec = (over: Partial<Extract<McpServerSpec, { kind: "http" }>> = {}): McpServerSpec => ({ name: "notes", kind: "http", enabled: true, auth: "oauth", oauth: { clientId: "c" }, config: { url: "https://mcp.example/mcp" } as never, ...over });

function manager(registry: never, spec: McpServerSpec | undefined, extra: { oauth?: McpOAuthClients; cacheTools?: (server: string, tools: readonly McpTool[]) => void } = {}) {
	return new McpManager({ redact: (text) => text, config: { toolSearchAbove: 0, servers: [] }, registry, ...(spec ? { uiServers: [spec] } : {}), baseToolCount: () => 0, ...extra });
}

describe("an OAuth server in the manager", () => {
	it("needs a sign-in until a tool list is known, and never connects anonymously", async () => {
		const { registry, installed } = fakeRegistry();
		const { oauth, calls } = fakeOAuth();
		const mcp = manager(registry, oauthSpec(), { oauth });
		mcp.start();
		await mcp.ready();
		expect(mcp.list()).toEqual([{ name: "notes", transport: "http", status: "needs_auth", tools: 0, origin: "ui" }]);
		expect(installed.size).toBe(0);
		expect(calls).toEqual([]);
		await mcp.close();
	});

	it("registers the remembered tools on a cold boot and runs each call on the caller's own connection", async () => {
		const { registry, installed } = fakeRegistry();
		const { oauth, calls } = fakeOAuth({ allowed: (id) => id !== 9, signedIn: (id) => id !== 3 });
		const mcp = manager(registry, oauthSpec({ cachedTools: [tool("search")] } as never), { oauth });
		mcp.start();
		expect(mcp.list()[0]).toMatchObject({ status: "connected", tools: 1 });
		expect(mcp.isOAuthTool("mcp__notes__search")).toBe(true);
		expect(mcp.isOAuthTool("mcp__other__search")).toBe(false);
		const call = (userId?: number) => installed.get("mcp:notes")!.tools[0]!.execute({ q: "x" }, run(userId), {});
		const one = await call(1);
		const two = await call(2);
		expect(one.output[0]!.text).toContain('search for user 1: {"q":"x"}');
		expect(two.output[0]!.text).toContain("search for user 2");
		expect(calls).toEqual(["clientFor notes 1", "clientFor notes 2"]);
		await mcp.close();
	});

	it("refuses with words, not another person's tokens: no person, not allowed, not signed in", async () => {
		const { registry, installed } = fakeRegistry();
		const { oauth, calls } = fakeOAuth({ allowed: (id) => id !== 9, signedIn: (id) => id !== 3 });
		const mcp = manager(registry, oauthSpec({ cachedTools: [tool("search")] } as never), { oauth });
		mcp.start();
		const call = (userId?: number) => installed.get("mcp:notes")!.tools[0]!.execute({}, run(userId), {});
		const none = await call(undefined);
		expect(none).toMatchObject({ isError: true });
		expect(none.output[0]!.text).toMatch(/no signed-in person/);
		expect(calls).toEqual([]);
		expect((await call(9)).output[0]!.text).toMatch(/not available to this account/);
		const signIn = await call(3);
		expect(signIn).toMatchObject({ isError: true, details: { info: { mcp: { server: "notes", tool: "search", authRequired: true } } } });
		expect(signIn.output[0]!.text).toBe("notes needs you to sign in (Settings → Account → Connected services).");
		const noOauth = manager(fakeRegistry().registry, oauthSpec({ cachedTools: [tool("search")] } as never));
		noOauth.start();
		await expect(noOauth.refreshOAuthTools("notes", 1)).resolves.toBeUndefined();
		await mcp.close();
		await noOauth.close();
	});

	it("lists the tools through the first person who signs in, keeps them for a cold boot, and never loses one another person's list lacked", async () => {
		const { registry, installed } = fakeRegistry();
		let tools = [tool("search", { readOnlyHint: true }), tool("delete", { destructiveHint: true })];
		const cached: McpTool[][] = [];
		const { oauth } = fakeOAuth();
		const listing: McpOAuthClients = { ...oauth, clientFor: async () => ({ instructions: "hi", listTools: async () => tools }) as unknown as McpClient };
		const mcp = manager(registry, oauthSpec(), { oauth: listing, cacheTools: (_s, t) => cached.push([...t]) });
		mcp.start();
		await mcp.refreshOAuthTools("notes", 1);
		expect(mcp.list()[0]).toMatchObject({ status: "connected", tools: 2 });
		expect([...installed.keys()]).toEqual(["mcp:notes"]);
		expect(cached.at(-1)!.map((t) => t.name)).toEqual(["search", "delete"]);
		expect(mcp.floor("mcp__notes__delete")).toBe("destructive");
		tools = [tool("search"), tool("extra")];
		await mcp.refreshOAuthTools("notes", 2);
		expect(mcp.toolNames("notes").sort()).toEqual(["mcp__notes__delete", "mcp__notes__extra", "mcp__notes__search"]);
		await mcp.close();
	});

	it("returns a calm authRequired refusal when a pooled client raises an OAuth authorization error during callTool or listTools", async () => {
		const { registry, installed } = fakeRegistry();
		let throwInCall: Error = new McpOAuthAuthorizationRequiredError();
		let throwInList = true;
		const pooled: McpOAuthClients = {
			clientFor: async () =>
				({
					listTools: async () => {
						if (throwInList) throw new McpOAuthAuthorizationRequiredError();
						return [tool("search")];
					},
					callTool: async () => {
						throw throwInCall;
					},
				}) as unknown as McpClient,
			mayUse: () => true,
			forget: async () => undefined,
		};
		const mcp = manager(registry, oauthSpec({ cachedTools: [tool("search")] } as never), { oauth: pooled });
		mcp.start();
		await expect(mcp.refreshOAuthTools("notes", 1)).resolves.toBeUndefined();
		expect(mcp.list()[0]!.lastError).toBeUndefined();

		const exec = () => installed.get("mcp:notes")!.tools[0]!.execute({}, run(1), {});
		const expired = await exec();
		expect(expired).toMatchObject({ isError: true, details: { info: { mcp: { server: "notes", tool: "search", authRequired: true } } } });
		expect(expired.output[0]!.text).toBe("notes needs you to sign in (Settings → Account → Connected services).");

		throwInCall = new Error("transport failed", { cause: new McpOAuthAuthorizationRequiredError() });
		expect(await exec()).toMatchObject({ isError: true, details: { info: { mcp: { server: "notes", tool: "search", authRequired: true } } } });

		throwInCall = new SignInRequired("lane C sign-in required");
		expect(await exec()).toMatchObject({ isError: true, details: { info: { mcp: { server: "notes", tool: "search", authRequired: true } } } });
		await mcp.close();
	});

	it("forgets sign-ins when the server goes, moves, or changes its auth, client or metadata URL; not for a scope or a secret", async () => {
		const { registry } = fakeRegistry();
		const { oauth, forgotten } = fakeOAuth();
		const mcp = manager(registry, oauthSpec({ oauth: { clientId: "c", authServerMetadataUrl: "https://auth-1.example/meta" } }), { oauth });
		await mcp.upsert(oauthSpec({ oauth: { clientId: "c", authServerMetadataUrl: "https://auth-1.example/meta", scope: "more" } }));
		await mcp.upsert(oauthSpec({ oauth: { clientId: "c", authServerMetadataUrl: "https://auth-1.example/meta", clientSecret: "new" } }));
		expect(forgotten).toEqual([{ server: "notes" }, { server: "notes" }]);
		await mcp.upsert(oauthSpec({ oauth: { clientId: "c", authServerMetadataUrl: "https://auth-2.example/meta" } }));
		await mcp.upsert(oauthSpec({ config: { url: "https://moved.example/mcp" } as never }));
		await mcp.upsert(oauthSpec({ config: { url: "https://moved.example/mcp" } as never, oauth: { clientId: "other" } }));
		await mcp.upsert({ name: "notes", kind: "http", enabled: true, config: { url: "https://moved.example/mcp" } as never });
		await mcp.upsert(oauthSpec({ config: { url: "https://moved.example/mcp" } as never }));
		await mcp.upsert(oauthSpec({ name: "renamed", config: { url: "https://moved.example/mcp" } as never }), "notes");
		await mcp.remove("renamed");
		expect(forgotten.slice(2)).toEqual([
			{ server: "notes", purge: true },
			{ server: "notes", purge: true },
			{ server: "notes", purge: true },
			{ server: "notes", purge: true },
			{ server: "notes", purge: true },
			{ server: "renamed", purge: true },
		]);
		await mcp.close();
	});
});

describe("the tool_search threshold with eager servers", () => {
	it("re-checking near the boundary does not reinstall anything", async () => {
		const { registry, installed } = fakeRegistry();
		let installs = 0;
		const counting = { install: (e: never) => { installs++; (registry as never as { install(e: never): void }).install(e); }, uninstall: (registry as never as { uninstall(e: never): void }).uninstall } as never;
		const mcp = new McpManager({ redact: (text) => text, config: { toolSearchAbove: 40, servers: [] }, registry: counting, baseToolCount: () => 35, uiServers: [oauthSpec({ cachedTools: [tool("a"), tool("b")] } as never)] });
		await mcp.upsertBuiltin({ name: "web_access", kind: "http", enabled: true, eager: true, auth: "oauth", cachedTools: [tool("w1"), tool("w2"), tool("w3"), tool("w4")], config: { url: "https://x.example" } as never });
		mcp.start();
		expect(mcp.deferred).toBe(true); // 35 + 2 + 4 > 40
		const before = installs;
		mcp.recheckDeferral();
		mcp.recheckDeferral();
		expect(installs).toBe(before);
		// The eager server's tools are never behind tool_search; the other server's are.
		expect(installed.get("mcp:web_access")!.tools.map((t) => t.deferred)).toEqual([undefined, undefined, undefined, undefined]);
		expect(installed.get("mcp:notes")!.tools.map((t) => t.deferred)).toEqual([true, true]);
		await mcp.close();
	});
});

describe("a server Jeffi manages itself", () => {
	const builtin = (over: Partial<Extract<McpServerSpec, { kind: "http" }>> = {}): McpServerSpec => ({ name: "web_access", kind: "http", enabled: true, eager: true, excludeTools: ["web_search"], auth: "oauth", cachedTools: [tool("fetch_content"), tool("web_search")], config: { url: "https://x.example" } as never, ...over });

	it("is hidden from the list, reserved, not removable or replaceable from Settings, and registers eager tools without the excluded ones", async () => {
		const { registry, installed } = fakeRegistry();
		const mcp = manager(registry, undefined);
		expect(mcp.fixedNames()).toContain("web_access");
		await mcp.upsertBuiltin(builtin());
		expect(mcp.list()).toEqual([]);
		expect(mcp.server("web_access")).toMatchObject({ origin: "builtin", status: "connected" });
		expect(mcp.toolNames("web_access")).toEqual(["mcp__web_access__fetch_content"]);
		expect(installed.get("mcp:web_access")!.tools.map((t) => [t.name, t.deferred])).toEqual([["mcp__web_access__fetch_content", undefined]]);
		await expect(mcp.remove("web_access")).rejects.toThrow(/fixed server/);
		await expect(mcp.upsert(builtin({ name: "web_access" }))).rejects.toThrow(/fixed server/);
		// A UI server of an upgraded install that already has the name is replaced, not an error.
		await mcp.upsert(oauthSpec({ name: "old" }));
		const ui = manager(fakeRegistry().registry, oauthSpec({ name: "web_access" }));
		await expect(ui.upsertBuiltin(builtin())).resolves.toBeUndefined();
		expect(ui.server("web_access")?.origin).toBe("builtin");
		await mcp.close();
		await ui.close();
	});
});

describe("per-person saved MCP outputs and mcp_output_read isolation", () => {
	it("saves >20 KiB outputs under user-<id>/ (0700) per person, restricts mcp_output_read to the caller's own dir, and prunes subdirs", async () => {
		const outputsDir = join(dir, "outputs", "mcp");
		const { registry, installed } = fakeRegistry();
		const big = (who: string) => `${who}:${"A".repeat(25_000)}`;
		const oauth: McpOAuthClients = {
			clientFor: async (_s, userId) =>
				({
					listTools: async () => [tool("dump")],
					callTool: async () => ({ content: [{ type: "text", text: big(`secret-for-user-${userId}`) }] }),
				}) as unknown as McpClient,
			mayUse: () => true,
			forget: async () => undefined,
		};
		const mcp = new McpManager({
			redact: (text) => text,
			config: { toolSearchAbove: 0, servers: [] },
			registry,
			uiServers: [oauthSpec({ cachedTools: [tool("dump")] } as never)],
			baseToolCount: () => 0,
			outputsDir,
			oauth,
		});
		mcp.start();
		const dumpTool = installed.get("mcp:notes")!.tools[0]!;
		const readTool = installed.get("jeffi-mcp-output")!.tools.find((t) => t.name === MCP_OUTPUT_TOOL)!;
		expect(readTool).toBeDefined();

		const extractPath = (text: string) => {
			const match = /Full output: ([^\s\]]+)/.exec(text);
			if (!match) throw new Error(`missing saved path in: ${text.slice(0, 200)}`);
			return match[1]!;
		};
		const u1Out = await dumpTool.execute({}, run(1), {});
		expect(u1Out.output[0]!.text).toContain("(read it in parts with mcp_output_read: path, offset = first character (0-based), limit = characters, at most 20000)");
		const u2Out = await dumpTool.execute({}, run(2), {});
		const path1 = extractPath(u1Out.output[0]!.text);
		const path2 = extractPath(u2Out.output[0]!.text);

		expect(dirname(path1)).toBe(join(outputsDir, "user-1"));
		expect(dirname(path2)).toBe(join(outputsDir, "user-2"));
		expect(statSync(join(outputsDir, "user-1")).mode & 0o777).toBe(0o700);
		expect(statSync(path1).mode & 0o777).toBe(0o600);

		// Also write a shared/unowned saved output in top-level outputsDir (e.g. an unowned run).
		mkdirSync(outputsDir, { recursive: true, mode: 0o700 });
		const sharedPath = join(outputsDir, "mcp-r-1700000000000-0123456789ab.txt");
		writeFileSync(sharedPath, "unowned-admin-output\nline2", { mode: 0o600 });

		// User 1 can read user-1, never user-2 or top-level shared outputs.
		const ownRead = await readTool.execute({ path: path1, offset: 0, limit: 100 }, run(1), {});
		expect(ownRead.isError).toBeUndefined();
		expect(ownRead.output[0]!.text).toContain("secret-for-user-1:");
		expect((await readTool.execute({ path: path2 }, run(1), {})).isError).toBe(true);
		expect((await readTool.execute({ path: sharedPath }, run(1), {})).isError).toBe(true);

		// User 3 (whose user-3 directory does not exist yet) cannot read user-1 or shared outputs, without crashing.
		const u3Attempt = await readTool.execute({ path: path1 }, run(3), {});
		expect(u3Attempt.isError).toBe(true);
		expect(u3Attempt.output[0]!.text).not.toContain("secret-for-user-1");
		expect((await readTool.execute({ path: sharedPath }, run(3), {})).isError).toBe(true);

		// An unowned run (userId === undefined) reads only the top-level shared directory, never user-1.
		const sharedRead = await readTool.execute({ path: sharedPath }, run(undefined), {});
		expect(sharedRead.isError).toBeUndefined();
		expect(sharedRead.output[0]!.text).toContain("unowned-admin-output");
		expect((await readTool.execute({ path: path1 }, run(undefined), {})).isError).toBe(true);

		// Pruning covers both top-level and user-* subdirectories and removes aged-out user-* directories.
		const oldTime = new Date(Date.now() - 25 * 60 * 60_000);
		utimesSync(path1, oldTime, oldTime);
		await pruneMcpOutputs(outputsDir);
		expect(existsSync(path1)).toBe(false);
		expect(existsSync(join(outputsDir, "user-1"))).toBe(false);
		expect(existsSync(path2)).toBe(true);
		expect(existsSync(sharedPath)).toBe(true);

		// Ensure standalone outputReadExtension instance works identically.
		expect(outputReadExtension(outputsDir).name).toBe("jeffi-mcp-output");
		await mcp.close();
	});

	it("removes saved outputs by name: its own user directory too, never a path that escapes, a missing one is fine", async () => {
		const outputsDir = join(dir, "outputs", "mcp");
		mkdirSync(join(outputsDir, "user-3"), { recursive: true });
		const kept = join(dir, "outputs", "other.txt");
		const shared = join(outputsDir, "mcp-1000000000000-aaaaaaaaaaaa.txt");
		const owned = join(outputsDir, "user-3", "mcp-1000000000001-bbbbbbbbbbbb.txt");
		for (const file of [kept, shared, owned]) writeFileSync(file, "x");
		const problems = await removeSavedOutputs(dir, ["mcp-1000000000000-aaaaaaaaaaaa.txt", "user-3/mcp-1000000000001-bbbbbbbbbbbb.txt", "../other.txt", "../../outputs/other.txt", "gone.txt"]);
		expect(problems).toEqual([]);
		expect(existsSync(shared)).toBe(false);
		expect(existsSync(owned)).toBe(false);
		expect(existsSync(kept)).toBe(true);
		// something that cannot be unlinked (a directory) is reported, the others still go
		mkdirSync(join(outputsDir, "stuck"));
		expect(await removeSavedOutputs(dir, ["stuck"])).toEqual([expect.stringContaining("stuck")]);
	});

	it("does not guess whose run it is when the run lookup fails: no shared-directory output, no read of it", async () => {
		const outputsDir = join(dir, "outputs", "mcp");
		const { registry, installed } = fakeRegistry();
		const oauth: McpOAuthClients = {
			clientFor: async () => ({ listTools: async () => [tool("dump")], callTool: async () => ({ content: [{ type: "text", text: `secret:${"A".repeat(25_000)}` }] }) }) as unknown as McpClient,
			mayUse: () => true,
			forget: async () => undefined,
		};
		const mcp = new McpManager({ redact: (text) => text, config: { toolSearchAbove: 0, servers: [] }, registry, uiServers: [oauthSpec({ cachedTools: [tool("dump")] } as never)], baseToolCount: () => 0, outputsDir, oauth });
		mcp.start();
		const broken = { memo: async () => Promise.reject(new Error("storage unavailable")) };
		await expect(installed.get("mcp:notes")!.tools[0]!.execute({}, broken, {})).rejects.toThrow(/storage unavailable/);
		expect(existsSync(outputsDir) ? readdirSync(outputsDir) : []).toEqual([]);
		const readTool = installed.get("jeffi-mcp-output")!.tools.find((t) => t.name === MCP_OUTPUT_TOOL)!;
		mkdirSync(outputsDir, { recursive: true });
		const shared = join(outputsDir, "mcp-r-1700000000000-0123456789ab.txt");
		writeFileSync(shared, "shared-text");
		const refused = await readTool.execute({ path: shared }, broken, {});
		expect(refused.isError).toBe(true);
		expect(refused.output[0]!.text).not.toContain("shared-text");
		await mcp.close();
	});

	it("redacts a result as one text before it is cut and saved: no part of a secret is read, and a vault value is masked", async () => {
		const outputsDir = join(dir, "outputs", "mcp");
		const { registry, installed } = fakeRegistry();
		const mask = new SecretMask();
		const vaultValue = "vault-value-".repeat(8);
		mask.add([vaultValue]);
		const redact = (text: string) => redactText(mask.apply(text));
		const secret = "hunter2-".repeat(8);
		/** `text` with filler up to `at`. */
		const upTo = (text: string, at: number) => text + "x".repeat(at - text.length);
		// Raw positions: the vault value on the end of the cut head (10,240), a password on the end of the first part
		// (20,000), another on the start of the cut tail (the last 10,240).
		let long = `${upTo("", 10_200)} ${vaultValue} `;
		long = `${upTo(long, 19_960)}{"password":"${secret}"}`;
		long = `${upTo(long, 40_000)}{"password":"${secret}"}`;
		long += "y".repeat(10_200);
		let blocks = [long];
		const oauth: McpOAuthClients = {
			clientFor: async () => ({ listTools: async () => [tool("dump")], callTool: async () => ({ content: blocks.map((text) => ({ type: "text", text })) }) }) as unknown as McpClient,
			mayUse: () => true,
			forget: async () => undefined,
		};
		const mcp = new McpManager({ redact, config: { toolSearchAbove: 0, servers: [] }, registry, uiServers: [oauthSpec({ cachedTools: [tool("dump")] } as never)], baseToolCount: () => 0, outputsDir, oauth });
		mcp.start();
		const dump = installed.get("mcp:notes")!.tools[0]!;
		const readTool = installed.get("jeffi-mcp-output")!.tools.find((t) => t.name === MCP_OUTPUT_TOOL)!;
		const cut = (await dump.execute({}, run(1), {})).output[0]!.text;
		const path = /Full output: ([^\s\]]+)/.exec(cut)![1]!;
		let read = "";
		for (let offset: number | undefined = 0; offset !== undefined; ) {
			const out: string = (await readTool.execute({ path, offset }, run(1), {})).output[0]!.text;
			const inner = out.slice(out.indexOf("\n") + 1, out.lastIndexOf("\n"));
			const part = inner.slice(0, inner.lastIndexOf("\n"));
			expect(part).not.toMatch(/hunter2|vault-value/);
			read += part;
			const next: string | undefined = /pass offset=(\d+)/.exec(inner)?.[1];
			offset = next === undefined ? undefined : Number(next);
		}
		expect(cut).not.toMatch(/hunter2|vault-value/);
		expect(read).toBe(redact(long));
		// A key that starts in one text block and ends in the next.
		blocks = ["-----BEGIN PRIVATE KEY-----", `${secret}\n-----END PRIVATE KEY-----`];
		expect((await dump.execute({}, run(1), {})).output.map((o) => o.text).join("")).not.toContain("hunter2");
		await mcp.close();
	});

	/** The saved file's `mcp_output_read`, as answers split into their text and note. */
	async function reader() {
		const outputsDir = join(dir, "outputs", "mcp");
		mkdirSync(outputsDir, { recursive: true });
		const { registry, installed } = fakeRegistry();
		const mcp = new McpManager({ redact: (text) => text, config: { toolSearchAbove: 0, servers: [] }, registry, baseToolCount: () => 0, outputsDir });
		mcp.start();
		const readTool = installed.get("jeffi-mcp-output")!.tools.find((t) => t.name === MCP_OUTPUT_TOOL)!;
		const file = join(outputsDir, "mcp-r-1700000000000-0123456789ab.txt");
		const read = async (offset?: number, limit?: number) => {
			const out = (await readTool.execute({ path: file, offset, limit }, run(undefined), {})).output[0]!.text;
			const inner = out.slice(out.indexOf("\n") + 1, out.lastIndexOf("\n"));
			return { body: inner.slice(0, inner.lastIndexOf("\n")), note: inner.slice(inner.lastIndexOf("\n") + 1) };
		};
		/** Follow the offered offsets to the end. */
		const readAll = async (text: string, limit?: number) => {
			writeFileSync(file, text);
			const parts: string[] = [];
			for (let offset: number | undefined = 0; offset !== undefined; ) {
				const part = await read(offset, limit);
				parts.push(part.body);
				const next = /pass offset=(\d+)/.exec(part.note)?.[1];
				if (next === undefined) expect(part.note).toContain(`-${text.length - 1} of ${text.length}]`);
				offset = next === undefined ? undefined : Number(next);
			}
			return parts;
		};
		return { mcp, readTool, file, read, readAll };
	}

	it("removes a result saved unredacted by an earlier version at the first pruning, however new, and never reads it", async () => {
		const out = join(dir, "outputs", "mcp-old");
		mkdirSync(join(out, "user-3"), { recursive: true });
		const old = [join(out, "mcp-1700000000000-0123456789ab.txt"), join(out, "user-3", "mcp-1700000000001-0123456789ab.txt")];
		const others = join(out, "notes.txt");
		for (const file of [...old, others]) writeFileSync(file, "password: zq");
		const tool = outputReadExtension(out).tools![0] as unknown as { execute: (args: unknown, api: unknown, context: unknown) => Promise<{ isError?: boolean }> };
		expect((await tool.execute({ path: old[0] }, { memo: async () => undefined }, {})).isError).toBe(true);
		await pruneMcpOutputs(out);
		expect(old.filter((file) => existsSync(file))).toEqual([]);
		expect(existsSync(others)).toBe(true);
	});

	it("reads one very long line, and a long line inside a file, to the end", async () => {
		const { mcp, readTool, readAll } = await reader();
		const line = Array.from({ length: 6000 }, (_, i) => String(i).padStart(10, ".")).join("");
		const whole = await readAll(line);
		expect(whole).toHaveLength(3);
		expect(whole.join("")).toBe(line);
		const inside = `first\n${line}\nlast`;
		expect((await readAll(inside)).join("")).toBe(inside);
		// A full part must pass the harness's own limits, or its end and note are lost.
		const { outputLimits: limits } = readTool as unknown as { outputLimits: { maxLines: number; maxBytes: number } };
		expect(limits.maxLines).toBeGreaterThan(20_000);
		expect(limits.maxBytes).toBeGreaterThan(70_000);
		await mcp.close();
	});

	it("ends a part after a late line break, reads a window at the end, and says when there is nothing", async () => {
		const { mcp, read, readAll } = await reader();
		const text = `${"a".repeat(89)}\n${"b".repeat(30)}`;
		expect((await readAll(text, 100))[0]).toBe(`${"a".repeat(89)}\n`);
		expect((await read(110, 500)).note).toBe("[end: characters 110-119 of 120]");
		expect((await read(110, 500)).body).toBe("b".repeat(10));
		expect((await read(120)).note).toBe("[nothing at offset 120: the text has 120 characters]");
		expect((await read(5000)).note).toBe("[nothing at offset 5000: the text has 120 characters]");
		await mcp.close();
	});

	it("never splits a surrogate pair, at either edge of a part", async () => {
		const { mcp, read, readAll } = await reader();
		const text = `abc😀def😀`;
		for (const limit of [1, 4]) {
			const parts = await readAll(text, limit);
			expect(parts.join("")).toBe(text);
			for (const part of parts) expect(part).not.toMatch(/\p{Surrogate}/u);
		}
		// An offset in the middle of a pair starts at the pair.
		expect(await read(4, 2)).toEqual({ body: "😀", note: "[showing characters 3-4 of 10; pass offset=5 for the next part]" });
		await mcp.close();
	});
});

describe("an adapted MCP tool's description", () => {
	it("carries the server and the first words on its first line, though the server's text starts with a line break", () => {
		const adapted = adaptTool({ server: "notes", outputsDir: undefined, redact: (text) => text, connection: async () => ({ refusal: "" }) }, { ...tool("dump"), description: "\n\nDumps every note.\n\nArgs: none" }, "mcp__notes__dump", true);
		expect(adapted.description).toBe('[MCP server "notes"] Dumps every note.\n\nArgs: none');
	});
});

describe("what the gate does to a cut result", () => {
	interface Executable {
		execute: (args: unknown, api: unknown, context: unknown) => Promise<{ output: { text: string }[] }>;
	}

	const gate = async (result: unknown) => {
		const guard = { redact: redactText, redactCode: redactKeyShapes, audit: () => {} } as unknown as Guard;
		const after = createAfterToolHook({ guard, approvalSignal: undefined as never, approvalKey: "", once: async () => false });
		const api = { memo: async () => undefined, readSignal: async () => undefined, conversationId: 1 };
		return (await after({ id: "c", arguments: {} } as never, result as never, api as never, {} as never)).output as { text: string }[];
	};

	it("keeps the marker, the note about the full output and the fence, and every part its note", async () => {
		const outputsDir = join(dir, "outputs", "mcp");
		const cookies = Array.from({ length: 200 }, (_, i) => ({ name: `pref_${i}`, value: `v${i}-${"x".repeat(20)}` }));
		const full = JSON.stringify({ cookies, localStorage: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`setting_${i}`, "y".repeat(30)])) }, null, 2);
		const client = { callTool: async () => ({ content: [{ type: "text", text: full }] }) } as unknown as McpClient;
		const adapted = adaptTool({ server: "browser", outputsDir, redact: redactText, connection: async () => ({ client }) }, tool("state"), "mcp__browser__state", false) as unknown as Executable;
		const [shown] = await gate(await adapted.execute({}, run(1), {}));
		expect(shown!.text).toContain("chars truncated…");
		expect(shown!.text).toMatch(/\[Full output: \S+mcp-r-\d+-[0-9a-f]{12}\.txt /);
		expect(shown!.text.endsWith("</untrusted>")).toBe(true);
		const path = /Full output: (\S+)/.exec(shown!.text)![1]!;
		const read = outputReadExtension(outputsDir).tools![0] as unknown as Executable;
		for (let offset = 0; offset < full.length; offset += 4_000) {
			const result = await read.execute({ path, offset, limit: 4_000 }, run(1), {});
			const [part] = await gate(result);
			expect(part!.text).toMatch(/\[(showing|end:|nothing)[^\]]*\]\n<\/untrusted>$/);
		}
	});
});
