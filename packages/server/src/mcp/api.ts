/**
 * Settings → MCP servers over the WebSocket (owner only): view, save, enable/disable, remove, test. Each tool's class is
 * shown as Settings → Policy gives it (set there). Values of headers, env variables and OAuth client secrets never leave
 * the daemon; errors and instructions are redacted. Saving a server with a `source` installs it first (src/mcp/installer.ts);
 * the install's phase rides on `mcp_view` while it runs.
 */
import { POLICY_SECTION } from "../config/policy.ts";
import type { ClientFrame, CommandClass, Json, McpClientFrame, McpServerDraft, McpServerFrame, McpServerView, McpSourceSpec, McpTestResult, McpToolView, McpView, UserRole } from "@jeffi/shared/protocol";
import { MCP_FRAME_TYPES } from "@jeffi/shared/protocol";
import { createMcpToolName, type Tool as McpTool } from "@earendil-works/pi-mcp";
import type { AgentRuntime } from "../harness/runtime.ts";
import { mcpConfigDir } from "./child-env.ts";
import { McpConfigError, WEB_ACCESS_SERVER } from "./config.ts";
import { classifyMcpError } from "./errors.ts";
import { InstallError } from "./fetch.ts";
import type { McpInstallOutcome } from "./installer.ts";
import { McpOAuthError } from "./oauth.ts";
import { McpSourceError } from "./source.ts";
import { McpUiError, specFrom, suggestedClass } from "./ui-store.ts";
import { SettingsError } from "../store/settings.ts";

export class McpApiError extends Error {
	override name = "McpApiError";
}

export function isMcpFrame(frame: ClientFrame): frame is McpClientFrame {
	return MCP_FRAME_TYPES.has(frame.type);
}

/**
 * The class Settings → Policy gives a tool right now (what the guard would say, floor included), and whether an exact row
 * or a pattern gives it. Read-only here: the policy's tools table is the one place classes are set.
 */
function policyClass(runtime: AgentRuntime, registered: string): { policyClass?: CommandClass; policySource?: "exact" | "glob" | "server" } {
	const verdict = runtime.guard.evaluate({ tool: registered, arguments: {}, origin: "interactive", conversationId: "0", callId: "mcp-view" });
	if (verdict.rule.startsWith("tool.mcp.")) return { policyClass: verdict.class, policySource: "server" };
	if (!verdict.rule.startsWith("tool.label.")) return {};
	return { policyClass: verdict.class, policySource: registered in runtime.settings.value(POLICY_SECTION).tools ? "exact" : "glob" };
}

function toolViews(runtime: AgentRuntime, server: string, tools: readonly McpTool[], names?: ReadonlyMap<string, string>): McpToolView[] {
	const taken = new Set<string>();
	return tools.map((tool) => {
		const registered = names?.get(tool.name) ?? createMcpToolName(server, tool.name, (c) => taken.has(c));
		taken.add(registered);
		return {
			name: tool.name,
			registered,
			...(tool.description ? { description: runtime.guard.redact(tool.description).slice(0, 500) } : {}),
			...(tool.annotations?.readOnlyHint === undefined ? {} : { readOnlyHint: tool.annotations.readOnlyHint === true }),
			...(tool.annotations?.destructiveHint === undefined ? {} : { destructiveHint: tool.annotations.destructiveHint === true }),
			...policyClass(runtime, registered),
			suggested: suggestedClass(tool.annotations),
		};
	});
}

/** Build the MCP view and send it to every client; a failure is logged and leaves their last view. */
export function broadcastMcpView(runtime: AgentRuntime, broadcast: (frame: McpServerFrame) => void): void {
	void mcpView(runtime).then((view) => broadcast({ type: "mcp_view", view })).catch((error) => console.error("mcp view refresh failed:", error));
}

export async function mcpView(runtime: AgentRuntime): Promise<McpView> {
	const store = runtime.brain.mcpUi;
	const installer = runtime.brain.mcp.installer;
	const servers: McpServerView[] = [];
	for (const info of runtime.brain.mcp.list()) {
		const s = runtime.brain.mcp.server(info.name);
		if (s === undefined || s.origin === "builtin") continue;
		const stored = s.origin === "ui" ? store.get(info.name) : undefined;
		const spec = s.spec;
		const fields = (names: readonly string[]) => names.map((name) => ({ name, set: true }));
		const phase = installer?.phase(info.name);
		const auth = spec.kind === "http" ? (spec.auth ?? stored?.auth ?? (Object.keys(spec.config.headers ?? {}).length > 0 ? "headers" : "none")) : undefined;
		const signedIn = auth === "oauth" ? runtime.mcpOAuth?.signedInCount(info.name) : undefined;
		const configDir = spec.kind === "stdio" && spec.host === undefined && s.origin === "ui" && runtime.config?.dataDir ? mcpConfigDir(runtime.config.dataDir, info.name) : undefined;
		servers.push({
			name: info.name,
			origin: s.origin,
			transport: spec.kind,
			...(spec.kind === "http" ? { url: runtime.guard.redact(String(spec.config.url)) } : { command: spec.config.command, args: (spec.config.args ?? []).map((a) => runtime.guard.redact(String(a))) }),
			headers: stored ? fields(stored.headerNames) : spec.kind === "http" ? fields(Object.keys(spec.config.headers ?? {})) : [],
			env: stored ? fields(stored.envNames) : spec.kind === "stdio" ? fields(Object.keys(spec.config.env ?? {})) : [],
			enabled: spec.enabled,
			...(spec.household === true ? { household: true } : {}),
			trust: stored?.trust ?? spec.trust ?? "ask",
			status: info.status,
			...(info.lastError ? { lastError: runtime.guard.redact(info.lastError) } : {}),
			...(auth === undefined ? {} : { auth }),
			...(auth !== "oauth" ? {} : { oauth: { ...stored?.oauth, clientSecretSet: store.hasOAuthSecret(info.name), ...(signedIn === undefined ? {} : { signedIn }) } }),
			...(stored?.source === undefined ? {} : { source: stored.source }),
			...(stored?.installed === undefined ? {} : { installed: { ...stored.installed, ...(stored.suggestedEnv === undefined || stored.suggestedEnv.length === 0 ? {} : { suggestedEnv: stored.suggestedEnv }) } }),
			...(phase === undefined ? {} : { installPhase: phase }),
			...(stored?.source !== undefined && phase === undefined && installer !== undefined && !(await installer.matches(info.name, stored.source)) ? { notInstalled: true } : {}),
			...(configDir === undefined ? {} : { configDir }),
			tools: toolViews(runtime, info.name, s.tools, s.names),
			instructions: info.instructions === true,
		});
	}
	// A first install has no server yet: it shows as a row of its own while it runs.
	for (const name of installer?.running() ?? []) {
		if (name.startsWith(".") || servers.some((x) => x.name === name)) continue;
		servers.push({ name, origin: "ui", transport: "stdio", headers: [], env: [], enabled: false, status: "connecting", installPhase: installer!.phase(name)!, tools: [], instructions: false });
	}
	return { servers };
}

const queues = new WeakMap<object, Promise<unknown>>();

/** Run mutations on one manager one at a time, so concurrent saves/removes/tests never race over installs or stored rows. */
function serialize<T>(key: object, work: () => Promise<T>): Promise<T> {
	const next = (queues.get(key) ?? Promise.resolve()).then(work, work);
	queues.set(
		key,
		next.then(
			() => undefined,
			() => undefined,
		),
	);
	return next;
}

/**
 * The install a source draft needs, done: the one on disk when it is the same source, else a fresh one (queued behind other
 * installs). `fresh` tells the caller to delete it again if saving a brand-new server then fails.
 */
async function ensureInstall(runtime: AgentRuntime, name: string, source: McpSourceSpec, reinstall: boolean): Promise<{ outcome: McpInstallOutcome; fresh: boolean }> {
	const installer = runtime.brain.mcp.installer;
	if (installer === undefined) throw new McpApiError("installing from a package source is not available here");
	const current = await installer.installed(name);
	if (current !== undefined && (await installer.matches(name, source)) && !reinstall) return { outcome: current, fresh: false };
	return { outcome: await installer.install(name, source), fresh: true };
}

export async function handleMcpFrame(
	runtime: AgentRuntime,
	frame: McpClientFrame,
	broadcast: (frame: McpServerFrame) => void,
	actor?: { userId: number; role: UserRole },
): Promise<Json | undefined> {
	const store = runtime.brain.mcpUi;
	const mcp = runtime.brain.mcp;
	const changed = () => broadcastMcpView(runtime, broadcast);
	const audit = (note: string) => runtime.guard.audit({ kind: "approval", at: Date.now(), callId: "", conversationId: "", decision: "allow_once", note: `owner: ${note}` });
	try {
		if (frame.type === "mcp_signin" || frame.type === "mcp_signout") {
			if (actor === undefined) throw new McpApiError("Sign in first.");
			if (runtime.mcpOAuth === undefined) throw new McpApiError("signing in to MCP servers is not available here");
			if (frame.type === "mcp_signin") return (await runtime.mcpOAuth.signIn(actor, frame)) as unknown as Json;
			await runtime.mcpOAuth.signOut(actor, frame);
			return undefined;
		}
		if (actor !== undefined && actor.role !== "admin") throw new McpApiError("admin access required");
		switch (frame.type) {
			case "mcp_get":
				changed();
				return undefined;
			case "mcp_save":
				return await serialize(mcp, async () => {
					const draft = store.withSource(frame.draft);
					let install: { outcome: McpInstallOutcome; fresh: boolean } | undefined;
					const pre = store.resolve(draft, mcp.fixedNames()); // a bad draft fails now, not after minutes of installing
					if (pre.server.source !== undefined) {
						install = await ensureInstall(runtime, pre.server.name, pre.server.source, draft.reinstall === true);
					}
					let server;
					try {
						server = store.save(draft, mcp.fixedNames(), install?.outcome);
					} catch (error) {
						if (install?.fresh && store.get(pre.server.name)?.source === undefined) await mcp.installer?.discard(pre.server.name);
						throw error;
					}
					await mcp.upsert(store.spec(server), draft.previousName);
					audit(`saved MCP server ${server.name}${server.source === undefined ? "" : ` (installed from ${server.source.source})`}`);
					changed();
					return undefined;
				});
			case "mcp_enable":
				return await serialize(mcp, async () => {
					const on = frame.enabled === true;
					const server = frame.for === "household" ? store.setHousehold(frame.name, on) : store.setEnabled(frame.name, on);
					await mcp.upsert(store.spec(server));
					// A message is submitted before its own tool sync, so open chats have the new set before the switch answers.
					if (frame.for === "household") await runtime.syncMemberTools();
					audit(frame.for === "household" ? `${on ? "opened" : "closed"} MCP server ${server.name} ${on ? "to" : "for"} household chats` : `${on ? "enabled" : "disabled"} MCP server ${server.name}`);
					changed();
					return undefined;
				});
			case "mcp_trust":
				return await serialize(mcp, async () => {
					const server = store.setTrust(frame.name, frame.trust);
					await mcp.upsert(store.spec(server));
					audit(`set the tool trust of MCP server ${server.name} to ${server.trust}`);
					changed();
					return undefined;
				});
			case "mcp_remove":
				return await serialize(mcp, async () => {
					store.remove(frame.name);
					await mcp.remove(frame.name);
					audit(`removed MCP server ${frame.name}`);
					changed();
					return undefined;
				});
			case "mcp_test":
				return await serialize(mcp, async () => {
					let spec;
					if (frame.draft !== undefined) {
						const trimmedName = String(frame.draft.name ?? "").trim();
						const reserved = mcp.fixedNames().filter((n) => n !== trimmedName || n === WEB_ACCESS_SERVER);
						const draft: McpServerDraft = store.withSource(frame.draft);
						let install: McpInstallOutcome | undefined;
						const pre = store.resolve(draft, reserved);
						if (pre.server.source !== undefined) {
							// A server from a source is tested as installed: install a new one first; a saved one is never reinstalled by a test.
							if (store.get(pre.server.name) !== undefined && (await mcp.installer?.matches(pre.server.name, pre.server.source)) !== true) {
								return { ok: false, error: "It is not installed as written: save it (that installs it), then test it.", tools: [] } satisfies McpTestResult as unknown as Json;
							}
							install = (await ensureInstall(runtime, pre.server.name, pre.server.source, false)).outcome;
						}
						const { server, headers, env, oauthSecret } = store.resolve(draft, reserved, install);
						spec = specFrom(server, headers, env, oauthSecret);
					} else {
						const entry = mcp.server(String(frame.name));
						if (entry === undefined || entry.origin === "builtin") throw new McpApiError(`no MCP server "${String(frame.name)}"`);
						spec = entry.spec;
					}
					let result: McpTestResult;
					try {
						const probe = await mcp.probe(spec);
						result = {
							ok: true,
							...(probe.serverName ? { serverName: runtime.guard.redact(probe.serverName) } : {}),
							...(probe.instructions ? { instructions: runtime.guard.redact(probe.instructions).slice(0, 20_000) } : {}),
							tools: toolViews(runtime, spec.name, probe.tools, mcp.server(spec.name)?.names),
						};
					} catch (error) {
						const described = await classifyMcpError(error, spec.kind === "http" ? String(spec.config.url) : undefined);
						result = { ok: false, error: runtime.guard.redact(described.message), ...(described.authError ? { authError: described.authError } : {}), tools: [] };
					}
					return result as unknown as Json;
				});
		}
	} catch (error) {
		if (error instanceof McpUiError || error instanceof McpConfigError || error instanceof McpApiError || error instanceof McpSourceError || error instanceof InstallError || error instanceof McpOAuthError || error instanceof SettingsError) {
			throw new McpApiError(runtime.guard.redact(error.message));
		}
		throw error;
	}
	return undefined;
}
