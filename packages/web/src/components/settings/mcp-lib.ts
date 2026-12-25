/** Pure helpers for Settings → MCP servers (McpScreen.tsx, McpEditor.tsx): the editor's state and the drafts it sends; tested in mcp.test.ts. Pasted config is read in mcp-paste.ts. */
import type { HostInfo, McpHttpAuthMode, McpOAuthConfigDraft, McpServerDraft, McpServerView, McpSourceSpec, McpToolView, McpTrustMode } from "@jeffi/shared/protocol";
import type { ParsedServer } from "./mcp-paste.ts";

/** Same patterns as the daemon (packages/server/src/mcp/ui-store.ts). */
export const NAME_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
export const FIELD_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
const URL_PATTERN = /^https?:\/\/[^\s]+$/;

export interface PairDraft {
	name: string;
	/** Typed value; "" keeps a stored one. */
	value: string;
	/** The server has a value for this name (never shown). */
	stored: boolean;
	removed?: boolean;
}

/** How an HTTP server authenticates: nothing, `Authorization: Bearer <token>`, raw header rows, or OAuth (each person signs in). */
export type AuthMode = "none" | "bearer" | "custom" | "oauth";

/** The wire value of an editor mode: the token and the custom rows are both "headers". */
export function wireAuth(mode: AuthMode): McpHttpAuthMode {
	return mode === "bearer" || mode === "custom" ? "headers" : mode;
}

export interface EditorState {
	name: string;
	/** The name was filled from the URL (or a pasted config), so a URL change may refill it. */
	nameAuto: boolean;
	transport: "http" | "stdio";
	url: string;
	command: string;
	args: string;
	auth: AuthMode;
	/** Typed bearer token (write-only; "" keeps a stored one). */
	token: string;
	headers: PairDraft[];
	env: PairDraft[];
	enabled: boolean;
	trust: McpTrustMode;
	/** stdio: a command typed by hand, or a program installed from a package source. */
	program: "command" | "source";
	source: string;
	/** The executable the package provides, when it has more than one. */
	bin: string;
	/** Python: let a package without a wheel build (runs its build scripts). */
	allowBuild: boolean;
	/** OAuth settings; all optional (the client registers itself when there is no client id). */
	oauthClientId: string;
	/** Typed client secret (write-only; "" keeps a stored one). */
	oauthClientSecret: string;
	oauthSecretStored: boolean;
	oauthClearSecret: boolean;
	oauthScope: string;
	oauthMetadataUrl: string;
	/** A saved server's address, command and arguments as the form first showed them: a field left so is not sent. */
	shown?: { url: string; command: string; args: string };
}

/** Tool trust choices, in the order shown (Settings → MCP servers: the editor and each owner-added server's row). */
export const TRUST_OPTIONS: readonly { value: McpTrustMode; label: string }[] = [
	{ value: "readonly-hints", label: "Auto-allow read-only tools" },
	{ value: "readonly-all", label: "Read-only server (allow all)" },
	{ value: "ask", label: "Ask for every tool" },
];

export function emptyEditor(): EditorState {
	return {
		name: "", nameAuto: true, transport: "http", url: "", command: "", args: "", auth: "bearer", token: "", headers: [], env: [], enabled: true, trust: "readonly-hints",
		program: "command", source: "", bin: "", allowBuild: false,
		oauthClientId: "", oauthClientSecret: "", oauthSecretStored: false, oauthClearSecret: false, oauthScope: "", oauthMetadataUrl: "",
	};
}

const isAuthorization = (name: string) => name.toLowerCase() === "authorization";

/** A stored Authorization header exists (its value is never shown); an empty token field keeps it. */
export function hasStoredAuthorization(state: EditorState): boolean {
	return state.headers.some((h) => h.stored && !h.removed && isAuthorization(h.name));
}

export function draftFromView(server: McpServerView): EditorState {
	const headers = server.headers.map((h) => ({ name: h.name, value: "", stored: h.set }));
	const onlyAuthorization = headers.length === 1 && isAuthorization(headers[0]!.name);
	return {
		name: server.name,
		nameAuto: false,
		transport: server.transport,
		url: server.url ?? "",
		command: server.command ?? "",
		args: (server.args ?? []).join(" "),
		shown: { url: server.url ?? "", command: server.command ?? "", args: (server.args ?? []).join(" ") },
		auth: server.auth === "oauth" ? "oauth" : headers.length === 0 ? "none" : onlyAuthorization ? "bearer" : "custom",
		token: "",
		headers,
		env: server.env.map((e) => ({ name: e.name, value: "", stored: e.set })),
		enabled: server.enabled,
		trust: server.trust ?? "ask",
		program: server.source ? "source" : "command",
		source: server.source?.source ?? "",
		bin: server.source?.bin ?? "",
		allowBuild: server.source?.allowBuild === true,
		oauthClientId: server.oauth?.clientId ?? "",
		oauthClientSecret: "",
		oauthSecretStored: server.oauth?.clientSecretSet === true,
		oauthClearSecret: false,
		oauthScope: server.oauth?.scope ?? "",
		oauthMetadataUrl: server.oauth?.authServerMetadataUrl ?? "",
	};
}

/** The Authorization value for a pasted token: `Bearer <token>`, never `Bearer Bearer …` (also accepts a pasted "Authorization: Bearer x"). */
export function bearerHeader(token: string): string {
	const bare = token
		.trim()
		.replace(/^authorization\s*:\s*/i, "")
		.replace(/^bearer\s+/i, "")
		.trim();
	return `Bearer ${bare}`;
}

/** What to send: new or replaced values, `null` to delete, nothing for a stored value left empty (kept). */
export function pairsToRecord(pairs: readonly PairDraft[]): Record<string, string | null> {
	const out: Record<string, string | null> = {};
	for (const p of pairs) {
		const name = p.name.trim();
		if (name === "") continue;
		if (p.removed) out[name] = null;
		else if (p.value !== "") out[name] = p.value;
	}
	return out;
}

/** The headers to send for the chosen auth mode; stored headers the mode drops are deleted explicitly (omitted = kept). */
export function headersForAuth(state: EditorState): Record<string, string | null> {
	const stored = state.headers.filter((h) => h.stored).map((h) => h.name);
	if (state.auth === "custom") return pairsToRecord(state.headers);
	const out: Record<string, string | null> = {};
	// None and OAuth keep no header credentials: what is stored is deleted.
	if (state.auth === "none" || state.auth === "oauth") {
		for (const name of stored) out[name] = null;
		return out;
	}
	const token = state.token.trim();
	for (const name of stored) if (!isAuthorization(name) || (token !== "" && name !== "Authorization")) out[name] = null;
	if (token !== "") out.Authorization = bearerHeader(token);
	return out;
}

/** The package source the editor describes (stdio, "install from a package"). */
export function sourceSpec(state: EditorState): McpSourceSpec {
	const bin = state.bin.trim();
	return { source: state.source.trim(), ...(bin !== "" ? { bin } : {}), ...(state.allowBuild && !state.source.trim().startsWith("npm:") ? { allowBuild: true } : {}) };
}

/** The OAuth settings to send: typed values set, emptied ones remove (only for a saved server), a client secret is kept unless typed or removed (or the client ID was cleared). */
export function oauthDraft(state: EditorState, saved: boolean): McpOAuthConfigDraft {
	const text = (value: string): string | null | undefined => (value.trim() !== "" ? value.trim() : saved ? null : undefined);
	const clientId = text(state.oauthClientId);
	const secret = state.oauthClientSecret.trim() !== "" ? state.oauthClientSecret.trim() : state.oauthClearSecret || (saved && state.oauthSecretStored && clientId === null) ? null : undefined;
	const out: McpOAuthConfigDraft = {};
	const scope = text(state.oauthScope);
	const metadata = text(state.oauthMetadataUrl);
	if (clientId !== undefined) out.clientId = clientId;
	if (secret !== undefined) out.clientSecret = secret;
	if (scope !== undefined) out.scope = scope;
	if (metadata !== undefined) out.authServerMetadataUrl = metadata;
	return out;
}

export function editorToDraft(state: EditorState, previousName?: string): McpServerDraft {
	const name = state.name.trim();
	const fromSource = state.transport === "stdio" && state.program === "source";
	// An untouched field is left out, which keeps what is stored: the view hides what is secret in it.
	const url = state.url === state.shown?.url ? {} : { url: state.url.trim() };
	const command = state.command === state.shown?.command ? {} : { command: state.command.trim() };
	const args = state.args === state.shown?.args ? {} : { args: state.args.split(/\s+/).filter(Boolean) };
	return {
		name,
		transport: state.transport,
		...(state.transport === "http"
			? { ...url, headers: headersForAuth(state), auth: wireAuth(state.auth), ...(state.auth === "oauth" ? { oauth: oauthDraft(state, previousName !== undefined) } : {}) }
			: fromSource
				? { source: sourceSpec(state), ...(state.bin.trim() !== "" ? { command: state.bin.trim() } : {}), env: pairsToRecord(state.env) }
				: { ...command, ...args, env: pairsToRecord(state.env) }),
		enabled: state.enabled,
		trust: state.trust,
		...(previousName !== undefined ? { previousName } : {}),
	};
}

// ------------------------------------------------------------------ package sources

const MAX_SOURCE = 500;
const NPM_SOURCE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[A-Za-z0-9._^~>=<|-]+)?$/;
const PYPI_SOURCE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:==[A-Za-z0-9._!+*-]+)?$/;
const GIT_SHORTHAND = /^([a-z0-9.-]+\.[a-z]{2,}\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(?:@([^@/][^@]*))?$/i;
const GIT_REF = /^[A-Za-z0-9._/-]{1,120}$/;

function gitUrlProblem(urlStr: string): string | undefined {
	let u: URL;
	try {
		u = new URL(urlStr);
	} catch {
		return "Not a git source: git:<host>/<owner>/<repo>[@ref] or https://<host>/<owner>/<repo>[#ref]";
	}
	if (u.protocol !== "https:") return "Only https:// git URLs are allowed";
	if (u.hash !== "") {
		let ref: string;
		try {
			ref = decodeURIComponent(u.hash.slice(1));
		} catch {
			return "Not a valid git branch or tag";
		}
		if (!GIT_REF.test(ref) || ref.startsWith("-") || ref.includes("..")) return "Not a valid git branch or tag";
	}
	if (u.username !== "" || u.password !== "") return "The git URL must not contain credentials";
	if (u.search !== "") return "The git URL must not contain a query string";
	const host = u.hostname.toLowerCase();
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || /^(\d+\.){3}\d+$/.test(host) || host.startsWith("[")) return "The git host is internal";
	if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host) || u.pathname.replace(/\/+$/, "").split("/").filter(Boolean).length === 0) return "The git URL needs a host and repository path";
	return undefined;
}

/** Why `raw` is not an installable MCP source (`npm:`, `pypi:`, `git:<host>/<owner>/<repo>[@ref]` or `https://<host>/<owner>/<repo>[#ref]`), or undefined. */
export function sourceProblem(raw: string): string | undefined {
	const s = raw.trim();
	if (s === "") return "Enter the package, like npm:@scope/server, pypi:server-name or git:github.com/owner/repo";
	if (/\s/.test(s)) return "A source has no spaces";
	if (s.length > MAX_SOURCE) return `A source is longer than ${MAX_SOURCE} characters`;
	if (s.startsWith("-")) return "A source must not start with a dash";
	if (s.startsWith("npm:")) {
		const spec = s.slice(4);
		return !spec.startsWith("-") && NPM_SOURCE.test(spec) ? undefined : "Not an npm package: npm:<name>[@version]";
	}
	if (s.startsWith("pypi:")) {
		const spec = s.slice(5);
		return !spec.startsWith("-") && PYPI_SOURCE.test(spec) ? undefined : "Not a Python package: pypi:<name>[==version]";
	}
	if (s.startsWith("git:")) {
		const m = GIT_SHORTHAND.exec(s.slice(4));
		if (m === null) return "Not a git source: git:<host>/<owner>/<repo>[@ref] or https://<host>/<owner>/<repo>[#ref]";
		return gitUrlProblem(`https://${m[1]!}${m[2] === undefined ? "" : `#${encodeURIComponent(m[2])}`}`);
	}
	if (s.startsWith("https://")) return gitUrlProblem(s);
	return "Start with npm:, pypi:, git: or https://";
}

/** A server name for a source ("npm:@scope/mcp-server-x@1.2" → "mcp-server-x"); "" when none can be made. */
export function nameFromSource(source: string): string {
	const s = source.trim();
	if (s.startsWith("npm:")) return sanitizeName(s.slice(4).replace(/^@[^/]+\//, "").replace(/@[^@]*$/, ""));
	if (s.startsWith("pypi:")) return sanitizeName(s.slice(5).replace(/==.*$/, ""));
	if (s.startsWith("git:")) {
		const repo = s.slice(4).split("@", 1)[0] ?? "";
		return sanitizeName((repo.replace(/\/+$/, "").split("/").pop() ?? "").replace(/\.git$/, ""));
	}
	if (s.startsWith("https://")) {
		try {
			const last = new URL(s).pathname.replace(/\/+$/, "").split("/").pop() ?? "";
			return sanitizeName(last.replace(/\.git$/, ""));
		} catch {
			return "";
		}
	}
	return "";
}

/** What the editor shows while a source install runs. */
export const INSTALL_PHASE_LABELS = { queued: "waiting to start", downloading: "downloading", installing: "installing", verifying: "checking that it starts" } as const;

/** Env-var names the server suggested for this program that are not rows yet (one tap adds a secret row). */
export function unusedSuggestions(suggested: readonly string[], rows: readonly PairDraft[]): string[] {
	const used = new Set(rows.map((r) => r.name.trim().toLowerCase()));
	return suggested.filter((n) => FIELD_PATTERN.test(n) && !used.has(n.toLowerCase()));
}

/** A field to focus and what is wrong with it. `field`: name, url, command, token, pair-name-<i>, pair-value-<i>. */
export interface EditorProblem {
	field: string;
	message: string;
}

export function validateEditor(state: EditorState): EditorProblem | null {
	const name = state.name.trim();
	if (name === "") return { field: "name", message: "Name is required" };
	if (!NAME_PATTERN.test(name)) return { field: "name", message: "Name: letters, digits, _ and - only (at most 40)" };
	if (state.transport === "http") {
		if (!URL_PATTERN.test(state.url.trim())) return { field: "url", message: "URL must start with http:// or https://" };
		if (state.auth === "bearer" && /[\r\n]/.test(state.token.trim())) return { field: "token", message: "The token must be a single line" };
		if (state.auth === "oauth") {
			const metadata = state.oauthMetadataUrl.trim();
			if (metadata !== "" && !URL_PATTERN.test(metadata)) return { field: "oauth-metadata", message: "The metadata address must start with http:// or https://" };
			const hasSecret = state.oauthClientSecret.trim() !== "" || (state.oauthSecretStored && !state.oauthClearSecret);
			if (hasSecret && state.oauthClientId.trim() === "") return { field: "oauth-client-id", message: "A client secret needs its client ID" };
		}
	} else if (state.program === "source") {
		const problem = sourceProblem(state.source);
		if (problem) return { field: "source", message: problem };
	} else if (state.command.trim() === "") return { field: "command", message: "Command is required for a stdio server" };
	const pairs = state.transport === "http" ? (state.auth === "custom" ? state.headers : []) : state.env;
	const what = state.transport === "http" ? "Header" : "Variable";
	const seen = new Set<string>();
	for (const [i, p] of pairs.entries()) {
		if (p.removed) continue;
		const key = p.name.trim();
		if (key === "") {
			if (p.value !== "") return { field: `pair-name-${i}`, message: `${what} ${i + 1} has a value but no name${state.transport === "http" ? " (e.g. Authorization)" : ""}` };
			continue;
		}
		if (!FIELD_PATTERN.test(key)) return { field: `pair-name-${i}`, message: `${what} name "${key}": letters, digits, _ and - only` };
		if (seen.has(key.toLowerCase())) return { field: `pair-name-${i}`, message: `${what} "${key}" is listed twice` };
		seen.add(key.toLowerCase());
	}
	return null;
}

/** A server name allowed by the daemon from any text ("My Server" → "My-Server"); "" when nothing usable is left. */
export function sanitizeName(raw: string): string {
	return raw
		.replace(/[^A-Za-z0-9_-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[-_]+|[-_]+$/g, "")
		.slice(0, 40)
		.replace(/[-_]+$/, "");
}

/** A name from a URL's host ("https://www.mcp.example.com/x" → "mcp-example-com"). */
export function nameFromUrl(url: string): string {
	try {
		const host = new URL(url.trim()).hostname.replace(/^www\./i, "");
		return sanitizeName(host);
	} catch {
		return "";
	}
}

/** Fill the editor from a parsed server. A lone `Authorization: Bearer …` header becomes the Bearer token field; OAuth settings switch it to OAuth. */
export function editorFromParsed(server: ParsedServer, base: EditorState = emptyEditor()): EditorState {
	const headerEntries = Object.entries(server.headers);
	const only = headerEntries.length === 1 && isAuthorization(headerEntries[0]![0]) ? headerEntries[0]![1].trim() : undefined;
	// "" is a placeholder the owner still has to type (see stringRecord).
	const lone = only !== undefined && (only === "" || /^bearer\s+\S/i.test(only)) ? only : undefined;
	const name = server.name || (server.url ? nameFromUrl(server.url) : "");
	const oauth = server.transport === "http" ? server.oauth : undefined;
	return {
		...base,
		name,
		nameAuto: true,
		transport: server.transport,
		url: server.url ?? "",
		command: server.command ?? "",
		args: (server.args ?? []).join(" "),
		program: "command",
		auth: server.transport !== "http" ? base.auth : oauth ? "oauth" : lone !== undefined ? "bearer" : headerEntries.length > 0 ? "custom" : "none",
		token: !oauth && lone ? bearerHeader(lone).slice("Bearer ".length) : "",
		headers: oauth ? base.headers.filter((h) => h.stored).map((h) => ({ ...h, removed: true })) : lone !== undefined ? base.headers.filter((h) => h.stored) : [...base.headers.filter((h) => h.stored).map((h) => ({ ...h, removed: true })), ...headerEntries.map(([n, value]) => ({ name: n, value, stored: false }))],
		env: Object.entries(server.env).map(([n, value]) => ({ name: n, value, stored: false })),
		...(oauth ? { oauthClientId: oauth.clientId ?? "", oauthClientSecret: oauth.clientSecret ?? "", oauthScope: oauth.scope ?? "" } : {}),
	};
}

export function statusDot(status: McpServerView["status"]): HostInfo["status"] {
	return status === "connected" ? "connected" : status === "failed" ? "unreachable" : status === "disabled" ? "unknown" : status === "needs_auth" ? "untrusted" : "connecting";
}

/** The status in words; an OAuth server nobody has signed in to is waiting, not broken. */
export function statusLabel(status: McpServerView["status"]): string {
	return status === "needs_auth" ? "needs sign-in" : status;
}

/** The class the guard applies and where it comes from (set in Settings → Policy → Tools; shown read-only here). */
export function toolClassLabel(tool: McpToolView): string {
	if (tool.policyClass === undefined) return `not set: asks you, refused unattended (suggested: ${tool.suggested})`;
	if (tool.policySource === "server") return `${tool.policyClass} (server trust)`;
	return tool.policySource === "glob" ? `${tool.policyClass} (from a pattern)` : tool.policyClass;
}
