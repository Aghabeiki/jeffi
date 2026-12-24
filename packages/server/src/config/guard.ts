/**
 * The production guard: the live policy of Settings → Policy (src/config/policy.ts; built-in defaults until the first
 * save) with the server's own tool classes locked in, the audit log under <data>/audit, and every file the server keeps a secret
 * in as a protected path.
 *
 * Protected paths matter when the server's own machine is also in the inventory (its file tools and bash then reach these
 * files): the guard refuses to read them (`readForbidden`) as well as to write them. The whole data dir is already
 * write-protected by the guard; these are the parts that must not even be read. They are built in here, not part of the
 * policy document, so no save can remove one; the owner can only add more.
 */
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createGuard, type Guard, type ProtectedPath } from "../guard/index.ts";
import { SettingsStore } from "../store/settings.ts";
import { livePolicy, POLICY_SECTION } from "./policy.ts";
import type { Policy } from "../guard/policy.ts";
import { runtimeRoot } from "../vault/bw.ts";
import { uiAppDataDir } from "../vault/settings.ts";
import type { LoadedConfig } from "./index.ts";
import { settingsDbFiles } from "../store/db.ts";

/** Paths holding secrets, beyond the guard's own (<data>/ssh, the audit log). */
export function secretPaths(config: Pick<LoadedConfig, "dataDir" | "hosts">, runtimeDir: string = runtimeRoot(), extra: { bwDataDir?: string } = {}): ProtectedPath[] {
	const uid = typeof process.getuid === "function" ? process.getuid() : 0;
	const paths: ProtectedPath[] = [
		// bw serve and ssh-agent sockets (src/vault/bw.ts vaultRuntimeRoot).
		{ path: join(runtimeDir, `jeffi-${uid}`), readForbidden: true, label: "the agent's vault sockets" },
	];
	if (extra.bwDataDir !== undefined) paths.push({ path: resolve(extra.bwDataDir), readForbidden: true, label: "the agent's Bitwarden data" });
	// Settings → Vault: bw's data for a vault set up there (protected from boot, before it is on).
	paths.push({ path: resolve(uiAppDataDir(config.dataDir)), readForbidden: true, label: "the agent's Bitwarden data" });
	// The server's settings database (settings, secrets, hosts, users and sessions) and its WAL companions.
	for (const file of settingsDbFiles(config.dataDir)) paths.push({ path: file, readForbidden: true, label: "the agent's settings database" });
	// The durable conversation database (pi-durable): every conversation, tool call and result, so reading it asks too.
	for (const suffix of ["", "-wal", "-shm"]) paths.push({ path: join(config.dataDir, `agent.sqlite${suffix}`), readForbidden: true, label: "the agent's conversation database" });
	// Each MCP server's HOME and config home (src/mcp/child-env.ts): logins and tokens its program keeps.
	paths.push({ path: join(config.dataDir, "mcp", "config"), readForbidden: true, label: "MCP server config directories" });
	// Every host's key is the server's own (<data>/ssh/id_ed25519) or a vault item: <data>/ssh is the guard's own already.
	return paths.map((p) => ({ ...p, path: resolve(p.path) }));
}

/** A path's realpath on this machine; one that does not exist yet is resolved through its nearest existing ancestor. */
async function realOf(path: string): Promise<string | undefined> {
	let head = path;
	const tail: string[] = [];
	for (let i = 0; i < 64; i++) {
		try {
			return join(await realpath(head), ...tail.reverse());
		} catch {
			const up = dirname(head);
			if (up === head) return undefined;
			tail.push(basename(head));
			head = up;
		}
	}
	return undefined;
}

/** The realpath of each path that differs from it, by path (a data dir reached through a symlink is protected under both names). */
export async function resolveRealpaths(paths: readonly ProtectedPath[]): Promise<Map<string, string>> {
	const into = new Map<string, string>();
	await Promise.all(
		paths.map(async (p) => {
			const r = await realOf(p.path);
			if (r !== undefined && r !== p.path) into.set(p.path, r);
		}),
	);
	return into;
}

/** Each protected path plus its resolved realpath (no file access: `real` comes from `resolveRealpaths`). */
export function withRealpaths(paths: readonly ProtectedPath[], real: ReadonlyMap<string, string>): ProtectedPath[] {
	const out: ProtectedPath[] = [];
	for (const p of paths) {
		out.push(p);
		const r = real.get(p.path);
		if (r !== undefined) out.push({ ...p, path: r });
	}
	return out;
}

/** The protected paths that are always there (the policy screen shows them as locked rows). */
export function builtinProtectedPaths(config: Pick<LoadedConfig, "dataDir" | "hosts">): ProtectedPath[] {
	const dataDir = resolve(config.dataDir);
	return [
		{ path: join(dataDir, "audit"), label: "the agent's audit log" },
		...secretPaths(config),
		{ path: dataDir, label: "the agent's data" },
		{ path: join(dataDir, "ssh"), readForbidden: true, label: "the agent's SSH identities" },
		// "Export your data" (src/store/data-export.ts): the file, and for seconds readable copies of both databases.
		{ path: join(dataDir, "export"), readForbidden: true, label: "the agent's export files" },
		// "Import your data" (src/store/data-import.ts): the uploaded file and the unpacked keys and databases.
		{ path: join(dataDir, "import"), readForbidden: true, label: "the agent's import files" },
		// Code the server imports (src/packages): never written by a tool, or a package could be swapped under it.
		{ path: join(dataDir, "packages"), label: "installed Pi packages" },
		// Programs of MCP servers installed from a source (src/mcp/installer.ts): swapping one would run other code as the server.
		{ path: join(dataDir, "mcp"), label: "installed MCP servers" },
	];
}

/**
 * The real guard on Settings → Policy. `settings`: the handle the caller owns and closes; tests omit it and get their own.
 * Realpaths are resolved here (async) for the built-in paths and for the saved policy's, and again on every policy save
 * (never per decision): a saved path is protected under its own name at once and under its realpath a moment later.
 */
export async function loadGuard(config: Pick<LoadedConfig, "dataDir" | "hosts">, settings: SettingsStore = SettingsStore.open(config.dataDir)): Promise<Guard> {
	const dataDir = resolve(config.dataDir);
	const builtin = builtinProtectedPaths(config);
	const builtinReal = await resolveRealpaths(builtin);
	let ownerReal = new Map<string, string>();
	const live = livePolicy(settings);
	let seen = live();
	let view = seen;
	let pending: Promise<void> = Promise.resolve();
	// A saved policy is live at once (its paths under their own names). Its realpaths are resolved right then into a fresh
	// map, and only if it is still the current policy are they swapped in together with a new policy object, which makes
	// the guard rebuild its path rules (src/guard/guard.ts snapshot).
	const adopt = (policy: Policy): void => {
		if (policy === seen) return;
		seen = policy;
		view = policy;
		pending = resolveRealpaths(policy.protectedPaths).then((real) => {
			if (seen !== policy) return;
			ownerReal = real;
			view = { ...policy };
		});
	};
	ownerReal = await resolveRealpaths(seen.protectedPaths);
	const off = settings.onChange(POLICY_SECTION, () => adopt(live()));
	const source = (): Policy => {
		adopt(live());
		return view;
	};
	const guard = createGuard({
		auditDir: join(config.dataDir, "audit"),
		// The guard protects the data dir (never written) and <data>/ssh (never read); these add the other secret files.
		// Order does not matter: the most restrictive matching rule wins (src/guard/paths.ts).
		dataDir,
		// Settings → Policy, live; the server's own tools (subagent, notes_*, vault_*, browser.*) locked in.
		source,
		// The owner's extra protected paths are also protected under their realpath on this machine.
		expandPaths: (paths) => withRealpaths(paths, ownerReal),
		protectedPaths: withRealpaths(builtin, builtinReal),
	});
	return {
		...guard,
		settled: () => pending,
		close: async () => {
			off();
			await guard.close?.();
		},
	};
}
