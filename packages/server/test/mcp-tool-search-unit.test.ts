/** `tool_search`: a named server's tools, its state said first, and nobody learns of a server they may not use. Hermetic. */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { McpServerInfo } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { type MemberOwnerLookup, searchableServers, type SearchServerDeps } from "../src/harness/member-tools.ts";
import { toolSearchExtension } from "../src/mcp/tool-search.ts";

type Server = ReturnType<SearchServerDeps["mcp"]["searchServers"]>[number];
const server = (name: string, locals: string[], extra: Partial<Server> = {}): Server => ({
	name,
	status: "connected",
	tools: locals.map((t) => `mcp__${name.replace(/-/g, "_")}__${t}`),
	oauth: false,
	household: false,
	...extra,
});
const deferredTool = (name: string, description = `${name} tool`) => ({ name, description, parameters: { type: "object", properties: {} } });

const CALC = server("calc-mcp", ["run_python", "template_fill", "plot", "units", "convert", "solve", "history"]);
const OTHER = server("files", ["python_script_template", "calculator"]);
const DESCRIPTIONS: Record<string, string> = {
	mcp__calc_mcp__run_python: "Run a python script",
	mcp__calc_mcp__template_fill: "Fill a template",
	mcp__files__python_script_template: "python script template calculator",
	mcp__files__calculator: "calculator",
};

const PEOPLE: Record<number, ReturnType<MemberOwnerLookup>> = {
	1: { role: "admin", canAutomations: true },
	2: { role: "member", canAutomations: false },
	3: { role: "restricted", canAutomations: false },
	4: { role: "member", canAutomations: false, allowedAreas: ["kitchen"] },
};

interface Ask {
	query: string;
	limit?: number;
	/** Who sent the message; null: nobody. */
	userId?: number | null;
	meta?: Record<string, unknown>;
	servers?: Server[];
	/** Names the chat offers deferred (default: every server's) and already in the tool list. */
	deferred?: string[];
	offered?: string[];
	signedIn?: string[];
}

async function search(ask: Ask): Promise<{ text: string; loaded: string[] }> {
	const userId = ask.userId === undefined ? 1 : ask.userId;
	const servers = ask.servers ?? [CALC, OTHER];
	const names = ask.deferred ?? servers.flatMap((s) => s.tools);
	const deps: SearchServerDeps = {
		mcp: { searchServers: () => servers },
		ownerOf: (id) => PEOPLE[id],
		services: () => (ask.signedIn ?? []).map((name) => ({ server: name, status: "signed_in" as const })),
	};
	const tool = toolSearchExtension((api, context) => searchableServers(api, context, deps)).tools![0]!;
	const api = {
		conversationId: 1,
		memo: async () => (userId === null ? undefined : { entry: 1, userId }),
		snapshot: async () => ask.meta ?? { kind: "chat", ownerUserId: userId ?? 1 },
		agent: async () => ({ deferred: names.map((n) => deferredTool(n, DESCRIPTIONS[n])), tools: (ask.offered ?? []).map((n) => deferredTool(n)) }),
	};
	const result = (await tool.execute({ query: ask.query, ...(ask.limit === undefined ? {} : { limit: ask.limit }) } as never, api as never, BACKGROUND_CONTEXT)) as unknown as {
		output: { text: string }[];
		details: { loaded: string[] };
		control?: { addTools: string[] };
	};
	expect(result.control?.addTools ?? []).toEqual(result.details.loaded);
	return { text: result.output[0]!.text, loaded: result.details.loaded };
}

describe("tool_search", () => {
	it("keeps to the named server, ranked by the other words, and lists its further tools", async () => {
		const found = await search({ query: "calc-mcp python script template calculator" });
		expect(found.loaded.sort()).toEqual(["mcp__calc_mcp__run_python", "mcp__calc_mcp__template_fill"]);
		expect(found.text).toContain("Further calc-mcp tools, not loaded (search a name to load it): mcp__calc_mcp__plot, ");
		expect(found.text).not.toContain("mcp__files__");
	});

	it("splits a camel-case word, as written, into the words of a tool's name", async () => {
		const cal = server("cal", ["listEvents"]);
		expect((await search({ query: "listEvents", servers: [cal] })).loaded).toEqual(cal.tools);
	});

	it("takes a one-word server name without mcp__ as a plain word too", async () => {
		const found = server("search", ["find_page", "crawl"]);
		const ask = (query: string, limit?: number) =>
			search({ query, servers: [found], deferred: [...found.tools, "logs_query"], ...(limit === undefined ? {} : { limit }) });
		expect((await ask("search logs")).loaded).toContain("logs_query");
		// Its tools that match the other words come first; its others are not loaded for their place in the list.
		expect((await ask("search crawl", 1)).loaded).toEqual(["mcp__search__crawl"]);
		const other = await ask("search logs_query");
		expect(other.loaded[0]).toBe("logs_query");
		expect((await ask("search crawl", 1)).text).toContain("Further search tools, not loaded (search a name to load it): mcp__search__find_page");
		// The name alone, and words that find nothing: the server's first tools.
		expect((await ask("search")).loaded.slice(0, 2)).toEqual(found.tools);
		expect((await search({ query: "notes zzz", servers: [server("notes", ["find"])], deferred: ["mcp__notes__find"] })).loaded).toEqual(["mcp__notes__find"]);
		// Written with mcp__, it is the server only.
		expect((await ask("mcp__search logs")).loaded).toEqual(found.tools);
	});

	it("finds the server in any spelling and loads 5 tools by default, `limit` otherwise", async () => {
		for (const query of ["Calc MCP", "calc_mcp", "CALCMCP", "mcp__calc-mcp"]) {
			const found = await search({ query });
			expect(found.loaded, query).toEqual(CALC.tools.slice(0, 5));
		}
		expect((await search({ query: "calc-mcp", limit: 2 })).loaded).toHaveLength(2);
		expect((await search({ query: "tool", userId: null })).loaded).toHaveLength(5);
	});

	it("bounds the listed names", async () => {
		const big = server("big", Array.from({ length: 50 }, (_, i) => `t${i}`));
		const found = await search({ query: "big", servers: [big] });
		expect(found.text).toContain("mcp__big__t34 and 15 more");
		expect(found.text).not.toContain("mcp__big__t35");
	});

	it("loads an exact tool name, and tools already in the list are said, not replaced by others", async () => {
		// Another tool whose name happens to hold a server's name.
		expect((await search({ query: "files_list", deferred: [...OTHER.tools, "files_list"] })).loaded[0]).toBe("files_list");
		const found = await search({ query: "calc-mcp python", deferred: OTHER.tools, offered: CALC.tools.slice(0, 2) });
		expect(found.loaded).toEqual([]);
		expect(found.text).toBe(`Already in your tool list from calc-mcp: ${CALC.tools.slice(0, 2).join(", ")}`);
	});

	it.each<[McpServerInfo["status"], string]>([
		["connecting", "calc-mcp is still connecting"],
		["reconnecting", "calc-mcp lost its connection and is reconnecting"],
		["failed", "calc-mcp failed to start"],
		["disabled", "calc-mcp is switched off"],
		["needs_auth", "calc-mcp needs you to sign in"],
	])("says first that a named server is %s, and loads nothing unrelated", async (status, sentence) => {
		const down = server("calc-mcp", [], { status, oauth: status === "needs_auth" });
		const found = await search({ query: "calc-mcp python", servers: [down, OTHER] });
		expect(found.text.startsWith(sentence)).toBe(true);
		expect(found.loaded).toEqual([]);
	});

	it("tells a person who has not signed in to do so, though someone else's sign-in listed the tools", async () => {
		const notes = server("notes", ["find"], { oauth: true });
		expect((await search({ query: "notes", servers: [notes] })).text).toMatch(/^notes needs you to sign in/);
		expect((await search({ query: "notes", servers: [notes], signedIn: ["notes"] })).text).toMatch(/^Loaded 1 tool\./);
	});

	it("never names a server, its state or a filtered tool to someone who may not use it here", async () => {
		const admins = server("vaulted", ["open"], { status: "failed" });
		const shared = server("house", ["lights"], { household: true, status: "disabled" });
		const personal = server("notes", ["find"], { oauth: true });
		const query = "vaulted house notes";
		const run = (extra: Partial<Ask>) => search({ query, servers: [admins, shared, personal], deferred: [], signedIn: [], ...extra });
		const none = "No matching tools found.";
		// Nobody behind the run, an unknown or restricted account: no server.
		for (const userId of [null, 9, 3]) expect((await run({ userId })).text, String(userId)).toBe(none);
		// A member's own chat: only the servers they sign in to.
		const member = (await run({ userId: 2 })).text;
		expect(member).toContain("notes needs you to sign in");
		expect(member).not.toMatch(/vaulted|house/);
		// A household chat, also for an admin: opened servers too, never the admin's.
		const household = { kind: "chat", ownerUserId: 1, visibility: "household" };
		for (const userId of [1, 2]) {
			const text = (await run({ userId, meta: household })).text;
			expect(text).toContain("house is switched off");
			expect(text).not.toContain("vaulted");
		}
		// A restricted account gets nothing there either.
		expect((await run({ userId: 3, meta: household })).text).toBe(none);
		// A room-limited member gets nothing opened to the household.
		expect((await run({ userId: 4, meta: household })).text).not.toContain("house");
		// The admin's own chat: everything.
		expect((await run({ userId: 1 })).text).toContain("vaulted failed to start");
		// A tool the chat does not offer is neither loaded nor listed.
		const filtered = await search({ query: "calc-mcp", deferred: [CALC.tools[0]!] });
		expect(filtered.loaded).toEqual([CALC.tools[0]]);
		expect(filtered.text).not.toContain(CALC.tools[1]);
	});
});
