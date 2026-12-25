/** Settings → MCP servers over the WebSocket: add, test, label, enable/disable, remove; secrets stay in the daemon. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { McpServerView, McpTestResult, PolicyDoc, PolicyMeta, ServerFrame } from "@jeffi/shared/protocol";
import { POLICY_SECTION } from "../src/config/policy.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app.ts";
import { ask, bootBrain, realGuard } from "./brain-helpers.ts";
import { CREDENTIALS_REJECTED, OAUTH_REQUIRED } from "../src/mcp/errors.ts";
import { CMDB_INSTRUCTIONS, cmdbTools, type FakeMcpHttp, startFakeMcpHttp } from "./fixtures/fake-mcp-http.ts";
import { removeDir, TestClient, tempDir, waitFor } from "./helpers.ts";
import { allFilesText } from "./vault-helpers.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { everywhereButSecrets } from "./secret-leaks.ts";

const TOKEN_VALUE = "cmdb-secret-token-abcdef0123456789";

let app: App | undefined;
let mcp: FakeMcpHttp | undefined;
const dirs: string[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
	for (const c of clients.splice(0)) c.close();
	await app?.close();
	app = undefined;
	await mcp?.close();
	mcp = undefined;
	for (const d of dirs.splice(0)) await removeDir(d);
});

async function start(dir: string, seed = true): Promise<TestClient> {
	app = await bootBrain({ dataDir: dir, guard: realGuard(dir, seed ? { tools: { mcp__cmdb__delete_record: "destructive" } } : undefined) });
	const client = await TestClient.connect(app.url);
	clients.push(client);
	await client.next((f) => f.type === "hello");
	return client;
}

const view = async (client: TestClient, predicate: (servers: McpServerView[]) => boolean) =>
	(await client.next<Extract<ServerFrame, { type: "mcp_view" }>>((f) => f.type === "mcp_view" && predicate(f.view.servers), 15_000)).view.servers;

describe("Settings → MCP servers", () => {
	it("adds, tests, labels, disables and removes a server live; header values never leave the daemon", async () => {
		const dir = await tempDir("jeffi-mcpui-");
		dirs.push(dir);
		mcp = await startFakeMcpHttp({ name: "cmdb", token: TOKEN_VALUE, instructions: CMDB_INSTRUCTIONS, tools: cmdbTools({ web: { id: "dev-1", name: "web-1", address: "10.0.0.1", user: "ubuntu", vault_item: "ssh" } }) });
		const client = await start(dir);
		await view(client, (s) => s.length === 0);

		const draft = { name: "cmdb", transport: "http" as const, url: mcp.url, headers: { Authorization: `Bearer ${TOKEN_VALUE}` } };
		const tested = (await client.request({ type: "mcp_test", draft })) as unknown as { ok: true; data: McpTestResult };
		expect(tested.data).toMatchObject({ ok: true, serverName: "cmdb", instructions: CMDB_INSTRUCTIONS });
		expect(tested.data.tools.map((t) => [t.name, t.suggested])).toEqual([["search", "read"], ["get_record", "read"], ["update_record", "write"], ["delete_record", "destructive"]]);
		expect(tested.data.tools.find((t) => t.name === "delete_record")).toMatchObject({ policyClass: "destructive", registered: "mcp__cmdb__delete_record" });
		expect(app!.runtime.brain.mcp.list()).toEqual([]); // a test installs nothing
		const bad = await client.request({ type: "mcp_test", draft: { ...draft, headers: { Authorization: "Bearer wrong-token-000000000" } } });
		expect((bad as unknown as { data: McpTestResult }).data.ok).toBe(false);

		expect(await client.request({ type: "mcp_save", draft })).toMatchObject({ ok: true });
		let servers = await view(client, (s) => s[0]?.status === "connected");
		expect(servers[0]).toMatchObject({ name: "cmdb", origin: "ui", transport: "http", url: mcp.url, headers: [{ name: "Authorization", set: true }], enabled: true, instructions: true });
		expect(servers[0]!.tools).toHaveLength(4);
		// The value is a secret in the settings database (0600, read-forbidden to the agent), never in a settings row.
		expect(statSync(join(dir, "jeffi.sqlite")).mode & 0o777).toBe(0o600);
		const settings = SettingsStore.open(dir);
		expect(settings.secrets.get("mcp/cmdb/header/Authorization")).toBe(`Bearer ${TOKEN_VALUE}`);
		expect(JSON.stringify(settings.db.prepare("SELECT * FROM settings").all())).not.toContain(TOKEN_VALUE);
		expect(await everywhereButSecrets(dir, settings.db)).not.toContain(TOKEN_VALUE);
		settings.close();

		// Unlabelled: asks. Labelled read in Settings → Policy → Tools (the one place classes are set): runs, and the MCP
		// screen shows the class read-only. A tool its server marks destructive cannot be made milder.
		const evaluate = (tool: string) => app!.runtime.guard.evaluate({ tool, arguments: {}, origin: "interactive", conversationId: "1", callId: "x" });
		expect(evaluate("mcp__cmdb__search")).toMatchObject({ class: "unknown", action: "ask" });
		const pv = ((await client.request({ type: "settings_get", section: "policy" })) as unknown as { data: { revision: number; values: PolicyDoc; meta: PolicyMeta } }).data;
		expect(pv.meta.mcpTools.find((t) => t.name === "mcp__cmdb__delete_record")).toMatchObject({ suggested: "destructive", floor: "destructive" });
		const saved = (await client.request({ type: "settings_save", section: "policy", revision: pv.revision, values: { ...pv.values, tools: { ...pv.values.tools, mcp__cmdb__search: "read" } } } as never)) as unknown as { ok: boolean; data: { revision: number; values: PolicyDoc } };
		expect(saved.ok).toBe(true);
		const refused = await client.request({ type: "settings_save", section: "policy", revision: saved.data.revision, values: { ...saved.data.values, tools: { ...saved.data.values.tools, mcp__cmdb__delete_record: "read" } } } as never);
		expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/marks it destructive; it cannot be read/) });
		expect(evaluate("mcp__cmdb__search")).toMatchObject({ class: "read", action: "allow" });
		expect(evaluate("mcp__cmdb__search").reason).toContain("Settings → Policy");
		expect(evaluate("mcp__cmdb__delete_record")).toMatchObject({ class: "destructive", action: "ask" });
		expect(await ask(app!, "mcp search cmdb web-1")).toContain('"address":"10.0.0.1"');
		servers = await view(client, (s) => s[0]?.tools.find((t) => t.name === "search")?.policyClass === "read");
		expect(servers[0]!.tools.find((t) => t.name === "search")).toMatchObject({ policySource: "exact" });

		// Settings survive a restart.
		await app!.close();
		app = undefined;
		const again = await start(dir, false);
		servers = await view(again, (s) => s[0]?.status === "connected");
		expect(servers[0]!.tools.find((t) => t.name === "search")).toMatchObject({ policyClass: "read" });

		// Disable: tools go away at once; enable: back.
		expect(await again.request({ type: "mcp_enable", name: "cmdb", enabled: false })).toMatchObject({ ok: true });
		await view(again, (s) => s[0]?.status === "disabled");
		expect(app!.runtime.registry.snapshot().tools().some((t) => t.tool.name.startsWith("mcp__cmdb__"))).toBe(false);
		await again.request({ type: "mcp_enable", name: "cmdb", enabled: true });
		await view(again, (s) => s[0]?.status === "connected");
		await waitFor(() => app!.runtime.registry.snapshot().tools().some((t) => t.tool.name === "mcp__cmdb__search") || undefined, 5_000, "tools back");

		// Edit without resending the value keeps it; remove deletes it everywhere.
		expect(await again.request({ type: "mcp_save", draft: { name: "cmdb", transport: "http", url: mcp.url, previousName: "cmdb" } })).toMatchObject({ ok: true });
		await view(again, (s) => s[0]?.status === "connected" && s[0].headers.length === 1);
		expect(await again.request({ type: "mcp_remove", name: "cmdb" })).toMatchObject({ ok: true });
		await view(again, (s) => s.length === 0);
		const after = SettingsStore.open(dir);
		expect(after.secrets.names("mcp/")).toEqual([]);
		// Its rows in the policy tools table go too (a later server of the same name must not inherit them).
		expect(Object.keys(after.value(POLICY_SECTION).tools).filter((t) => t.startsWith("mcp__cmdb__"))).toEqual([]);
		after.close();

		for (const c of [client, again]) expect(c.frames.map((f) => JSON.stringify(f)).join("\n")).not.toContain(TOKEN_VALUE);
		// Removed means gone from disk too (secure_delete + WAL checkpoint), not just unreferenced.
		expect(allFilesText(dir)).not.toContain(TOKEN_VALUE);
		expect(mcp.calls.map((c) => c.tool)).toEqual(["search"]);
	});

	it("trusts a server's tools by its trust setting: hints, all, never destructive", async () => {
		const dir = await tempDir("jeffi-mcpui-");
		dirs.push(dir);
		mcp = await startFakeMcpHttp({ name: "cmdb", token: TOKEN_VALUE, tools: cmdbTools({}) });
		const client = await start(dir, false);
		await view(client, (s) => s.length === 0);
		const evaluate = (tool: string) => app!.runtime.guard.evaluate({ tool, arguments: {}, origin: "interactive", conversationId: "1", callId: "x" });
		const save = async (trust: "readonly-hints" | "readonly-all") => {
			const draft = { name: "cmdb", transport: "http" as const, url: mcp!.url, headers: { Authorization: `Bearer ${TOKEN_VALUE}` }, trust, previousName: app!.runtime.brain.mcpUi.get("cmdb") ? "cmdb" : undefined };
			expect(await client.request({ type: "mcp_save", draft: draft.previousName === undefined ? { ...draft, previousName: undefined } : draft })).toMatchObject({ ok: true });
			return view(client, (s) => s[0]?.status === "connected" && s[0]?.trust === trust);
		};
		let servers = await save("readonly-hints");
		expect(evaluate("mcp__cmdb__search")).toMatchObject({ class: "read", action: "allow", rule: "tool.mcp.read" });
		expect(evaluate("mcp__cmdb__get_record")).toMatchObject({ class: "read", action: "allow" });
		expect(evaluate("mcp__cmdb__update_record")).toMatchObject({ class: "unknown", action: "ask" });
		expect(evaluate("mcp__cmdb__delete_record")).toMatchObject({ class: "destructive", action: "ask" });
		expect(servers[0]!.tools.find((t) => t.name === "search")).toMatchObject({ policyClass: "read", policySource: "server" });

		servers = await save("readonly-all");
		for (const tool of ["search", "get_record", "update_record"]) expect(evaluate(`mcp__cmdb__${tool}`)).toMatchObject({ class: "read", action: "allow" });
		expect(evaluate("mcp__cmdb__delete_record")).toMatchObject({ class: "destructive", action: "ask" });
		expect(servers[0]!.tools.find((t) => t.name === "update_record")).toMatchObject({ policySource: "server" });
	});

	it("a bearer token reaches the server as `Authorization: Bearer …` and never appears in frames or logs; auth failures are explained", async () => {
		const TOKEN = "bearer-only-token-q8w7e6r5t4y3";
		const lines: string[] = [];
		const capture = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
		const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(capture));
		try {
			const dir = await tempDir("jeffi-mcpui-");
			dirs.push(dir);
			mcp = await startFakeMcpHttp({ name: "bearer", token: TOKEN, tools: cmdbTools({}) });
			const client = await start(dir);
			await view(client, (s) => s.length === 0);
			// What the web's Bearer-token field sends (mcp-lib.ts bearerHeader).
			const draft = { name: "bearer", transport: "http" as const, url: mcp.url, headers: { Authorization: `Bearer ${TOKEN}` } };

			const wrong = (await client.request({ type: "mcp_test", draft: { ...draft, headers: { Authorization: "Bearer not-the-right-token-00000" } } })) as unknown as { data: McpTestResult };
			expect(wrong.data).toMatchObject({ ok: false, authError: "credentials", error: CREDENTIALS_REJECTED });

			const tested = (await client.request({ type: "mcp_test", draft })) as unknown as { data: McpTestResult };
			expect(tested.data).toMatchObject({ ok: true, serverName: "bearer" });
			expect(await client.request({ type: "mcp_save", draft })).toMatchObject({ ok: true });
			const servers = await view(client, (s) => s[0]?.status === "connected");
			expect(servers[0]).toMatchObject({ name: "bearer", headers: [{ name: "Authorization", set: true }] });
			expect(mcp.auth.length).toBeGreaterThan(0);
			expect(new Set(mcp.auth)).toEqual(new Set([`Bearer ${TOKEN}`]));

			// A saved server whose token is wrong shows the same explanation on its row.
			const badDraft = { name: "badtoken", transport: "http" as const, url: mcp.url, headers: { Authorization: "Bearer stale-token-zzzzzzzzzzzz" } };
			expect(await client.request({ type: "mcp_save", draft: badDraft })).toMatchObject({ ok: true });
			const rows = await view(client, (s) => s.find((x) => x.name === "badtoken")?.lastError === CREDENTIALS_REJECTED);
			expect(rows.find((x) => x.name === "badtoken")!.status).not.toBe("connected");
			expect(await client.request({ type: "mcp_remove", name: "badtoken" })).toMatchObject({ ok: true });

			expect(lines.join("\n")).toContain("[mcp] bearer: connected"); // the log sink was really captured
			expect(lines.join("\n")).not.toContain(TOKEN);
			expect(client.frames.map((f) => JSON.stringify(f)).join("\n")).not.toContain(TOKEN);
			expect(app!.runtime.guard.redact(`x Bearer ${TOKEN} y`)).not.toContain(TOKEN);
			// While saved, the value lives only in the settings database (0600; its secrets table, never a settings row).
			const holders = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && readFileSync(join(e.parentPath, e.name)).toString("latin1").includes(TOKEN));
			expect(holders.map((e) => e.name).every((n) => n.startsWith("jeffi.sqlite"))).toBe(true);
			const settings = SettingsStore.open(dir);
			expect(settings.secrets.names("mcp/bearer/")).toEqual(["mcp/bearer/header/Authorization"]);
			expect(JSON.stringify(settings.db.prepare("SELECT * FROM settings").all())).not.toContain(TOKEN);
			settings.close();
		} finally {
			for (const s of spies) s.mockRestore();
		}
	});

	it("tells OAuth-only servers (challenge with resource_metadata, or protected-resource metadata) to switch to OAuth", async () => {
		const dir = await tempDir("jeffi-mcpui-");
		dirs.push(dir);
		const client = await start(dir);
		const test = async (url: string) => ((await client.request({ type: "mcp_test", draft: { name: "o", transport: "http", url } })) as unknown as { data: McpTestResult }).data;

		mcp = await startFakeMcpHttp({ token: "t-0000000000", tools: [], wwwAuthenticate: 'Bearer resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource"' });
		expect(await test(mcp.url)).toMatchObject({ ok: false, authError: "oauth", error: OAUTH_REQUIRED });
		await mcp.close();

		mcp = await startFakeMcpHttp({ token: "t-0000000000", tools: [], oauthMetadata: true });
		expect(await test(mcp.url)).toMatchObject({ ok: false, authError: "oauth", error: OAUTH_REQUIRED });
		await mcp.close();

		// A plain token server's bare `WWW-Authenticate: Bearer` is not OAuth.
		mcp = await startFakeMcpHttp({ token: "t-0000000000", tools: [], wwwAuthenticate: 'Bearer realm="mcp", error="invalid_token"' });
		expect(await test(mcp.url)).toMatchObject({ ok: false, authError: "credentials", error: CREDENTIALS_REJECTED });
	});

	it("saves a server that signs in per person: no anonymous connection, the client secret stays in the daemon", async () => {
		const dir = await tempDir("jeffi-mcpui-");
		dirs.push(dir);
		mcp = await startFakeMcpHttp({ name: "cmdb", token: TOKEN_VALUE, tools: cmdbTools({}) });
		const client = await start(dir, false);
		await view(client, (s) => s.length === 0);
		const draft = { name: "notes", transport: "http" as const, url: mcp.url, auth: "oauth" as const, oauth: { clientId: "client-1", clientSecret: "oauth-client-secret-9f8e", scope: "read" } };
		expect(await client.request({ type: "mcp_save", draft })).toMatchObject({ ok: true });
		const servers = await view(client, (s) => s[0]?.status === "needs_auth");
		expect(servers[0]).toMatchObject({ name: "notes", transport: "http", auth: "oauth", oauth: { clientId: "client-1", clientSecretSet: true, scope: "read" }, headers: [], tools: [] });
		expect(mcp.calls).toEqual([]); // nothing connected on its own
		expect(app!.runtime.brain.mcp.list()).toEqual([{ name: "notes", transport: "http", status: "needs_auth", tools: 0, origin: "ui" }]);
		const tested = (await client.request({ type: "mcp_test", name: "notes" })) as unknown as { data: McpTestResult };
		expect(tested.data).toMatchObject({ ok: false, error: expect.stringMatching(/signs in per person/) });
		const settings = SettingsStore.open(dir);
		expect(settings.secrets.get("mcp/notes/oauth/client_secret")).toBe("oauth-client-secret-9f8e");
		expect(JSON.stringify(settings.db.prepare("SELECT * FROM settings").all())).not.toContain("oauth-client-secret-9f8e");
		settings.close();
		expect(client.frames.map((f) => JSON.stringify(f)).join("\n")).not.toContain("oauth-client-secret-9f8e");
		// Back to a token: the OAuth settings and the secret go.
		expect(await client.request({ type: "mcp_save", draft: { name: "notes", transport: "http", url: mcp.url, auth: "headers", headers: { Authorization: `Bearer ${TOKEN_VALUE}` }, previousName: "notes" } })).toMatchObject({ ok: true });
		const back = await view(client, (s) => s[0]?.status === "connected");
		expect(back[0]).toMatchObject({ auth: "headers", headers: [{ name: "Authorization", set: true }] });
		expect(back[0]!.oauth).toBeUndefined();
		const after = SettingsStore.open(dir);
		expect(after.secrets.names("mcp/notes/")).toEqual(["mcp/notes/header/Authorization"]);
		after.close();
		expect(await client.request({ type: "mcp_save", draft: { name: "web_access", transport: "http", url: mcp.url } })).toMatchObject({ ok: false });
		expect(await client.request({ type: "mcp_remove", name: "web_access" })).toMatchObject({ ok: false });
	});

	it("refuses names of fixed servers and bad drafts; the agent's own tools cannot read the secrets file", async () => {
		const dir = await tempDir("jeffi-mcpui-");
		dirs.push(dir);
		const client = await start(dir);
		expect(await client.request({ type: "mcp_save", draft: { name: "bad name", transport: "http", url: "http://x" } })).toMatchObject({ ok: false });
		expect(await client.request({ type: "mcp_save", draft: { name: "ok", transport: "http", url: "ftp://x" } })).toMatchObject({ ok: false });
		expect(await client.request({ type: "mcp_save", draft: { name: "ok", transport: "stdio" } })).toMatchObject({ ok: false });
		expect(await client.request({ type: "mcp_remove", name: "nope" })).toMatchObject({ ok: false });
		const { secretPaths } = await import("../src/config/guard.ts");
		const paths = secretPaths({ dataDir: dir, hosts: [] });
		for (const suffix of ["", "-wal", "-shm"]) {
			expect(paths.find((p) => p.path === join(dir, `jeffi.sqlite${suffix}`))).toMatchObject({ readForbidden: true });
		}
		// The agent cannot add servers, relabel tools or change hosts by editing the files (servers and hosts live in jeffi.sqlite).
		const guard = app!.runtime.guard;
		for (const file of ["jeffi.sqlite", "jeffi.sqlite-wal", "jeffi.sqlite-shm"]) {
			const verdict = guard.evaluate({ tool: "write", arguments: { path: join(dir, file), content: "{}" }, origin: "interactive", conversationId: "1", callId: "w" });
			expect(verdict, file).toMatchObject({ action: "deny" });
			const shell = guard.evaluate({ tool: "bash", arguments: { command: `echo '{}' > ${join(dir, file)}` }, origin: "interactive", conversationId: "1", callId: "b" });
			expect(shell, file).toMatchObject({ action: "deny" });
		}
	});

	it("tests a new draft with its own values only, never those stored for a server of the same name", async () => {
		const dir = await tempDir("jeffi-mcpui-");
		dirs.push(dir);
		mcp = await startFakeMcpHttp({ name: "git", tools: cmdbTools({}) });
		const client = await start(dir);
		await view(client, (s) => s.length === 0);
		const stored = { name: "git", transport: "http" as const, url: "https://git.invalid/mcp", headers: { Authorization: `Bearer ${TOKEN_VALUE}` }, enabled: false };
		expect(await client.request({ type: "mcp_save", draft: stored })).toMatchObject({ ok: true });

		const refused = { ok: false, error: 'a server named "git" already exists' };
		expect(await client.request({ type: "mcp_test", draft: { name: "git", transport: "http", url: mcp.url } })).toMatchObject(refused);
		expect(mcp.auth).toEqual([]);
		// An edit says which server it edits, and keeps that server's values.
		expect(await client.request({ type: "mcp_test", draft: { name: "git", previousName: "git", transport: "http", url: mcp.url } })).toMatchObject({ ok: true, data: { ok: true } });
		expect(new Set(mcp.auth)).toEqual(new Set([`Bearer ${TOKEN_VALUE}`]));
	});

	it("never saves a hidden value: a trust change sends only the trust, an omitted address or arguments keep what is stored", async () => {
		const dir = await tempDir("jeffi-mcpui-");
		dirs.push(dir);
		const client = await start(dir);
		await view(client, (s) => s.length === 0);
		const url = "https://x.invalid/mcp?api_key=abc";
		const args = ["server.js", "--password=abc123def456"];
		const save = (draft: Record<string, unknown>) => client.request({ type: "mcp_save", draft } as never);
		expect(await save({ name: "web", transport: "http", url, enabled: false })).toMatchObject({ ok: true });
		expect(await save({ name: "run", transport: "stdio", command: "node", args, enabled: false })).toMatchObject({ ok: true });
		const shown = await view(client, (s) => s.length === 2);
		const web = shown.find((s) => s.name === "web")!;
		expect(web.url).toContain("[REDACTED]");
		expect(shown.find((s) => s.name === "run")!.args!.join(" ")).toContain("[REDACTED]");
		const stored = (name: string) => app!.runtime.brain.mcpUi.get(name)!;

		const before = structuredClone(stored("web"));
		expect(await client.request({ type: "mcp_trust", name: "web", trust: "readonly-all" })).toMatchObject({ ok: true });
		expect(stored("web")).toEqual({ ...before, trust: "readonly-all" });
		expect(await client.request({ type: "mcp_trust", name: "web", trust: "all" as never })).toMatchObject({ ok: false });
		expect(await client.request({ type: "mcp_trust", name: "nope", trust: "ask" })).toMatchObject({ ok: false });

		expect(await save({ name: "web2", previousName: "web", transport: "http", enabled: false })).toMatchObject({ ok: true });
		expect(stored("web2").url).toBe(url);
		expect(await save({ name: "run", previousName: "run", transport: "stdio", enabled: false })).toMatchObject({ ok: true });
		expect(stored("run")).toMatchObject({ command: "node", args });

		const refused = { ok: false, error: "web2: replace [REDACTED] with the real value, or leave the field as it was" };
		const edited = { name: "web2", previousName: "web2", transport: "http" as const, url: `${web.url}&v=2`, enabled: false };
		expect(await save(edited)).toMatchObject(refused);
		expect(await client.request({ type: "mcp_test", draft: edited })).toMatchObject(refused);
		expect(await save({ name: "run", previousName: "run", transport: "stdio", args: ["--token=[REDACTED]"], enabled: false })).toMatchObject({ ok: false });
		// The view masks a value Jeffi already holds; that mask is no value either.
		const masked = { ok: false, error: "web2: replace *** with the real value, or leave the field as it was" };
		expect(await save({ ...edited, url: "https://x.invalid/k/***/mcp" })).toMatchObject(masked);
		expect(await save({ name: "run", previousName: "run", transport: "stdio", args: ["--token", "***"], enabled: false })).toMatchObject({ ok: false });
		expect(stored("web2").url).toBe(url);
		expect(stored("run").args).toEqual(args);

		expect(await save({ ...edited, url: "https://x.invalid/mcp?api_key=new" })).toMatchObject({ ok: true });
		expect(stored("web2").url).toBe("https://x.invalid/mcp?api_key=new");
		expect(await save({ name: "run", previousName: "run", transport: "stdio", args: [], enabled: false })).toMatchObject({ ok: true });
		expect(stored("run").args).toEqual([]);
	});
});
