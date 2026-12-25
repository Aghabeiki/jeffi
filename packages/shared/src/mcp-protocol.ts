/**
 * Settings → MCP servers: the owner adds, edits, tests, enables/disables and removes MCP servers from the authenticated
 * UI. Each MCP tool's guard class is set in Settings → Policy (the tools table); this screen only shows it. The model
 * has no tool for any of this.
 *
 * Header and environment VALUES are write-only: the server keeps them in the settings database and only ever says whether
 * one is set. servers fixed in code (tests) are shown read-only.
 *
 * A server can be installed from a package source (`source`), and a remote server can use OAuth: each person signs in
 * with their own account (`mcp_signin` / `mcp_signout`, `mcp_oauth` for their own list). OAuth tokens are never in a frame.
 */
import type { CommandClass } from "./protocol.ts";

export interface McpToolView {
	name: string;
	/** The registered tool name, `mcp__<server>__<tool>` (what the policy tools table and the guard see). */
	registered: string;
	description?: string;
	/** MCP annotations the server sent (hints, not guarantees). */
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	/**
	 * The class Settings → Policy (the tools table, the one place classes are set) gives it right now, after the floor
	 * below; absent: not set (unknown ⇒ asks, refused unattended).
	 */
	policyClass?: CommandClass;
	/** `exact`: a row for this tool; `glob`: a pattern row such as `mcp__github__*`; `server`: the server's trust setting. */
	policySource?: "exact" | "glob" | "server";
	/** Default suggested from the annotations: readOnlyHint ⇒ read, destructiveHint ⇒ destructive, else write. */
	suggested: CommandClass;
}

/** Where a server's program comes from: installed on the daemon from a package source instead of a command typed by hand. */
export interface McpSourceSpec {
	/** `npm:<name>[@version]`, `pypi:<name>[==version]` or `git:<url>[#ref]`. */
	source: string;
	/** The executable the package provides (npm `bin`, Python console script) when it has more than one. */
	bin?: string;
	/** Python only: let a package without a wheel build (runs its build scripts). Default off. */
	allowBuild?: boolean;
}

/** What is installed on disk for a server with a `source`. */
export interface McpInstalledInfo {
	source: string;
	/** The installed version. */
	version?: string;
	/** The executable that starts it. */
	bin?: string;
	installedAt: number;
	/** Ranked environment variable names scanned from the installed package (at most 25). */
	suggestedEnv?: string[];
}

/** Where an install is while it runs (`McpServerView.installPhase`); absent once it has finished. */
export type McpInstallPhase = "queued" | "downloading" | "installing" | "verifying";

/** How a remote (http) server authenticates: nothing, the `headers` the owner stores, or OAuth with each person's own sign-in. */
export type McpHttpAuthMode = "none" | "headers" | "oauth";

/** The OAuth settings of a server as the owner sees them (the client secret is write-only). */
export interface McpOAuthConfigView {
	/** A pre-registered client id; absent: the client registers itself. */
	clientId?: string;
	clientSecretSet: boolean;
	scope?: string;
	/** Authorization server metadata document to use instead of discovery. */
	authServerMetadataUrl?: string;
	/** How many active people currently have a stored sign-in for this server. */
	signedIn?: number;
}

/** The OAuth settings to save: a string sets, `null` removes, an omitted key keeps (like headers). */
export interface McpOAuthConfigDraft {
	clientId?: string | null;
	clientSecret?: string | null;
	scope?: string | null;
	authServerMetadataUrl?: string | null;
}

export interface McpSecretField {
	name: string;
	/** A value is stored (never sent back). */
	set: boolean;
}

/** How far a server's tools are trusted without a Policy row: ask (unknown), read-only hints, or everything but destructive. */
export type McpTrustMode = "ask" | "readonly-hints" | "readonly-all";

/** `needs_auth`: an OAuth server nobody has signed in to yet (its tools are not known until someone does). */
export type McpServerStatus = "disabled" | "connecting" | "connected" | "reconnecting" | "failed" | "needs_auth";

export interface McpServerView {
	name: string;
	/** `fixed`: defined in code (read-only here); `ui`: added in Settings → MCP servers. */
	origin: "fixed" | "ui";
	transport: "http" | "stdio";
	url?: string;
	command?: string;
	args?: string[];
	headers: McpSecretField[];
	env: McpSecretField[];
	enabled: boolean;
	/** "Available in household chats": everyone there may use it with its stored credentials. Never for `oauth`. */
	household?: boolean;
	trust?: McpTrustMode;
	status: McpServerStatus;
	lastError?: string;
	/** http: how it authenticates (absent: `none`, or `headers` when headers are stored). */
	auth?: McpHttpAuthMode;
	/** auth `oauth`: the client settings. */
	oauth?: McpOAuthConfigView;
	/** Installed from a package source. */
	source?: McpSourceSpec;
	installed?: McpInstalledInfo;
	/** An install or reinstall is running. */
	installPhase?: McpInstallPhase;
	/** The source was saved but is not on disk (after a settings import): reinstall it. */
	notInstalled?: boolean;
	/** Local stdio server: its private HOME and config directory on the daemon. */
	configDir?: string;
	/** Tools it offers right now (connected servers). */
	tools: McpToolView[];
	/** Whether it sent instructions (they go into the system prompt as that server's guidance). */
	instructions: boolean;
}

export interface McpView {
	servers: McpServerView[];
}

/**
 * A server to save. Header/env values: a string sets (replaces) the value, `null` removes the entry, an omitted key
 * keeps what is stored. `previousName` renames a saved server.
 */
export interface McpServerDraft {
	name: string;
	transport: "http" | "stdio";
	/** `url`, `command`, `args`: an omitted one keeps what is stored (the view hides secrets in them, so never send one back). */
	url?: string;
	command?: string;
	args?: string[];
	headers?: Record<string, string | null>;
	env?: Record<string, string | null>;
	enabled?: boolean;
	trust?: McpTrustMode;
	previousName?: string;
	/** Install the program from a package source (stdio): replaces `command`/`args` with the installed executable. */
	source?: McpSourceSpec;
	/** With `source`: install again even if it is installed. */
	reinstall?: boolean;
	/** http: how it authenticates. */
	auth?: McpHttpAuthMode;
	oauth?: McpOAuthConfigDraft;
}

/** `ack.data` for `mcp_test`. */
export interface McpTestResult {
	ok: boolean;
	error?: string;
	/** Why it failed, when it was authentication: `credentials` (401/403: missing or rejected), `oauth` (the server wants OAuth sign-in: switch it to OAuth). */
	authError?: "credentials" | "oauth";
	serverName?: string;
	/** The server's instructions, redacted. */
	instructions?: string;
	tools: McpToolView[];
}

/** One OAuth server in the signed-in person's own list ("Connected services"). */
export interface McpConnectedService {
	server: string;
	/** The server's address, for the person to recognise it. */
	url: string;
	/** `signed_in`; `needs_sign_in`: never signed in or signed out; `expired`: the sign-in lapsed and cannot be renewed. */
	status: "signed_in" | "needs_sign_in" | "expired";
	/** When the access token lapses (it renews itself while a refresh token works). */
	expiresAt?: number;
	/** How sign-in completes: the provider returns to this app (`callback`), or the person pastes the address they land on (`paste`). */
	signIn: "callback" | "paste";
	lastError?: string;
}

/** `ack.data` for `mcp_signin`. */
export interface McpSignInResult {
	/** The person is signed in now (a pasted address completed it). */
	signedIn: boolean;
	/** Where to send the browser to sign in (same-origin start route); absent once signed in. */
	startPath?: string;
}

/** `ack.data` by client frame, merged into `AckDataByFrame` (protocol.ts). */
export interface McpAckDataByFrame {
	mcp_test: McpTestResult;
	mcp_signin: McpSignInResult;
}

export type McpClientFrame =
	| { type: "mcp_get"; reqId?: string }
	| { type: "mcp_save"; reqId?: string; draft: McpServerDraft }
	| { type: "mcp_remove"; reqId?: string; name: string }
	/** Turn a saved server on or off; with `for: "household"`, its "Available in household chats" switch instead. */
	| { type: "mcp_enable"; reqId?: string; name: string; enabled: boolean; for?: "household" }
	/** Change only a saved server's tool trust. */
	| { type: "mcp_trust"; reqId?: string; name: string; trust: McpTrustMode }
	/** Connect once (not installed) and report instructions and tools: a saved server by `name`, or an unsaved `draft`. */
	| { type: "mcp_test"; reqId?: string; name?: string; draft?: McpServerDraft }
	/** Any signed-in admin or member: without `redirectUrl`, ack `McpSignInResult.startPath` (`paste: true` forces the loopback paste flow); with it (the pasted address the provider returned to), complete the sign-in. */
	| { type: "mcp_signin"; reqId?: string; server: string; redirectUrl?: string; paste?: boolean }
	/** Sign the person who sends it out of one OAuth server (their own tokens only). */
	| { type: "mcp_signout"; reqId?: string; server: string };

export type McpServerFrame =
	| { type: "mcp_view"; view: McpView }
	/** To one person (never broadcast): their own connected services, after `hello` and whenever one changes. */
	| { type: "mcp_oauth"; services: McpConnectedService[] };

export const MCP_FRAME_TYPES: ReadonlySet<string> = new Set(["mcp_get", "mcp_save", "mcp_remove", "mcp_enable", "mcp_trust", "mcp_test", "mcp_signin", "mcp_signout"]);
