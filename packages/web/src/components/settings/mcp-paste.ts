/**
 * Reading pasted MCP config into one server: Claude Desktop / Cursor / Windsurf / VS Code JSON, `claude mcp add …` lines
 * or a bare URL. Pure; the editor (McpEditor.tsx) fills its form from the result (`editorFromParsed` in mcp-lib.ts).
 * Header and env values are secrets: they are only ever put into password fields.
 */
import { nameFromUrl, sanitizeName } from "./mcp-lib.ts";

/** One server found in pasted config. Header and env values are secrets: they only ever go into password fields. */
export interface ParsedServer {
	name: string;
	transport: "http" | "stdio";
	url?: string;
	command?: string;
	args?: string[];
	headers: Record<string, string>;
	env: Record<string, string>;
	/** OAuth settings found next to the server (`--client-id`, an `oauth` object): the editor switches to OAuth and fills them. */
	oauth?: { clientId?: string; clientSecret?: string; scope?: string };
	/** Things the owner should know (never contain a value). */
	notes: string[];
}

export type PasteResult = { ok: true; servers: ParsedServer[]; skipped: string[] } | { ok: false; error: string };

const SECRET_KEY = /(token|secret|key|password|passwd|auth|credential|bearer|session|cookie)/i;

/** A string that looks like a credential (known prefixes, or a long mixed letters-and-digits blob). */
export function looksSecret(value: string): boolean {
	if (/^(sk|pk|rk|ghp|gho|ghu|ghs|github_pat|glpat|xox[abposr]|ya29|AKIA|eyJ)[-_.A-Za-z0-9]{8,}/.test(value)) return true;
	return value.length >= 24 && /^[A-Za-z0-9_\-.+/=]+$/.test(value) && /[0-9]/.test(value) && /[A-Za-z]/.test(value) && !/^https?:/.test(value) && !value.includes("/");
}

function stringRecord(value: unknown, what: string, notes: string[]): Record<string, string> {
	const out: Record<string, string> = {};
	if (value === null || typeof value !== "object" || Array.isArray(value)) return out;
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		if (v === null || v === undefined) continue;
		const s = String(v);
		if (/\$\{(input|env|config|workspaceFolder):/.test(s)) {
			notes.push(`${what} ${k} refers to a placeholder (\${…}); type the real value`);
			out[k] = "";
		} else out[k] = s;
	}
	return out;
}

function urlNotes(url: string, notes: string[]): void {
	try {
		const u = new URL(url);
		for (const key of u.searchParams.keys())
			if (SECRET_KEY.test(key)) notes.push(`The URL carries "${key}" in its query; it is stored in plain text with the server's settings — prefer the Bearer token field if the server accepts one`);
	} catch {
		/* validated later */
	}
}

function argNotes(args: readonly string[], notes: string[]): void {
	args.forEach((a, i) => {
		const value = a.includes("=") ? a.slice(a.indexOf("=") + 1) : a;
		const prev = args[i - 1] ?? "";
		if (looksSecret(value) || (/^--?[\w-]*(token|key|secret|password)/i.test(prev) && !value.startsWith("-")))
			notes.push(`Argument ${i + 1} looks like a secret; arguments are stored in plain text with the server's settings — prefer an environment variable`);
	});
}

/** An `oauth` object next to a server (Claude Code's `.mcp.json`): client id and secret, scope(s). A callback port is not used here. */
function oauthFromJson(value: unknown, notes: string[]): ParsedServer["oauth"] {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const o = value as Record<string, unknown>;
	const text = (...keys: string[]): string | undefined => keys.map((k) => o[k]).find((x): x is string => typeof x === "string" && x.trim() !== "")?.trim();
	const scopes = Array.isArray(o.scopes) ? o.scopes.filter((x): x is string => typeof x === "string").join(" ") : undefined;
	const clientId = text("clientId", "client_id");
	const clientSecret = text("clientSecret", "client_secret");
	const scope = text("scope") ?? (scopes && scopes !== "" ? scopes : undefined);
	if (o.callbackPort !== undefined) notes.push("The callback port was ignored: the sign-in address is set by Jeffi");
	return { ...(clientId ? { clientId } : {}), ...(clientSecret ? { clientSecret } : {}), ...(scope ? { scope } : {}) };
}

/** One server object of any common client's JSON (Claude Desktop, Cursor, VS Code, Windsurf, `claude mcp add-json`). */
function serverFromJson(rawName: string, value: unknown): ParsedServer | string {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return `"${rawName}" is not a server object`;
	const v = value as Record<string, unknown>;
	const notes: string[] = [];
	const type = String(v.type ?? v.transport ?? "").toLowerCase();
	const url = [v.url, v.serverUrl, v.httpUrl].find((u): u is string => typeof u === "string" && u.trim() !== "");
	const name = sanitizeName(rawName) || (url ? nameFromUrl(url) : "") || (typeof v.command === "string" ? sanitizeName(v.command.split(/[\\/]/).pop() ?? "") : "");
	if (url !== undefined) {
		if (type === "sse") notes.push("This is an SSE server; Jeffi speaks Streamable HTTP, which most servers also offer (often at /mcp instead of /sse)");
		urlNotes(url, notes);
		const oauth = oauthFromJson(v.oauth, notes);
		return { name, transport: "http", url: url.trim(), headers: stringRecord(v.headers, "Header", notes), env: {}, ...(oauth ? { oauth } : {}), notes };
	}
	if (typeof v.command === "string" && v.command.trim() !== "") {
		const args = Array.isArray(v.args) ? v.args.map(String) : [];
		argNotes(args, notes);
		return { name, transport: "stdio", command: v.command.trim(), args, headers: {}, env: stringRecord(v.env, "Variable", notes), notes };
	}
	return `"${rawName}" has neither a url nor a command`;
}

/** Remove // and /* *\/ comments and trailing commas outside strings (VS Code's settings.json is JSONC). */
function stripJsonc(text: string): string {
	let out = "";
	let inString = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
		if (inString) {
			out += c;
			if (c === "\\") out += text[++i] ?? "";
			else if (c === '"') inString = false;
			continue;
		}
		if (c === '"') {
			inString = true;
			out += c;
		} else if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else if (c === "/" && text[i + 1] === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
			i++;
		} else out += c;
	}
	return out.replace(/,(\s*[}\]])/g, "$1");
}

function parseJsonLoose(text: string): unknown {
	const clean = stripJsonc(text).trim();
	try {
		return JSON.parse(clean);
	} catch (error) {
		// A copied fragment: `"name": { … }` without the outer braces.
		if (clean.startsWith('"')) {
			try {
				return JSON.parse(`{${clean.replace(/,\s*$/, "")}}`);
			} catch {
				/* fall through */
			}
		}
		throw error;
	}
}

const looksLikeServer = (v: unknown): boolean => v !== null && typeof v === "object" && !Array.isArray(v) && ["url", "serverUrl", "httpUrl", "command"].some((k) => typeof (v as Record<string, unknown>)[k] === "string");

function fromJson(text: string): PasteResult {
	let data: unknown;
	try {
		data = parseJsonLoose(text);
	} catch (error) {
		return { ok: false, error: `Not valid JSON: ${(error as Error).message}` };
	}
	if (data === null || typeof data !== "object" || Array.isArray(data)) return { ok: false, error: "Expected a JSON object" };
	const obj = data as Record<string, unknown>;
	const mcp = obj.mcp as Record<string, unknown> | undefined;
	const container = obj.mcpServers ?? obj.servers ?? (mcp && typeof mcp === "object" ? (mcp.servers ?? mcp.mcpServers) : undefined) ?? obj.context_servers;
	let entries: [string, unknown][];
	if (container !== undefined) {
		if (container === null || typeof container !== "object" || Array.isArray(container)) return { ok: false, error: '"mcpServers" / "servers" must be an object of servers' };
		entries = Object.entries(container);
	} else if (looksLikeServer(obj)) entries = [[typeof obj.name === "string" ? obj.name : "", obj]];
	else if (Object.values(obj).length > 0 && Object.values(obj).every(looksLikeServer)) entries = Object.entries(obj);
	else return { ok: false, error: 'No servers found: expected "mcpServers", "servers", or a server with "url" or "command"' };
	return collect(entries.map(([name, value]) => serverFromJson(name, value)));
}

function collect(results: (ParsedServer | string)[]): PasteResult {
	const servers = results.filter((r): r is ParsedServer => typeof r !== "string");
	const skipped = results.filter((r): r is string => typeof r === "string");
	if (servers.length === 0) return { ok: false, error: skipped[0] ?? "No servers found" };
	return { ok: true, servers, skipped };
}

/** Split a shell line into words: '…', "…" (with \ escapes), \ escapes and line continuations. */
export function shellWords(line: string): string[] {
	const words: string[] = [];
	let word: string | null = null;
	for (let i = 0; i < line.length; i++) {
		const c = line[i]!;
		if (c === "'") {
			const end = line.indexOf("'", i + 1);
			if (end === -1) throw new Error("unclosed ' quote");
			word = (word ?? "") + line.slice(i + 1, end);
			i = end;
		} else if (c === '"') {
			word ??= "";
			let j = i + 1;
			for (; j < line.length && line[j] !== '"'; j++) {
				if (line[j] === "\\" && j + 1 < line.length && '"\\$`'.includes(line[j + 1]!)) j++;
				word += line[j];
			}
			if (j >= line.length) throw new Error('unclosed " quote');
			i = j;
		} else if (c === "\\") {
			if (line[i + 1] === "\n") i++;
			else word = (word ?? "") + (line[++i] ?? "");
		} else if (/\s/.test(c)) {
			if (word !== null) words.push(word);
			word = null;
		} else word = (word ?? "") + c;
	}
	if (word !== null) words.push(word);
	return words;
}

/** `claude mcp add [options] <name> <url|command> [args…]` (options anywhere before `--`), or `claude mcp add-json <name> '<json>'`. */
function fromClaudeCli(line: string): ParsedServer | string {
	let words: string[];
	try {
		words = shellWords(line.replace(/^\s*\$\s*/, ""));
	} catch (error) {
		return `Could not read the command: ${(error as Error).message}`;
	}
	const at = words.findIndex((w, i) => w === "mcp" && /(^|\/)claude$/.test(words[i - 1] ?? ""));
	const verb = words[at + 1];
	if (at === -1 || (verb !== "add" && verb !== "add-json")) return "Expected `claude mcp add …` or `claude mcp add-json …`";
	const rest = words.slice(at + 2);
	const dashdash = rest.indexOf("--");
	const before = dashdash === -1 ? rest : rest.slice(0, dashdash);
	const after = dashdash === -1 ? [] : rest.slice(dashdash + 1);
	const positionals: string[] = [];
	const headers: string[] = [];
	const env: string[] = [];
	const notes: string[] = [];
	const oauth: NonNullable<ParsedServer["oauth"]> = {};
	let transport: string | undefined;
	for (let i = 0; i < before.length; i++) {
		const w = before[i]!;
		const [flag, inline] = w.startsWith("--") && w.includes("=") ? [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)] : [w, undefined];
		const value = () => inline ?? before[++i] ?? "";
		if (flag === "-t" || flag === "--transport") transport = value().toLowerCase();
		else if (flag === "-H" || flag === "--header") headers.push(value());
		else if (flag === "-e" || flag === "--env") env.push(value());
		else if (flag === "-s" || flag === "--scope") value();
		else if (flag === "--client-id") oauth.clientId = value();
		else if (flag === "--client-secret") {
			// The CLI prompts for the secret unless it is written as --client-secret=…: a bare flag takes no value.
			if (inline !== undefined) oauth.clientSecret = inline;
			else notes.push("The client secret is not in the command: type it in the OAuth fields");
		} else if (flag === "--callback-port") {
			value();
			notes.push("The callback port was ignored: the sign-in address is set by Jeffi");
		} else if (w.startsWith("-") && w.length > 1) notes.push(`Option ${flag} was ignored`);
		else positionals.push(w);
	}
	const rawName = positionals[0] ?? "";
	if (verb === "add-json") {
		let data: unknown;
		try {
			data = parseJsonLoose(positionals[1] ?? "");
		} catch (error) {
			return `Not valid JSON after add-json: ${(error as Error).message}`;
		}
		const parsed = serverFromJson(rawName, data);
		return typeof parsed === "string" ? parsed : { ...parsed, notes: [...notes, ...parsed.notes] };
	}
	const headerRecord: Record<string, string> = {};
	for (const h of headers) {
		const colon = h.indexOf(":");
		if (colon <= 0) return `Header "${h.slice(0, 40).split(":")[0]}…" must look like "Name: value"`;
		headerRecord[h.slice(0, colon).trim()] = h.slice(colon + 1).trim();
	}
	const envRecord: Record<string, string> = {};
	for (const e of env) {
		const eq = e.indexOf("=");
		if (eq <= 0) return "Each -e must look like KEY=value";
		envRecord[e.slice(0, eq)] = e.slice(eq + 1);
	}
	const target = after.length > 0 && positionals.length < 2 ? after[0] : positionals[1];
	if (target === undefined || target === "") return "Missing the server's URL or command after its name";
	const http = transport === "http" || transport === "sse" || (transport === undefined && /^https?:\/\//i.test(target));
	const name = sanitizeName(rawName) || (http ? nameFromUrl(target) : sanitizeName(target.split(/[\\/]/).pop() ?? ""));
	if (http) {
		if (transport === "sse") notes.push("This is an SSE server; Jeffi speaks Streamable HTTP, which most servers also offer (often at /mcp instead of /sse)");
		urlNotes(target, notes);
		return { name, transport: "http", url: target, headers: headerRecord, env: {}, ...(Object.keys(oauth).length > 0 ? { oauth } : {}), notes };
	}
	const args = after.length > 0 && positionals.length < 2 ? after.slice(1) : [...positionals.slice(2), ...after];
	argNotes(args, notes);
	if (Object.keys(oauth).length > 0) notes.push("OAuth options only apply to a URL server and were ignored");
	return { name, transport: "stdio", command: target, args, headers: {}, env: envRecord, notes };
}

/**
 * Read pasted MCP config: Claude Desktop / Cursor / Windsurf JSON (`{"mcpServers": {...}}`), VS Code (`{"servers": …}`
 * or settings.json `{"mcp": {"servers": …}}`), a single server object, one or more `claude mcp add …` lines, or a bare URL.
 */
export function parsePastedConfig(text: string): PasteResult {
	const trimmed = text.trim();
	if (trimmed === "") return { ok: false, error: "Paste a config first" };
	if (/^[[{"]/.test(trimmed)) return fromJson(trimmed);
	if (/^https?:\/\/\S+$/i.test(trimmed)) {
		const notes: string[] = [];
		urlNotes(trimmed, notes);
		return { ok: true, servers: [{ name: nameFromUrl(trimmed), transport: "http", url: trimmed, headers: {}, env: {}, notes }], skipped: [] };
	}
	if (/(^|\s|\/)claude\s+mcp\s/.test(trimmed)) {
		// One command per line (a trailing \ continues a line).
		const lines = trimmed
			.replace(/\\\r?\n/g, " ")
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l !== "" && !l.startsWith("#"));
		return collect(lines.map(fromClaudeCli));
	}
	return { ok: false, error: "Not recognised: paste JSON ({\"mcpServers\": …}), a `claude mcp add …` line, or the server's URL" };
}

/** Where a parsed server points, safe to show (no query string, no arguments). */
export function describeParsed(server: ParsedServer): string {
	if (server.transport === "http") {
		try {
			const u = new URL(server.url ?? "");
			return `${u.origin}${u.pathname}`;
		} catch {
			return "(bad URL)";
		}
	}
	const n = server.args?.length ?? 0;
	return `${server.command ?? ""}${n > 0 ? ` + ${n} argument${n === 1 ? "" : "s"}` : ""}`;
}
