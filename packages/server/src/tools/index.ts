/**
 * Host-aware tools. `bash`, `read`, `write`, `edit` and `ls` take a required `host` (a name on the owner's list, or a direct
 * target `user@address[:port]`: the first call to one is approved by the owner on one card, see src/hosts/first-contact.ts)
 * and run the
 * built-in pi-durable tools with the call's environment swapped for that host's `RemoteExecutionEnv` (the
 * ToolExecutionApi is a plain object, so spreading it with another `env` is the supported way). `hosts` lists the
 * owner's hosts. `bash` is never replay-safe: after a crash the model gets `interrupted` and must verify state.
 */
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	defineExtension,
	defineTool,
	type Extension,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolPark,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { arr, bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { createTwoFilesPatch } from "diff";
import { vaultCredential } from "../config/index.ts";
import type { HostManager, Identity } from "../hosts/manager.ts";
import { BASIC_SHELL_NOTE, PlainShellEnv } from "../hosts/plain-shell.ts";
import { CALL_MEMO } from "../approvals/call-context.ts";

/** Default bash timeout, so a forgotten `tail -f` cannot hold a call forever. */
export const DEFAULT_BASH_TIMEOUT_S = 300;
const MAX_DIFF_BYTES = 200_000;

const hostParam = () =>
	str({
		description:
			"Where to run: user@address or user@address:port (any machine you can reach; the address and user come from the owner or an inventory server, never guessed), or a name from the owner's list (the `hosts` tool). Jeffi does the SSH login itself (pass `credential` to name the vault item that logs in). Required.",
	});

/**
 * The vault item that logs in, by NAME (optional; shared by every tool that takes a `host`). The approval gate checks it
 * (shared folders only; an SSH key, or a login for that user) and the owner approves it on the first-contact card; a
 * remembered login is reused without it. The tools themselves never read it.
 */
export const credentialParam = () =>
	opt(
		str({
			description:
				"Optional: the vault item NAME that logs in to this host (an SSH key, or a login with a password), from vault_list or from the owner's or the inventory's notes (e.g. \"ssh-home-infra\"). Pass it when the item's name does not contain the address. It is tried first; the owner approves it on the first-contact card; later calls reuse the login that worked without it. Never guess one.",
		}),
	);

type AnyResult = ToolExecutionResult | ToolPark;
type Base = ToolRegistration;

function detailsObject(details: JsonValue | undefined): Record<string, JsonValue> {
	return details !== null && typeof details === "object" && !Array.isArray(details) ? { ...(details as Record<string, JsonValue>) } : {};
}

/**
 * Run `base` on `host`'s environment: resolve the env, call the built-in with `{ ...api, env }`, and stamp `host` into
 * the result details. Host errors (unknown, untrusted, unreachable) throw, which the Harness turns into an error result.
 */
async function onHost(
	hosts: HostManager,
	base: Base,
	host: string,
	args: Record<string, unknown>,
	api: ToolExecutionApi,
	context: Context,
	before?: (env: ExecutionEnv) => Promise<void>,
): Promise<{ result: AnyResult; env: ExecutionEnv }> {
	const env = await hosts.env(host, await identityOf(api, context));
	try {
		await before?.(env);
		const result = await base.execute(args as never, { ...api, env }, context);
		hosts.reportOk(host);
		return { result, env };
	} catch (error) {
		hosts.reportError(host, error);
		throw error;
	}
}

/** The SSH identity the gate chose for this call (src/vault/gate.ts); observer unless it recorded "privileged". */
export async function identityOf(api: Pick<ToolExecutionApi, "memo">, context: Context): Promise<Identity> {
	try {
		return (await api.memo<string>(CALL_MEMO.identity, context)) === "privileged" ? "privileged" : "observer";
	} catch {
		return "observer";
	}
}

function withHostDetails(result: AnyResult, host: string, extra: Record<string, JsonValue> = {}): AnyResult {
	if ((result as ToolPark).kind !== undefined) return result;
	const r = result as ToolExecutionResult;
	return { ...r, details: { ...detailsObject(r.details), ...extra, host } };
}

export function createHostTools(hosts: HostManager): ToolRegistration[] {
	const bashBase = createBashTool() as unknown as Base;
	const readBase = createReadTool() as unknown as Base;
	const writeBase = createWriteTool() as unknown as Base;
	const editBase = createEditTool() as unknown as Base;

	const bash = defineTool({
		name: "bash",
		description: `Run a bash command on a host (Jeffi does the SSH login), in the host's working directory. Returns combined stdout and stderr (the tail when long). A nonzero exit is an error result carrying the exit code. Default timeout ${DEFAULT_BASH_TIMEOUT_S}s. Never use interactive or never-ending commands (use \`tail -n\`, \`journalctl -n\`, \`--no-pager\`).`,
		parameters: obj({
			host: hostParam(),
			credential: credentialParam(),
			command: str({ description: "Bash command to execute" }),
			timeout: opt(num({ description: `Timeout in seconds (default ${DEFAULT_BASH_TIMEOUT_S})` })),
		}),
		structuredOutputSchema: bashBase.structuredOutputSchema,
		outputLimits: { retain: "tail" },
		replay: "unsafe",
		async execute(args, api, context) {
			const { host, credential: _credential, ...rest } = args;
			const { result, env } = await onHost(hosts, bashBase, host, { ...rest, timeout: rest.timeout ?? DEFAULT_BASH_TIMEOUT_S }, api, context);
			if (env instanceof PlainShellEnv) api.diagnostic({ severity: "info", code: "basic_shell", message: BASIC_SHELL_NOTE });
			const exitCode = (result as ToolExecutionResult).structuredOutput as { exitCode?: number } | undefined;
			return withHostDetails(result, host, typeof exitCode?.exitCode === "number" ? { exitCode: exitCode.exitCode } : {});
		},
	});

	const read = defineTool({
		name: "read",
		description:
			"Read a text file (or image) on a host. Long files are truncated; use offset/limit to page. Paths are relative to the host's working directory unless absolute.",
		parameters: obj({
			host: hostParam(),
			credential: credentialParam(),
			path: str({ description: "Path to the file to read" }),
			offset: opt(num({ description: "Line number to start reading from (1-indexed)" })),
			limit: opt(num({ description: "Maximum number of lines to read" })),
		}),
		...(readBase.structuredOutputSchema === undefined ? {} : { structuredOutputSchema: readBase.structuredOutputSchema }),
		replay: "safe",
		async execute(args, api, context) {
			const { host, credential: _credential, ...rest } = args;
			const { result } = await onHost(hosts, readBase, host, rest, api, context);
			return withHostDetails(result, host);
		},
	});

	const write = defineTool({
		name: "write",
		description:
			"Write a whole file on a host (creates parent directories, overwrites existing content). Prefer `edit` for changing part of a file. Read the file first.",
		parameters: obj({
			host: hostParam(),
			credential: credentialParam(),
			path: str({ description: "Path to the file to write" }),
			content: str({ description: "Complete new content of the file" }),
		}),
		replay: "unsafe",
		async execute(args, api, context) {
			const { host, credential: _credential, ...rest } = args;
			let before = "";
			let existed = false;
			let oldTooBig = false;
			const { result } = await onHost(hosts, writeBase, host, rest, api, context, async (env) => {
				const absolute = await env.absolutePath(rest.path, context);
				if (!absolute.ok) return;
				// The size first: an old file above the cap is never downloaded (over SSH) just to be thrown away.
				const info = await env.fileInfo(absolute.value, context);
				if (!info.ok) return;
				existed = true;
				oldTooBig = info.value.size > MAX_DIFF_BYTES;
				if (oldTooBig || rest.content.length > MAX_DIFF_BYTES) return;
				const old = await env.readTextFile(absolute.value, context);
				if (old.ok) before = old.value;
				else existed = false;
			});
			if ((result as ToolExecutionResult).isError === true) return withHostDetails(result, host);
			// Diffing is synchronous and super-linear: a big file on either side is not diffed at all.
			const tooBig = oldTooBig || rest.content.length > MAX_DIFF_BYTES;
			let diff = tooBig ? `(diff not shown: the file is larger than ${MAX_DIFF_BYTES / 1000} kB)` : createTwoFilesPatch(existed ? rest.path : "/dev/null", rest.path, before, rest.content);
			if (diff.length > MAX_DIFF_BYTES) diff = `${diff.slice(0, MAX_DIFF_BYTES)}\n… diff truncated`;
			return withHostDetails(result, host, { diff, created: !existed });
		},
	});

	const edit = defineTool({
		name: "edit",
		description:
			"Edit a file on a host by exact text replacement. Each oldText must match exactly once. Read the file first; keep edits minimal.",
		parameters: obj({
			host: hostParam(),
			credential: credentialParam(),
			path: str({ description: "Path to the file to edit" }),
			edits: arr(
				obj({
					oldText: str({ description: "Exact text to replace; must be unique in the file" }),
					newText: str({ description: "Replacement text" }),
				}),
				{ minItems: 1 },
			),
		}),
		replay: "unsafe",
		async execute(args, api, context) {
			const { host, credential: _credential, ...rest } = args;
			const { result } = await onHost(hosts, editBase, host, rest, api, context);
			const details = detailsObject((result as ToolExecutionResult).details);
			const patch = typeof details.patch === "string" ? details.patch : undefined;
			return withHostDetails(result, host, patch === undefined ? {} : { diff: patch });
		},
	});

	const ls = defineTool({
		name: "ls",
		description: "List a directory on a host: kind, size, modification time and name of each entry.",
		parameters: obj({
			host: hostParam(),
			credential: credentialParam(),
			path: opt(str({ description: "Directory to list (default: the host's working directory)" })),
			all: opt(bool({ description: "Include entries starting with '.' (default false)" })),
		}),
		replay: "safe",
		async execute(args, api, context) {
			const host = args.host;
			let env: ExecutionEnv;
			env = await hosts.env(host, await identityOf(api, context));
			try {
				const absolute = await env.absolutePath(args.path ?? ".", context);
				if (!absolute.ok) throw absolute.error;
				const listed = await env.listDir(absolute.value, context);
				if (!listed.ok) throw listed.error;
				hosts.reportOk(host);
				const entries = listed.value
					.filter((entry) => args.all === true || !entry.name.startsWith("."))
					.sort((a, b) => a.name.localeCompare(b.name));
				const lines = entries.map((entry) => {
					const kind = entry.kind === "directory" ? "d" : entry.kind === "symlink" ? "l" : "-";
					const when = new Date(entry.mtimeMs).toISOString().slice(0, 16).replace("T", " ");
					return `${kind} ${String(entry.size).padStart(10)} ${when} ${entry.name}${entry.kind === "directory" ? "/" : ""}`;
				});
				const text = `${absolute.value} (${entries.length} entries)\n${lines.join("\n")}`;
				return { output: [{ type: "text", text }], details: { host: args.host, path: absolute.value } };
			} catch (error) {
				hosts.reportError(host, error);
				throw error;
			}
		},
	});

	const hostsTool = defineTool({
		name: "hosts",
		description: "List the owner's hosts (name, tier, tags, working directory, connection status). Other machines are reached by user@address[:port].",
		parameters: obj({}),
		replay: "safe",
		async execute() {
			const list = hosts.list();
			const anyTarget = `Any other machine: pass host as user@address[:port] (from the owner or an inventory server; never guessed). The first call to a new one shows the owner one approval card (host key fingerprint, the credential Jeffi will use); after that it works like these.`;
			if (list.length === 0) return { output: [{ type: "text", text: `The owner's list of hosts is empty. ${anyTarget}` }] };
			const lines = list.map((info) => {
				const config = hosts.get(info.name);
				const parts = [
					`${info.name}`,
					`tier=${info.tier}`,
					`status=${info.status}`,
					`target=${info.target}`,
					info.tags.length > 0 ? `tags=${info.tags.join(",")}` : undefined,
					config?.cwd === undefined ? undefined : `cwd=${config.cwd}`,
					config === undefined || vaultCredential(config) === undefined
						? undefined
						: `privileged=vault(${config.privilegedUser ?? config.user ?? "default user"}; non-read calls need approval${config.identityFile === undefined ? "; no Jeffi key for reads: needs the unlocked vault" : ""})`,
					info.provenance === undefined ? undefined : `source=${info.provenance}`,
					info.platform === undefined ? undefined : `platform=${info.platform}`,
					info.lastError === undefined ? undefined : `lastError=${JSON.stringify(info.lastError)}`,
					config?.description === undefined ? undefined : `— ${config.description}`,
				];
				return parts.filter((part) => part !== undefined).join(" ");
			});
			return { output: [{ type: "text", text: `The owner's hosts:\n${lines.join("\n")}\n\n${anyTarget}` }] };
		},
	});

	return [bash, read, write, edit, ls, hostsTool] as unknown as ToolRegistration[];
}

export function createHostToolsExtension(hosts: HostManager): Extension {
	return defineExtension({ name: "jeffi-host-tools", tools: createHostTools(hosts) });
}
