/**
 * `tool_search`: loads deferred tools. A query that names an MCP server (any spelling of `-`, `_`, blanks or case, also
 * `mcp__name`) stays within that server's tools; a name of one word without `mcp__` may be a plain word, so the server's
 * tools only come first and all others are searched too. The server's further tools are listed, and a server that cannot
 * be used now is said first. It knows only the servers the caller may learn of (`SearchServers`) and only tools this chat offers.
 */
import type { Context } from "@earendil-works/chord/context";
import { type DiscoveryTool, searchCatalog } from "@earendil-works/pi-codemode/discovery";
import { defineExtension, defineTool, type Extension, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { signInRefusal } from "./oauth-tools.ts";

const TOOL_SEARCH_TOOL = "tool_search";
const DEFAULT_LIMIT = 5;
const LIMIT_MAX = 20;
/** Reading a query takes longer than its length grows. */
const QUERY_MAX = 500;
/** Tool names of a named server listed at most, per list. */
const LISTED_NAMES = 30;
const SENTENCE_MAX = 300;
/** A tool's name as it stands in a query, also in backticks. */
const NAME = /[\p{L}\p{M}\p{N}_-]+/gu;
/** Words that say nothing next to a tool's name. */
const FILLER: ReadonlySet<string> = new Set(["the", "and", "tool", "tools"]);

export interface SearchServer {
	name: string;
	/** Registered names of its tools, whether or not this chat offers them. */
	tools: readonly string[];
	/** Why it cannot be used now; absent when it can. */
	state?: "connecting" | "reconnecting" | "failed" | "disabled" | "needs_auth";
}

/** The servers the caller of this call may learn of; none when the caller cannot be told. */
export type SearchServers = (api: ToolExecutionApi, context: Context) => Promise<readonly SearchServer[]>;

const STATE_SENTENCE: Record<NonNullable<SearchServer["state"]>, (name: string) => string> = {
	connecting: (name) => `${name} is still connecting; search again shortly.`,
	reconnecting: (name) => `${name} lost its connection and is reconnecting; its tools fail until it is back.`,
	failed: (name) => `${name} failed to start; an admin can check it in Settings → MCP servers.`,
	disabled: (name) => `${name} is switched off in Settings → MCP servers.`,
	needs_auth: (name) => signInRefusal(name).refusal,
};

const WORD = /[\p{L}\p{M}\p{N}]+/gu;
const wordsOf = (text: string): string[] => text.match(WORD) ?? [];

/**
 * The servers the query names, its other words and all its words, each as written. `only`: a name was written that
 * cannot be a plain word (several words, or with `mcp__`). "mcp" says nothing: every MCP tool's name has it.
 */
function readQuery(query: string, servers: readonly SearchServer[]): { named: SearchServer[]; only: boolean; rest: string; all: string } {
	const matches = [...query.matchAll(WORD)];
	const words = matches.map((m) => m[0]);
	const keys = new Map(servers.map((s) => [s, wordsOf(s.name).join("").toLowerCase()]));
	const named = new Set<SearchServer>();
	let only = false;
	const rest: string[] = [];
	for (let from = 0; from < words.length; ) {
		let to = words.length;
		let hits: SearchServer[] = [];
		for (; to > from; to--) {
			const joined = words.slice(from, to).join("").toLowerCase();
			hits = servers.filter((s) => keys.get(s) === joined);
			if (hits.length > 0) break;
		}
		for (const hit of hits) named.add(hit);
		if (hits.length > 0) only ||= /mcp__$/i.test(query.slice(0, matches[from]!.index)) || hits.some((s) => wordsOf(s.name).length > 1);
		else rest.push(words[from]!);
		from = hits.length > 0 ? to : from + 1;
	}
	const meant = (list: string[]) => list.filter((w) => w.toLowerCase() !== "mcp").join(" ");
	return { named: [...named], only, rest: meant(rest), all: meant(words) };
}

/**
 * The tools the query names whole, and the query without them. Only a name with `_` counts: `show` or `browser` may be
 * plain words.
 */
function namedWhole(query: string, names: ReadonlySet<string>): { named: string[]; left: string } {
	const named = new Set<string>();
	const left = query.replace(NAME, (word) => {
		if (!word.includes("_") || !names.has(word)) return word;
		named.add(word);
		return " ";
	});
	return { named: [...named], left };
}

/**
 * The words that still say something next to the named tools. When all of them are parts of those tools' names they say
 * nothing new; beside other words such a part is meant, as "applet" in "applet_draft approve applet".
 */
function telling(words: string, named: readonly string[]): string {
	const parts = new Set(named.flatMap((n) => wordsOf(n.toLowerCase())));
	const said = wordsOf(words).filter((w) => [...w].length > 2 && !FILLER.has(w.toLowerCase()));
	return said.every((w) => parts.has(w.toLowerCase())) ? "" : said.join(" ");
}

/** A description's first sentence: MCP servers break theirs over lines. */
function firstSentence(description: string): string {
	const paragraph = description.trim().split(/\r?\n[^\S\n]*\r?\n/)[0]!.replace(/\s*\n\s*/g, " ");
	// "e.g. nginx" does not end it: a capital letter must follow.
	const end = /[.!?](?=\s+\p{Lu})/u.exec(paragraph);
	const sentence = end === null ? paragraph : paragraph.slice(0, end.index + 1);
	if (sentence.length <= SENTENCE_MAX) return sentence;
	const cut = sentence.lastIndexOf(" ", SENTENCE_MAX - 1);
	return `${sentence.slice(0, cut > 0 ? cut : SENTENCE_MAX - 1)}…`;
}

/** The names of the best `max` of `tools` for the words. */
function rank(tools: readonly { name: string; description: string; parameters: unknown }[], words: string, max: number): string[] {
	const catalog = { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters as DiscoveryTool["inputSchema"] })), namespaces: [] };
	return searchCatalog(catalog, words, max).map((t) => t.name);
}

function nameList(names: readonly string[]): string {
	const more = names.length - LISTED_NAMES;
	return `${names.slice(0, LISTED_NAMES).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

export function toolSearchExtension(servers: SearchServers): Extension {
	const search = defineTool({
		name: TOOL_SEARCH_TOOL,
		description: `# Tool discovery\n\nSearches the tools that were not provided upfront, such as those of MCP servers, and makes the matching ones callable from your next call. Name an MCP server in the query to get its tools first, or write it as \`mcp__name\` to search only its tools; the answer then lists its further tool names.`,
		parameters: obj(
			{
				query: str({ description: "What you want to do, with the MCP server's name if you know it." }),
				limit: opt(num({ description: `Maximum number of tools to load, at most ${LIMIT_MAX}. Defaults to ${DEFAULT_LIMIT}.` })),
			},
			{ open: true },
		),
		// Searching changes what the model is offered; scripts have their own `searchTools()`.
		callers: ["model"],
		replay: "safe",
		async execute({ query, limit }, api, context) {
			if (query.trim() === "") throw new Error("query must not be empty");
			if (query.length > QUERY_MAX) throw new Error(`The query is too long. Use at most ${QUERY_MAX} characters.`);
			if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) throw new Error("limit must be a positive integer");
			const max = Math.min(limit ?? DEFAULT_LIMIT, LIMIT_MAX);
			const agent = await api.agent(context);
			const inList = new Set(agent.tools.map((t) => t.name));
			const whole = namedWhole(query, new Set([...inList, ...agent.deferred.map((t) => t.name)]));
			const known = await servers(api, context);
			const read = readQuery(whole.left, known);
			const { named, only } = read;
			const byName = whole.named.length > 0;
			// Beside tools named whole, the words that still tell something are ranked with those names, as their context.
			const inContext = (words: string) => {
				if (!byName) return words;
				const said = telling(words, whole.named);
				return said === "" ? "" : [...whole.named.map((n) => n.replace(/^mcp__/, "")), said].join(" ");
			};
			const rest = inContext(read.rest);
			const all = inContext(read.all);
			const namedTools = new Set(named.flatMap((s) => s.tools));
			const own = agent.deferred.filter((t) => namedTools.has(t.name));
			const first = own.map((t) => t.name);
			const matched = rank(own, rest, max);
			let found: string[];
			/** The server the search stayed in because its tool was named. */
			let stayed: SearchServer | undefined;
			// Tools named whole and no other word: only those.
			if (byName && all === "" && named.length === 0) found = [];
			else if (named.length === 0) {
				// One MCP tool named whole, and no server: the other words are about its server.
				const home = whole.named.length === 1 ? known.find((s) => s.tools.includes(whole.named[0]!)) : undefined;
				if (rest !== "") stayed = home;
				found = rank(home === undefined ? agent.deferred : agent.deferred.filter((t) => home.tools.includes(t.name)), rest, max);
			}
			// A server named with no word that tells its tools apart: its first ones.
			else if (only) found = matched.length === 0 ? first : matched;
			else {
				found = [...(rest === "" ? first : matched), ...rank(agent.deferred, all, max)];
				if (found.length === 0) found = first;
			}
			// The whole query may be the name of a tool without `_`.
			const exact = [...whole.named, query.trim()].filter((name) => agent.deferred.some((t) => t.name === name));
			const loaded = [...new Set([...exact, ...found])].slice(0, max);
			const over = [...new Set(exact)].filter((name) => !loaded.includes(name));

			// Said first: of each server the query names, or whose tool it names.
			const concerned = new Set([...named, ...known.filter((s) => s.tools.some((t) => whole.named.includes(t)))]);
			const lines = [...concerned].flatMap((s) => (s.state === undefined ? [] : [STATE_SENTENCE[s.state](s.name)]));
			const there = whole.named.filter((n) => inList.has(n) && !namedTools.has(n));
			if (there.length > 0) lines.push(`Already in your tool list: ${nameList(there)}`);
			if (loaded.length > 0) {
				lines.push(`Loaded ${loaded.length} ${loaded.length === 1 ? "tool. It is" : "tools. They are"} available from your next call:`);
				for (const name of loaded) lines.push(`- ${name}: ${firstSentence(agent.deferred.find((t) => t.name === name)!.description)}`);
			}
			if (stayed !== undefined) lines.push(`Searched only ${stayed.name}, since you named its tool. Name another tool or server to search wider.`);
			if (over.length > 0) lines.push(`Named but not loaded, over the limit of ${max} (search again for them): ${nameList(over)}`);
			for (const server of named) {
				const own = new Set(server.tools);
				const offered = agent.tools.map((t) => t.name).filter((n) => own.has(n));
				const further = agent.deferred.map((t) => t.name).filter((n) => own.has(n) && !loaded.includes(n));
				if (offered.length > 0) lines.push(`Already in your tool list from ${server.name}: ${nameList(offered)}`);
				if (further.length > 0) lines.push(`Further ${server.name} tools, not loaded (search a name to load it): ${nameList(further)}`);
				if (server.state === undefined && !agent.deferred.some((t) => own.has(t.name)) && offered.length === 0) lines.push(`No tool of ${server.name} is available in this chat.`);
			}
			return {
				output: [{ type: "text" as const, text: lines.length === 0 ? "No matching tools found." : lines.join("\n") }],
				details: { loaded },
				...(loaded.length === 0 ? {} : { control: { addTools: loaded } }),
			};
		},
	});
	return defineExtension({ name: "jeffi-tool-search", tools: [search as unknown as ToolRegistration] });
}
