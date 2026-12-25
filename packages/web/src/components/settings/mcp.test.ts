import type { McpServerView, McpView, ServerFrame } from "@jeffi/shared/protocol";
import { describe, expect, it, vi } from "vitest";
import { savedServerDraft } from "../../lib/mcp-draft.ts";
import { MockServer } from "../../mock/server.ts";
import { Controller } from "../../state/controller.ts";
import { initialState, reduce } from "../../state/store.ts";
import {
	bearerHeader,
	draftFromView,
	editorFromParsed,
	editorToDraft,
	emptyEditor,
	type EditorState,
	headersForAuth,
	nameFromSource,
	oauthDraft,
	sourceProblem,
	statusLabel,
	unusedSuggestions,
	wireAuth,
	nameFromUrl,
	pairsToRecord,
	sanitizeName,
	statusDot,
	toolClassLabel,
	validateEditor,
} from "./mcp-lib.ts";

const server: McpServerView = {
	name: "cmdb",
	origin: "ui",
	transport: "http",
	url: "https://inv.example/mcp",
	headers: [{ name: "Authorization", set: true }],
	env: [],
	enabled: true,
	status: "connected",
	tools: [{ name: "search", registered: "mcp__cmdb__search", readOnlyHint: true, suggested: "read" }],
	instructions: true,
};

describe("Settings → MCP servers helpers", () => {
	it("an editor for a saved server never holds a stored value", () => {
		const d = draftFromView(server);
		expect(d.headers).toEqual([{ name: "Authorization", value: "", stored: true }]);
		expect(d).toMatchObject({ auth: "bearer", token: "", nameAuto: false });
		expect(JSON.stringify(d)).not.toContain("Bearer");
		expect(emptyEditor()).toMatchObject({ transport: "http", enabled: true, headers: [], auth: "bearer", token: "", trust: "readonly-hints" });
	});

	it("sends only typed values; empty keeps, removed deletes", () => {
		expect(
			pairsToRecord([
				{ name: "Authorization", value: "", stored: true },
				{ name: "X-New", value: "v1", stored: false },
				{ name: "X-Old", value: "", stored: true, removed: true },
				{ name: " ", value: "ignored", stored: false },
			]),
		).toEqual({ "X-New": "v1", "X-Old": null });
	});

	it("maps status to a dot and explains the effective class", () => {
		expect(statusDot("failed")).toBe("unreachable");
		expect(statusDot("reconnecting")).toBe("connecting");
		expect(statusDot("disabled")).toBe("unknown");
		expect(toolClassLabel({ name: "x", registered: "mcp__a__x", suggested: "write" })).toContain("asks you");
		expect(toolClassLabel({ name: "x", registered: "mcp__a__x", suggested: "write", policyClass: "destructive", policySource: "glob" })).toBe("destructive (from a pattern)");
		expect(toolClassLabel({ name: "x", registered: "mcp__a__x", suggested: "read", policyClass: "read", policySource: "exact" })).toBe("read");
		expect(toolClassLabel({ name: "x", registered: "mcp__a__x", suggested: "read", policyClass: "read", policySource: "server" })).toBe("read (server trust)");
		const view: McpServerView = { name: "a", origin: "ui", transport: "http", url: "https://a/mcp", headers: [], env: [], enabled: true, status: "connected", tools: [], instructions: false };
		expect(draftFromView(view).trust).toBe("ask");
		expect(draftFromView({ ...view, trust: "readonly-all" }).trust).toBe("readonly-all");
	});

	it("the store keeps the latest mcp_view and the screen flag", () => {
		const view: McpView = { servers: [server] };
		let s = reduce(initialState(), { type: "frame", frame: { type: "mcp_view", view } as ServerFrame });
		expect(s.mcpView).toBe(view);
		s = reduce(s, { type: "settings_open", section: "mcp" });
		expect(s.settings?.section).toBe("mcp");
	});
});

const TOKEN = "ghp_abcdefghijklmnop1234567890";

describe("Bearer token", () => {
	it("sends Authorization: Bearer <token> and never doubles the prefix", () => {
		expect(bearerHeader(TOKEN)).toBe(`Bearer ${TOKEN}`);
		expect(bearerHeader(`Bearer ${TOKEN}`)).toBe(`Bearer ${TOKEN}`);
		expect(bearerHeader(`  bearer   ${TOKEN}  `)).toBe(`Bearer ${TOKEN}`);
		expect(bearerHeader(`Authorization: Bearer ${TOKEN}`)).toBe(`Bearer ${TOKEN}`);
		const state: EditorState = { ...emptyEditor(), name: "gh", url: "https://api.example/mcp", token: `Bearer ${TOKEN}` };
		expect(editorToDraft(state)).toEqual({ name: "gh", transport: "http", url: "https://api.example/mcp", headers: { Authorization: `Bearer ${TOKEN}` }, auth: "headers", enabled: true, trust: "readonly-hints" });
	});

	it("an empty token sends nothing (and keeps a stored one); None and a mode switch delete stored headers explicitly", () => {
		expect(headersForAuth({ ...emptyEditor(), token: "" })).toEqual({});
		const saved = draftFromView({ ...server, headers: [{ name: "Authorization", set: true }] });
		expect(headersForAuth(saved)).toEqual({});
		expect(headersForAuth({ ...saved, auth: "none" })).toEqual({ Authorization: null });
		const custom = draftFromView({ ...server, headers: [{ name: "X-Api-Key", set: true }] });
		expect(custom.auth).toBe("custom");
		expect(headersForAuth({ ...custom, auth: "bearer", token: "t0k" })).toEqual({ "X-Api-Key": null, Authorization: "Bearer t0k" });
		expect(headersForAuth({ ...custom, auth: "custom" })).toEqual({});
	});
});

describe("validation", () => {
	const ok: EditorState = { ...emptyEditor(), name: "inv", url: "https://inv.example/mcp" };
	it("accepts a minimal HTTP server", () => {
		expect(validateEditor(ok)).toBeNull();
	});
	it("a header value with an empty name is an error, not dropped", () => {
		const state: EditorState = { ...ok, auth: "custom", headers: [{ name: "", value: `Bearer ${TOKEN}`, stored: false }] };
		expect(validateEditor(state)).toEqual({ field: "pair-name-0", message: "Header 1 has a value but no name (e.g. Authorization)" });
		// A fully empty row is fine (ignored).
		expect(validateEditor({ ...ok, auth: "custom", headers: [{ name: "", value: "", stored: false }] })).toBeNull();
		// Env rows likewise.
		expect(validateEditor({ ...ok, transport: "stdio", command: "npx", env: [{ name: " ", value: "v", stored: false }] })?.field).toBe("pair-name-0");
	});
	it("flags bad names, URLs, header names, duplicates and missing commands", () => {
		expect(validateEditor({ ...ok, name: "" })?.field).toBe("name");
		expect(validateEditor({ ...ok, name: "a b" })?.field).toBe("name");
		expect(validateEditor({ ...ok, url: "ftp://x" })?.field).toBe("url");
		expect(validateEditor({ ...ok, auth: "custom", headers: [{ name: "Bad Header", value: "v", stored: false }] })?.message).toContain("letters, digits");
		expect(validateEditor({ ...ok, auth: "custom", headers: [{ name: "X-A", value: "1", stored: false }, { name: "x-a", value: "2", stored: false }] })?.field).toBe("pair-name-1");
		expect(validateEditor({ ...ok, transport: "stdio" })?.field).toBe("command");
		expect(validateEditor({ ...ok, token: "abc\ndef" })?.field).toBe("token");
		// Header rows are not checked in bearer mode (they are not sent).
		expect(validateEditor({ ...ok, auth: "bearer", headers: [{ name: "", value: "x", stored: false }] })).toBeNull();
	});
	it("names come from the URL host, sanitised", () => {
		expect(nameFromUrl("https://www.mcp.example.com/mcp")).toBe("mcp-example-com");
		expect(nameFromUrl("http://127.0.0.1:8080/mcp")).toBe("127-0-0-1");
		expect(nameFromUrl("not a url")).toBe("");
		expect(sanitizeName("My Server (prod)!")).toBe("My-Server-prod");
		expect(sanitizeName("x".repeat(60))).toHaveLength(40);
	});
});

const oauthServer: McpServerView = {
	name: "linear",
	origin: "ui",
	transport: "http",
	url: "https://mcp.linear.example/mcp",
	headers: [{ name: "X-Old", set: true }],
	env: [],
	enabled: true,
	trust: "readonly-hints",
	status: "needs_auth",
	auth: "oauth",
	oauth: { clientId: "abc", clientSecretSet: true, scope: "read write", authServerMetadataUrl: "https://auth.linear.example/.well-known/oauth-authorization-server" },
	tools: [],
	instructions: false,
};
const sourceServer: McpServerView = {
	name: "weather",
	origin: "ui",
	transport: "stdio",
	command: "/data/mcp/installed/weather/bin/weather-mcp",
	args: [],
	headers: [],
	env: [{ name: "API_KEY", set: true }],
	enabled: true,
	trust: "ask",
	status: "connected",
	source: { source: "npm:@acme/weather-mcp@1.2.0", bin: "weather-mcp" },
	installed: { source: "npm:@acme/weather-mcp@1.2.0", version: "1.2.0", bin: "weather-mcp", installedAt: 1 },
	tools: [],
	instructions: false,
};

describe("OAuth servers", () => {
	it("an editor for an OAuth server shows its settings and never a secret", () => {
		const d = draftFromView(oauthServer);
		expect(d).toMatchObject({ auth: "oauth", oauthClientId: "abc", oauthClientSecret: "", oauthSecretStored: true, oauthScope: "read write", oauthMetadataUrl: expect.stringContaining("auth.linear") });
	});

	it("maps the editor's modes onto the wire: a token and custom rows are both headers", () => {
		expect(["none", "bearer", "custom", "oauth"].map((m) => wireAuth(m as "none"))).toEqual(["none", "headers", "headers", "oauth"]);
		expect(editorToDraft({ ...emptyEditor(), name: "a", url: "https://a/mcp", auth: "none" })).toMatchObject({ auth: "none", headers: {} });
	});

	it("saving as OAuth sends the settings, drops stored headers and keeps a stored client secret", () => {
		const d = editorToDraft(draftFromView(oauthServer), "linear");
		expect(d).toMatchObject({ transport: "http", auth: "oauth", headers: { "X-Old": null }, oauth: { clientId: "abc", scope: "read write" } });
		expect(d.oauth).not.toHaveProperty("clientSecret");
		const typed = editorToDraft({ ...draftFromView(oauthServer), oauthClientSecret: " s3cret-value " }, "linear");
		expect(typed.oauth?.clientSecret).toBe("s3cret-value");
		const cleared = editorToDraft({ ...draftFromView(oauthServer), oauthClearSecret: true }, "linear");
		expect(cleared.oauth?.clientSecret).toBeNull();
	});

	it("emptied optional fields remove the saved value, but a new server sends nothing for them", () => {
		const blank = { ...emptyEditor(), name: "n", url: "https://n/mcp", auth: "oauth" as const };
		expect(oauthDraft(blank, false)).toEqual({});
		expect(oauthDraft({ ...blank, oauthClientId: "x" }, false)).toEqual({ clientId: "x" });
		expect(oauthDraft(blank, true)).toEqual({ clientId: null, scope: null, authServerMetadataUrl: null });
	});

	it("checks the metadata address and a client secret (typed or stored) without a client id", () => {
		const base = { ...emptyEditor(), name: "n", url: "https://n/mcp", auth: "oauth" as const };
		expect(validateEditor(base)).toBeNull();
		expect(validateEditor({ ...base, oauthMetadataUrl: "ftp://x" })?.field).toBe("oauth-metadata");
		expect(validateEditor({ ...base, oauthClientSecret: "abc" })?.field).toBe("oauth-client-id");
		const stored = { ...draftFromView(oauthServer), oauthClientId: "" };
		expect(validateEditor(stored)?.field).toBe("oauth-client-id");
		expect(validateEditor({ ...stored, oauthClearSecret: true })).toBeNull();
		expect(oauthDraft(stored, true)).toMatchObject({ clientId: null, clientSecret: null });
	});

	it("needs_auth is a calm state, not a failure", () => {
		expect(statusDot("needs_auth")).toBe("untrusted");
		expect(statusLabel("needs_auth")).toBe("needs sign-in");
		expect(statusLabel("connected")).toBe("connected");
	});

	it("a pasted OAuth server fills the OAuth fields", () => {
		const e = editorFromParsed({ name: "linear", transport: "http", url: "https://mcp.linear.example/mcp", headers: {}, env: {}, oauth: { clientId: "id1", scope: "read" }, notes: [] });
		expect(e).toMatchObject({ auth: "oauth", oauthClientId: "id1", oauthScope: "read" });
	});
});

describe("Installing from a package source", () => {
	it("accepts npm:, pypi:, git:<host>/<owner>/<repo>[@ref] and https:// git sources matching parsePackageSource", () => {
		for (const ok of [
			"npm:@acme/weather-mcp",
			"npm:server@1.2.3",
			"pypi:mcp-server-git",
			"pypi:mcp-server-time==0.6.2",
			"git:github.com/acme/tool",
			"git:github.com/acme/tool.git@v1.0",
			"git:github.com/acme/tool@feature/x",
			"https://github.com/acme/tool",
			"https://github.com/acme/tool.git#v1.0",
		]) {
			expect(sourceProblem(ok), ok).toBeUndefined();
		}
		expect(sourceProblem("")).toMatch(/npm:/);
		expect(sourceProblem("weather-mcp")).toMatch(/Start with/);
		expect(sourceProblem("npm:Bad Name")).toMatch(/no spaces/);
		expect(sourceProblem("npm:")).toMatch(/npm package/);
		for (const bad of [
			"git:https://github.com/acme/tool",
			"git:http://github.com/acme/tool",
			"git:ssh://github.com/acme/tool",
			"git:git@github.com:acme/tool.git",
			"git:ftp://x",
			"git:github.com/acme",
			"git:github.com/acme/tool@-flag",
			"git:github.com/acme/tool@a..b",
			"http://github.com/acme/tool",
			"https://user:pw@github.com/acme/tool",
			"https://github.com/acme/tool?x=1",
			"https://localhost/acme/tool",
			"https://box.local/acme/tool",
			"https://127.0.0.1/acme/tool",
			"https://github.com/acme/tool#-bad",
		]) {
			expect(sourceProblem(bad), bad).toBeTypeOf("string");
		}
	});

	it("names a server from its source", () => {
		expect(nameFromSource("npm:@acme/weather-mcp@1.2.0")).toBe("weather-mcp");
		expect(nameFromSource("npm:plain")).toBe("plain");
		expect(nameFromSource("pypi:mcp-server-time==0.6.2")).toBe("mcp-server-time");
		expect(nameFromSource("git:github.com/acme/tool.git@v1.0")).toBe("tool");
		expect(nameFromSource("git:github.com/acme/tool@feature/x")).toBe("tool");
		expect(nameFromSource("https://github.com/acme/tool.git#main")).toBe("tool");
	});

	it("builds the draft: the source replaces the command, there are no arguments", () => {
		const state = { ...emptyEditor(), transport: "stdio" as const, program: "source" as const, name: "weather", source: " npm:@acme/weather-mcp ", bin: "weather-mcp", env: [{ name: "API_KEY", value: "k", stored: false }] };
		const d = editorToDraft(state);
		expect(d).toEqual({ name: "weather", transport: "stdio", source: { source: "npm:@acme/weather-mcp", bin: "weather-mcp" }, command: "weather-mcp", env: { API_KEY: "k" }, enabled: true, trust: "readonly-hints" });
		expect(d).not.toHaveProperty("reinstall");
		expect(validateEditor({ ...state, source: "weather" })?.field).toBe("source");
		expect(validateEditor(state)).toBeNull();
	});

	it("Python build scripts are sent only when switched on, and never for npm", () => {
		const py = { ...emptyEditor(), transport: "stdio" as const, program: "source" as const, name: "t", source: "pypi:thing" };
		expect(editorToDraft(py).source).toEqual({ source: "pypi:thing" });
		expect(editorToDraft({ ...py, allowBuild: true }).source).toEqual({ source: "pypi:thing", allowBuild: true });
		expect(editorToDraft({ ...py, source: "npm:thing", allowBuild: true }).source).toEqual({ source: "npm:thing" });
	});

	it("an editor for an installed server holds its source and no stored value", () => {
		const d = draftFromView(sourceServer);
		expect(d).toMatchObject({ program: "source", source: "npm:@acme/weather-mcp@1.2.0", bin: "weather-mcp", env: [{ name: "API_KEY", value: "", stored: true }] });
	});

	it("suggested variables: one chip per name not already a row", () => {
		const rows = [{ name: "api_key", value: "", stored: true }];
		expect(unusedSuggestions(["API_KEY", "REGION", "bad name"], rows)).toEqual(["REGION"]);
	});
});

describe("Saving a saved server again", () => {
	it("carries the source and the auth mode, omits secrets, and reinstalls only when asked", () => {
		expect(savedServerDraft(sourceServer, { trust: "readonly-hints" })).toEqual({
			name: "weather",
			previousName: "weather",
			transport: "stdio",
			enabled: true,
			trust: "readonly-hints",
			source: sourceServer.source,
		});
		expect(savedServerDraft(sourceServer)).not.toHaveProperty("reinstall");
		expect(savedServerDraft(sourceServer, { reinstall: true })).toMatchObject({ reinstall: true, source: sourceServer.source });
		const o = savedServerDraft(oauthServer, { trust: "ask" });
		expect(o).toMatchObject({ auth: "oauth", trust: "ask" });
		expect(o).not.toHaveProperty("url");
		expect(o).not.toHaveProperty("headers");
		expect(o).not.toHaveProperty("oauth");
		expect(o).not.toHaveProperty("source");
	});

	it("an edit sends the address, command and arguments only when they were changed", () => {
		const web = draftFromView({ ...oauthServer, url: "https://x.example/mcp?api_key=[REDACTED]" });
		expect(editorToDraft(web, "linear")).not.toHaveProperty("url");
		expect(editorToDraft({ ...web, url: "https://x.example/other" }, "linear").url).toBe("https://x.example/other");
		const local = draftFromView({ ...sourceServer, source: undefined, command: "node", args: ["a b", "--token=[REDACTED]"] });
		expect(editorToDraft(local, "weather")).not.toHaveProperty("command");
		expect(editorToDraft(local, "weather")).not.toHaveProperty("args");
		expect(editorToDraft({ ...local, args: "x  y" }, "weather").args).toEqual(["x", "y"]);
		expect(editorToDraft({ ...local, args: "" }, "weather").args).toEqual([]);
	});

	it("the controller sends only the trust for a trust change, and a source save waits for the install", async () => {
		const ctl = new Controller({ createSocket: () => new MockServer({}).connect() });
		const request = vi.spyOn(ctl.client, "request").mockResolvedValue({ ok: true });
		await ctl.mcpSetTrust("weather", "readonly-hints");
		expect(request).toHaveBeenLastCalledWith({ type: "mcp_trust", name: "weather", trust: "readonly-hints" }, 30_000);
		await ctl.mcpSave(savedServerDraft(sourceServer, { reinstall: true }));
		expect(request).toHaveBeenLastCalledWith({ type: "mcp_save", draft: expect.objectContaining({ source: sourceServer.source }) }, 600_000);
		await ctl.mcpSignIn("linear");
		expect(request).toHaveBeenLastCalledWith({ type: "mcp_signin", server: "linear" }, 30_000);
		await ctl.mcpSignIn("linear", undefined, { paste: true });
		expect(request).toHaveBeenLastCalledWith({ type: "mcp_signin", server: "linear", paste: true }, 30_000);
		await ctl.mcpSignIn("linear", "http://127.0.0.1/callback?code=x");
		expect(request).toHaveBeenLastCalledWith({ type: "mcp_signin", server: "linear", redirectUrl: "http://127.0.0.1/callback?code=x" }, 30_000);
	});
});
