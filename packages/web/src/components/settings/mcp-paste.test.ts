import { describe, expect, it } from "vitest";
import { editorFromParsed, editorToDraft } from "./mcp-lib.ts";
import { describeParsed, type ParsedServer, parsePastedConfig, shellWords } from "./mcp-paste.ts";

const TOKEN = "ghp_abcdefghijklmnop1234567890";
const one = (text: string): ParsedServer => {
	const r = parsePastedConfig(text);
	if (!r.ok) throw new Error(r.error);
	expect(r.servers).toHaveLength(1);
	return r.servers[0]!;
};
describe("paste config", () => {
	it("Claude Desktop / Cursor JSON with a bearer header → Bearer token field", () => {
		const text = JSON.stringify({ mcpServers: { "My CMDB": { url: "https://cmdb.example/mcp", headers: { Authorization: `Bearer ${TOKEN}` } } } });
		const s = one(text);
		expect(s).toMatchObject({ name: "My-CMDB", transport: "http", url: "https://cmdb.example/mcp" });
		const ed = editorFromParsed(s);
		expect(ed).toMatchObject({ name: "My-CMDB", auth: "bearer", token: TOKEN, headers: [] });
		expect(editorToDraft(ed).headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
		expect(describeParsed(s)).toBe("https://cmdb.example/mcp");
	});

	it("stdio servers with args and env; env values stay secret fields", () => {
		const s = one(JSON.stringify({ mcpServers: { github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: TOKEN } } } }));
		expect(s).toMatchObject({ name: "github", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: TOKEN } });
		const ed = editorFromParsed(s);
		expect(ed.env).toEqual([{ name: "GITHUB_TOKEN", value: TOKEN, stored: false }]);
		expect(describeParsed(s)).toBe("npx + 2 arguments");
		expect(describeParsed(s)).not.toContain(TOKEN);
	});

	it("VS Code: servers key, mcp.servers in settings.json (JSONC), type sse noted, ${input:} placeholders flagged", () => {
		const vs = one('{ "servers": { "inv": { "type": "http", "url": "https://inv.example/mcp", "headers": { "X-Api-Key": "k-1" } } } }');
		expect(vs).toMatchObject({ name: "inv", transport: "http", headers: { "X-Api-Key": "k-1" } });
		expect(editorFromParsed(vs)).toMatchObject({ auth: "custom", headers: [{ name: "X-Api-Key", value: "k-1", stored: false }] });
		const settings = one(`{
			// my settings
			"editor.fontSize": 13,
			"mcp": { "servers": { "old": { "type": "sse", "url": "https://old.example/sse", "headers": { "Authorization": "Bearer \${input:tok}" }, }, }, },
		}`);
		expect(settings.notes.join(" ")).toMatch(/SSE/);
		expect(settings.notes.join(" ")).toMatch(/Header Authorization refers to a placeholder/);
		expect(editorFromParsed(settings)).toMatchObject({ auth: "bearer", token: "" });
	});

	it("a single server object, an inner fragment, and a bare URL", () => {
		expect(one('{"url": "https://a.example/mcp", "headers": {"Authorization": "Bearer x"}}')).toMatchObject({ name: "a-example", transport: "http" });
		expect(one('"tools": {"command": "uvx", "args": ["mcp-server-time"]}')).toMatchObject({ name: "tools", command: "uvx" });
		expect(one('{"tools": {"command": "uvx"}}')).toMatchObject({ name: "tools", command: "uvx" });
		expect(one("https://mcp.example.net/mcp")).toMatchObject({ name: "mcp-example-net", transport: "http", headers: {} });
	});

	it("several servers are all offered; bad entries are skipped with a reason", () => {
		const r = parsePastedConfig(JSON.stringify({ mcpServers: { a: { url: "https://a.example/mcp" }, b: { command: "b-server" }, c: { nope: 1 } } }));
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.servers.map((s) => s.name)).toEqual(["a", "b"]);
		expect(r.skipped).toEqual(['"c" has neither a url nor a command']);
	});

	it("claude mcp add: http with headers, stdio with -e and -- args, add-json, several lines", () => {
		const http = one(`claude mcp add --transport http cmdb https://cmdb.example/mcp --header "Authorization: Bearer ${TOKEN}" -s user`);
		expect(http).toMatchObject({ name: "cmdb", transport: "http", url: "https://cmdb.example/mcp", headers: { Authorization: `Bearer ${TOKEN}` } });
		expect(editorFromParsed(http)).toMatchObject({ auth: "bearer", token: TOKEN });
		expect(one("$ claude mcp add docs https://docs.example/mcp")).toMatchObject({ transport: "http", url: "https://docs.example/mcp" });
		const stdio = one("claude mcp add github -e GITHUB_TOKEN=abc -e 'X=a b' -- npx -y @modelcontextprotocol/server-github");
		expect(stdio).toMatchObject({ name: "github", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: "abc", X: "a b" } });
		expect(one("claude mcp add -t sse legacy https://legacy.example/sse").notes.join(" ")).toMatch(/SSE/);
		expect(one(`claude mcp add-json weather '{"type":"stdio","command":"/usr/bin/weather","args":["--city","Paris"]}'`)).toMatchObject({ name: "weather", command: "/usr/bin/weather", args: ["--city", "Paris"] });
		const many = parsePastedConfig("claude mcp add a https://a.example/mcp\nclaude mcp add b \\\n  https://b.example/mcp");
		expect(many.ok && many.servers.map((s) => s.name)).toEqual(["a", "b"]);
		expect(shellWords(`a "b \\"c\\"" 'd e' f\\ g`)).toEqual(["a", 'b "c"', "d e", "f g"]);
	});

	it("secret-looking args and URL query tokens are noted without echoing them", () => {
		const s = one(`claude mcp add x -- server --api-key ${TOKEN}`);
		expect(s.notes.join(" ")).toMatch(/Argument 2 looks like a secret/);
		const q = one("https://a.example/mcp?api_key=sekrit123");
		expect(q.notes.join(" ")).toMatch(/"api_key"/);
		expect([...s.notes, ...q.notes].join(" ")).not.toMatch(new RegExp(`${TOKEN}|sekrit123`));
	});

	it("malformed input gives a clear error", () => {
		expect(parsePastedConfig("")).toEqual({ ok: false, error: "Paste a config first" });
		expect(parsePastedConfig('{"mcpServers": {')).toMatchObject({ ok: false, error: expect.stringContaining("Not valid JSON") });
		expect(parsePastedConfig('{"mcpServers": []}')).toMatchObject({ ok: false });
		expect(parsePastedConfig('{"foo": 1}')).toMatchObject({ ok: false, error: expect.stringContaining("No servers found") });
		expect(parsePastedConfig("hello world")).toMatchObject({ ok: false, error: expect.stringContaining("Not recognised") });
		expect(parsePastedConfig("claude mcp add 'unclosed https://x")).toMatchObject({ ok: false, error: expect.stringContaining("unclosed") });
		expect(parsePastedConfig("claude mcp add onlyname")).toMatchObject({ ok: false, error: expect.stringContaining("Missing") });
		expect(parsePastedConfig('claude mcp add x https://x.example -H "NoColon"')).toMatchObject({ ok: false, error: expect.stringContaining("Name: value") });
		expect(parsePastedConfig("claude mcp list")).toMatchObject({ ok: false });
	});
});

describe("paste config with OAuth", () => {
	it("claude mcp add --client-id fills the OAuth fields; a bare --client-secret is not eaten as the name", () => {
		const s = one("claude mcp add --transport http --client-id abc123 --client-secret linear https://mcp.linear.example/mcp");
		expect(s).toMatchObject({ name: "linear", transport: "http", url: "https://mcp.linear.example/mcp", oauth: { clientId: "abc123" } });
		expect(s.oauth).not.toHaveProperty("clientSecret");
		expect(s.notes.join(" ")).toMatch(/type it in the OAuth fields/);
		expect(s.notes.join(" ")).not.toMatch(/doesn't support/);
	});

	it("an inline --client-secret=… is kept, and --callback-port is noted", () => {
		const s = one("claude mcp add -t http --client-id x --client-secret=sekret-value-1 --callback-port 8080 n https://n.example/mcp");
		expect(s.oauth).toEqual({ clientId: "x", clientSecret: "sekret-value-1" });
		expect(s.notes.join(" ")).toMatch(/callback port/);
		expect(editorFromParsed(s)).toMatchObject({ auth: "oauth", oauthClientId: "x", oauthClientSecret: "sekret-value-1" });
	});

	it("an oauth object in JSON is read, and OAuth options on a stdio server are ignored with a note", () => {
		const s = one('{"mcpServers":{"n":{"url":"https://n.example/mcp","oauth":{"clientId":"id","scopes":["a","b"],"callbackPort":9}}}}');
		expect(s.oauth).toEqual({ clientId: "id", scope: "a b" });
		const t = one("claude mcp add --client-id x tool -- npx -y thing");
		expect(t.transport).toBe("stdio");
		expect(t).not.toHaveProperty("oauth");
		expect(t.notes.join(" ")).toMatch(/only apply to a URL server/);
	});
});
