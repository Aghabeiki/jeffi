/**
 * The one fetcher and stager of third-party code: MCP servers (src/mcp/installer.ts) and Pi packages (src/packages/manager.ts)
 * both fetch through here. Nothing a package ships runs while it is fetched (`npm --ignore-scripts`; git without hooks,
 * without local `file:` remotes, without a terminal prompt); the child sees the allowlisted environment only, a throwaway
 * HOME and a per-user npm cache. A fetch is staged in its own directory and swapped in only when it succeeded.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdir, rename, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { isPublicAddress } from "../net/ssrf.ts";
import { allowlistedEnv, NPM_CACHE_DIR } from "./child-env.ts";
import { pathExists } from "../store/exists.ts";

export const NPM_ARGS = ["install", "--ignore-scripts", "--omit=dev", "--omit=peer", "--legacy-peer-deps", "--no-audit", "--no-fund"];

export class InstallError extends Error {
	override name = "InstallError";
}

/** Runs one program to completion; rejects with the reason when it fails. Injected in tests. */
export type CommandRunner = (command: string, args: readonly string[], options: { cwd: string; env: Record<string, string>; signal: AbortSignal }) => Promise<void>;

const execFileAsync = promisify(execFile);

export const runCommand: CommandRunner = async (command, args, { cwd, env, signal }) => {
	try {
		await execFileAsync(command, [...args], { cwd, env, signal, maxBuffer: 8 * 1024 * 1024 });
	} catch (error) {
		const e = error as { stderr?: string; message?: string; code?: string };
		if (signal.aborted) throw new InstallError(`${command} did not finish in time`);
		if (e.code === "ENOENT") throw new InstallError(`${command} is not installed on this system`);
		const detail = (e.stderr ?? e.message ?? "").trim().split("\n").slice(-6).join("\n");
		throw new InstallError(`${command} ${args[0] ?? ""} failed: ${detail.slice(-800)}`);
	}
};

/** What one fetch runs with. `gitMirror` is a test seam: it maps a git URL to a local repository (and allows `file:` for it). */
export interface FetchContext {
	run: CommandRunner;
	env: Record<string, string>;
	signal: AbortSignal;
	gitMirror?: ((url: string) => string) | undefined;
	/** The addresses of a host name; DNS by default. A test seam. */
	resolve?: ((host: string) => Promise<readonly string[]>) | undefined;
}

const RESOLVE_TIMEOUT_MS = 5_000;

const resolveHost = async (host: string): Promise<readonly string[]> => {
	const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), RESOLVE_TIMEOUT_MS).unref());
	return (await Promise.race([lookup(host, { all: true }), timeout])).map((a) => a.address);
};

/**
 * A git host that is, or resolves to, an internal address is refused: a name pointing inside must not turn a fetch into
 * a request to the LAN. Returns the git options that pin the fetch to the addresses vetted here (git would otherwise
 * resolve the name again, and a rebinding DNS could answer an internal address the second time), refuse redirects and
 * allow only the source's own protocol.
 */
export async function vettedGitConfig(url: string, ctx: FetchContext): Promise<string[]> {
	const parsed = new URL(url);
	const scheme = parsed.protocol.slice(0, -1);
	if (scheme !== "https" && scheme !== "http") throw new InstallError(`git sources must use https (or http), not ${scheme}`);
	const host = parsed.hostname.replace(/^\[|\]$/g, "");
	let addresses: readonly string[];
	try {
		addresses = isIP(host) ? [host] : await (ctx.resolve ?? resolveHost)(host);
	} catch {
		throw new InstallError(`the git host ${host} could not be resolved`);
	}
	const internal = addresses.find((address) => !isPublicAddress(address));
	if (addresses.length === 0 || internal !== undefined) throw new InstallError(`the git host ${host} is internal (${internal ?? "no address"})`);
	const port = parsed.port || (scheme === "https" ? "443" : "80");
	const pinned = addresses.map((address) => (address.includes(":") ? `[${address}]` : address)).join(",");
	const base = ["protocol.allow=never", `protocol.${scheme}.allow=always`, "http.followRedirects=false"];
	// An IP literal resolves to itself, so there is nothing to pin (and curl wants its bracketed form, not the bare address).
	return isIP(host) ? base : [...base, `http.curloptResolve=${host}:${port}:${pinned}`];
}

/** The environment of a fetch: the allowlist, `home` as HOME, the per-user npm cache, git without terminal, system or user config. */
export function fetchEnv(source: NodeJS.ProcessEnv | undefined, home: string): Record<string, string> {
	return {
		...allowlistedEnv(source),
		HOME: home,
		npm_config_cache: NPM_CACHE_DIR,
		npm_config_update_notifier: "false",
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
	};
}

/** A staging directory and a throwaway HOME next to it (both 0700), made under `parent` as `<name>-<random>` and `<name>-<random>.home`. */
export async function createStage(parent: string, name: string): Promise<{ stage: string; home: string; dispose: () => Promise<void> }> {
	const stage = join(parent, `${name}-${randomBytes(4).toString("hex")}`);
	const home = `${stage}.home`;
	await mkdir(stage, { recursive: true, mode: 0o700 });
	await mkdir(home, { recursive: true, mode: 0o700 });
	return {
		stage,
		home,
		dispose: async () => {
			await Promise.all([rm(stage, { recursive: true, force: true }), rm(home, { recursive: true, force: true })]);
		},
	};
}

/** Shallow git checkout (`ref` or the default branch) into the new directory `dest`; no hooks, no local remotes, no `.git` left. */
export async function cloneGit(dest: string, source: { url: string; ref?: string | undefined }, ctx: FetchContext): Promise<void> {
	// A test mirror is a local repository; every other source is a host on the network.
	const network = ctx.gitMirror === undefined ? await vettedGitConfig(source.url, ctx) : ["protocol.file.allow=always"];
	await mkdir(dest);
	const url = ctx.gitMirror?.(source.url) ?? source.url;
	const config = ["core.hooksPath=/dev/null", ...network].flatMap((entry) => ["-c", entry]);
	const git = (...args: string[]) => ctx.run("git", [...config, ...args], { cwd: dest, env: ctx.env, signal: ctx.signal });
	await git("init", "-q");
	await git("remote", "add", "origin", url);
	await git("fetch", "-q", "--depth", "1", "origin", source.ref ?? "HEAD");
	await git("checkout", "-q", "FETCH_HEAD");
	await rm(join(dest, ".git"), { recursive: true, force: true });
}

/** `npm install` of `spec` (or of the project in `cwd` when `spec` is absent), scripts not run. */
export function npmInstall(cwd: string, spec: string | undefined, ctx: FetchContext): Promise<void> {
	return ctx.run("npm", spec === undefined ? NPM_ARGS : [...NPM_ARGS, "--", spec], { cwd, env: ctx.env, signal: ctx.signal });
}


/** Replace `final` by the staged `stage`; the old one is put back if the swap fails, and `trash` is where it waits meanwhile. */
export async function swapDir(stage: string, final: string, trash: string): Promise<void> {
	await mkdir(join(final, ".."), { recursive: true, mode: 0o700 });
	const hadOld = await pathExists(final);
	if (hadOld) await rename(final, trash);
	try {
		await rename(stage, final);
	} catch (error) {
		if (hadOld) await rename(trash, final);
		throw error;
	}
	await rm(trash, { recursive: true, force: true });
}
