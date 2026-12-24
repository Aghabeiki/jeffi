/**
 * Installs the program of an MCP server from a package source into `<data>/mcp/installed/<name>`: npm (`npm install`), PyPI
 * (`uv venv` + `uv pip install`) or git (a shallow checkout, then npm or Python by its manifest). One install runs at a time
 * (the rest queue); each is staged in `<data>/mcp/staging/` and swapped in only when it succeeded, so a failed update leaves
 * the working install in place. Nothing a package ships runs while it installs: npm gets `--ignore-scripts`, Python wheels
 * only (`--no-build`) unless the owner allowed build scripts for this install. Child processes see the env allowlist only.
 *
 * The command a server starts with is computed here: `node <bin.js>` for npm; `<venv>/bin/python <venv>/bin/<entry>` for
 * Python (a venv's shebangs name the staging path, which the swap invalidates; python itself is a symlink and keeps working).
 */
import { randomBytes } from "node:crypto";
import { lstat, readdir, readFile, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { McpInstalledInfo, McpInstallPhase, McpSourceSpec } from "@jeffi/shared/protocol";
import { UV_CACHE_DIR } from "./child-env.ts";
import { scanSuggestedEnvVars } from "./env-scan.ts";
import { cloneGit, type CommandRunner, createStage, type FetchContext, fetchEnv, InstallError, npmInstall, runCommand, swapDir } from "./fetch.ts";
import { type McpParsedSource, parseMcpSource } from "./source.ts";
import { pathExists } from "../store/exists.ts";

export const INSTALL_TIMEOUT_MS = 600_000;
const MARKER = ".jeffi-install.json";
const SLOT = /^[A-Za-z0-9_-]{1,40}$/;

/** What an install leaves: the record the server keeps, how to start it, and env variables it may want. */
export interface McpInstallOutcome {
	installed: McpInstalledInfo;
	command: string;
	args: string[];
	suggestedEnv: string[];
}

interface Marker extends McpInstallOutcome {
	spec: { source: string; bin?: string; allowBuild: boolean };
}

export interface McpInstallerOptions {
	dataDir: string;
	run?: CommandRunner;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	now?: () => number;
	/** Called whenever an install starts, changes phase or ends. */
	onChange?: () => void;
	/** Tests only: map a git URL to a local repository (see FetchContext). */
	gitMirror?: (url: string) => string;
}

const readJson = async (path: string): Promise<Record<string, unknown> | undefined> => {
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
	} catch {
		return undefined; // missing or damaged: treated as absent
	}
};


export class McpInstaller {
	readonly #options: McpInstallerOptions;
	readonly #phases = new Map<string, McpInstallPhase>();
	#tail: Promise<unknown> = Promise.resolve();

	constructor(options: McpInstallerOptions) {
		this.#options = options;
	}

	get #root(): string {
		return join(this.#options.dataDir, "mcp");
	}

	/** `<data>/mcp/installed/<slot>`. */
	dir(slot: string): string {
		if (!SLOT.test(slot)) throw new InstallError(`invalid MCP server slot "${slot.slice(0, 40)}"`);
		return join(this.#root, "installed", slot);
	}

	phase(slot: string): McpInstallPhase | undefined {
		return this.#phases.get(slot);
	}

	/** Slots with an install running or queued. */
	running(): string[] {
		return [...this.#phases.keys()];
	}

	#set(slot: string, phase: McpInstallPhase | undefined): void {
		if (phase === undefined) this.#phases.delete(slot);
		else this.#phases.set(slot, phase);
		this.#options.onChange?.();
	}

	/** What is on disk for a slot (undefined: nothing, or the directory is damaged). */
	async installed(slot: string): Promise<McpInstallOutcome | undefined> {
		const marker = (await readJson(join(this.dir(slot), MARKER))) as Partial<Marker> | undefined;
		if (marker?.installed === undefined || marker.command === undefined || !Array.isArray(marker.args)) return undefined;
		return { installed: marker.installed, command: marker.command, args: marker.args, suggestedEnv: marker.suggestedEnv ?? [] };
	}

	/** The slot holds exactly this source (same package, version or ref, bin choice and build setting). */
	async matches(slot: string, source: McpSourceSpec): Promise<boolean> {
		const marker = (await readJson(join(this.dir(slot), MARKER))) as Partial<Marker> | undefined;
		if (marker?.spec === undefined) return false;
		let parsed: McpParsedSource;
		try {
			parsed = parseMcpSource(source.source);
		} catch {
			return false;
		}
		return marker.spec.source === parsed.source && marker.spec.bin === source.bin && marker.spec.allowBuild === (source.allowBuild === true);
	}

	/** Install `source` into the slot (queued behind other installs). */
	install(slot: string, source: McpSourceSpec): Promise<McpInstallOutcome> {
		const final = this.dir(slot);
		const parsed = parseMcpSource(source.source);
		this.#set(slot, "queued");
		const task = async (): Promise<McpInstallOutcome> => {
			const staging = join(this.#root, "staging");
			const { stage, home, dispose } = await createStage(staging, slot);
			const signal = AbortSignal.timeout(this.#options.timeoutMs ?? INSTALL_TIMEOUT_MS);
			const ctx: FetchContext = {
				run: this.#options.run ?? runCommand,
				env: { ...fetchEnv(this.#options.env, home), UV_CACHE_DIR, UV_PYTHON_INSTALL_DIR: join(this.#root, "python") },
				signal,
				gitMirror: this.#options.gitMirror,
			};
			try {
				let built: Built;
				if (parsed.kind === "npm") {
					this.#set(slot, "installing");
					await writeFile(join(stage, "package.json"), JSON.stringify({ name: "jeffi-mcp-server", private: true }));
					await npmInstall(stage, parsed.spec, ctx);
					built = await buildNpm(join(stage, "node_modules", ...parsed.pkgName.split("/")), source.bin);
				} else if (parsed.kind === "pypi") {
					built = await this.#installPython(slot, stage, source, parsed.spec, parsed.name, ctx);
				} else {
					this.#set(slot, "downloading");
					const src = join(stage, "src");
					await cloneGit(src, parsed, ctx);
					await rm(join(src, "node_modules"), { recursive: true, force: true });
					if (await pathExists(join(src, "package.json"))) {
						this.#set(slot, "installing");
						await npmInstall(src, undefined, ctx);
						built = await buildNpm(src, source.bin);
					} else {
						if (!(await pathExists(join(src, "pyproject.toml")))) throw new InstallError("the repository has neither a package.json nor a pyproject.toml");
						if (source.allowBuild !== true) throw new InstallError("a Python project from git has to be built: allow build scripts for this install (its build code runs on this machine)");
						const project = /^\[project\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(await readFile(join(src, "pyproject.toml"), "utf8"))?.[1] ?? "";
						const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(project)?.[1];
						if (name === undefined) throw new InstallError("pyproject.toml has no [project] name");
						built = await this.#installPython(slot, stage, source, src, name, ctx);
						await rm(src, { recursive: true, force: true });
					}
				}
				this.#set(slot, "verifying");
				if (!(await pathExists(built.entry))) throw new InstallError(`the installed package has no ${basename(built.entry)}`);
				const rel = (path: string) => join(final, relative(stage, path));
				const outcome: McpInstallOutcome = {
					installed: { source: parsed.source, ...(built.version === undefined ? {} : { version: built.version }), ...(built.bin === undefined ? {} : { bin: built.bin }), installedAt: (this.#options.now ?? Date.now)() },
					command: built.python === undefined ? "node" : rel(built.python),
					args: [rel(built.entry)],
					suggestedEnv: await scanSuggestedEnvVars(built.roots),
				};
				const marker: Marker = { ...outcome, spec: { source: parsed.source, ...(source.bin === undefined ? {} : { bin: source.bin }), allowBuild: source.allowBuild === true } };
				await writeFile(join(stage, MARKER), JSON.stringify(marker), { mode: 0o600 });
				await swapDir(stage, final, join(staging, `${slot}-old-${randomBytes(4).toString("hex")}`));
				return outcome;
			} finally {
				await dispose();
			}
		};
		const queued = this.#tail.then(task);
		this.#tail = queued.catch(() => undefined);
		return queued.finally(() => this.#set(slot, undefined));
	}

	/** Delete a slot's files (server removed or renamed, or a test install). */
	discard(slot: string): Promise<void> {
		return rm(this.dir(slot), { recursive: true, force: true });
	}

	/** Boot housekeeping: leftover staging directories, and installs no saved server owns (only ones this installer made). */
	async prune(keep: Iterable<string>): Promise<void> {
		await rm(join(this.#root, "staging"), { recursive: true, force: true });
		const wanted = new Set(keep);
		const installed = join(this.#root, "installed");
		let slots: string[];
		try {
			slots = await readdir(installed);
		} catch {
			return; // nothing installed yet
		}
		for (const slot of slots) if (SLOT.test(slot) && !wanted.has(slot) && (await pathExists(join(installed, slot, MARKER)))) await this.discard(slot);
	}

	async #installPython(slot: string, stage: string, source: McpSourceSpec, target: string, rawDist: string, ctx: FetchContext): Promise<Built> {
		const dist = rawDist.toLowerCase().replace(/[-_.]+/g, "-");
		this.#set(slot, "downloading");
		const venv = join(stage, "venv");
		await ctx.run("uv", ["venv", "--no-config", venv], { cwd: stage, env: ctx.env, signal: ctx.signal });
		this.#set(slot, "installing");
		const python = join(venv, "bin", "python");
		await ctx.run("uv", ["pip", "install", "--no-config", "--python", python, ...(source.allowBuild === true ? [] : ["--no-build"]), "--", target], { cwd: stage, env: ctx.env, signal: ctx.signal });
		let site: string | undefined;
		for (const d of await readdir(join(venv, "lib"))) {
			const candidate = join(venv, "lib", d, "site-packages");
			if (await pathExists(candidate)) {
				site = candidate;
				break;
			}
		}
		const stem = (d: string) => d.slice(0, -".dist-info".length);
		const info = site === undefined ? undefined : (await readdir(site)).find((d) => d.endsWith(".dist-info") && stem(d).slice(0, stem(d).lastIndexOf("-")).toLowerCase().replace(/[-_.]+/g, "-") === dist);
		if (site === undefined || info === undefined) throw new InstallError(`uv installed no package named ${dist}`);
		const scripts = await consoleScripts(join(site, info, "entry_points.txt"));
		const bin = pickExecutable(scripts, source.bin, dist);
		const entry = await verifyEntry(venv, join(venv, "bin", bin), `the package's console script ${bin}`, `the installed package has no executable ${bin}`);
		const tops = ((await pathExists(join(site, info, "top_level.txt"))) ? (await readFile(join(site, info, "top_level.txt"), "utf8")).split("\n") : []).map((t) => t.trim()).filter((t) => /^[A-Za-z0-9_]+$/.test(t));
		return { entry, python, bin, version: stem(info).slice(stem(info).lastIndexOf("-") + 1), roots: (tops.length > 0 ? tops : [dist.replace(/-/g, "_")]).map((t) => join(site, t)) };
	}
}

interface Built {
	/** The file the server starts (the JS bin, or the console script run by the venv's python). */
	entry: string;
	/** Python installs: the venv's interpreter. */
	python?: string;
	bin?: string;
	version?: string;
	/** Directories of the package's own code, for the env scan. */
	roots: string[];
}

/** Check that `entry` resolves inside `rootDir` (including through symlinks) and is a regular file. */
async function verifyEntry(rootDir: string, entry: string, what: string, missingMessage: string): Promise<string> {
	if (entry !== rootDir && !entry.startsWith(rootDir + sep)) throw new InstallError(`${what} points outside the package`);
	let linkStat;
	try {
		linkStat = await lstat(entry);
	} catch {
		throw new InstallError(missingMessage);
	}
	if (linkStat.isSymbolicLink()) {
		const target = resolve(dirname(entry), await readlink(entry));
		if (target !== rootDir && !target.startsWith(rootDir + sep)) throw new InstallError(`${what} points outside the package`);
	}
	let realRoot: string;
	let realEntry: string;
	try {
		realRoot = await realpath(rootDir);
		realEntry = await realpath(entry);
	} catch {
		throw new InstallError(`${what} is a broken symbolic link`);
	}
	if (realEntry !== realRoot && !realEntry.startsWith(realRoot + sep)) throw new InstallError(`${what} points outside the package`);
	if (!(await stat(realEntry)).isFile()) throw new InstallError(`${what} is not a regular file`);
	return join(rootDir, relative(realRoot, realEntry));
}

async function buildNpm(pkgDir: string, wanted: string | undefined): Promise<Built> {
	const manifest = await readJson(join(pkgDir, "package.json"));
	if (manifest === undefined) throw new InstallError("the package has no package.json");
	const declared = manifest.bin;
	const unscoped = typeof manifest.name === "string" ? manifest.name.replace(/^@[^/]+\//, "") : "";
	const rawBins: Record<string, unknown> =
		typeof declared === "string" ? { [unscoped]: declared } : typeof declared === "object" && declared !== null && !Array.isArray(declared) ? (declared as Record<string, unknown>) : {};
	const bins: Record<string, string> = {};
	for (const [k, v] of Object.entries(rawBins)) {
		if (typeof v === "string" && k !== "" && k !== "." && k !== "..") bins[k] = v;
	}
	const bin = pickExecutable(Object.keys(bins), wanted, unscoped);
	const entry = await verifyEntry(pkgDir, resolve(pkgDir, bins[bin]!), `the package's bin ${bin}`, `the package's bin ${bin} is not in the package (it may need a build step; install scripts are not run)`);
	return { entry, bin, ...(typeof manifest.version === "string" ? { version: manifest.version } : {}), roots: [pkgDir] };
}

/** Choose the executable: the named one, the only one, or the one named like the package. */
function pickExecutable(names: readonly string[], wanted: string | undefined, packageName: string): string {
	if (names.length === 0) throw new InstallError("the package provides no executable (bin / console script)");
	if (wanted !== undefined) {
		if (!names.includes(wanted)) throw new InstallError(`the package has no executable "${wanted}" (it has: ${names.join(", ")})`);
		return wanted;
	}
	if (names.length === 1) return names[0]!;
	const normalizedPkg = packageName.toLowerCase().replace(/[-_.]+/g, "-");
	const same = names.find((n) => n.toLowerCase().replace(/[-_.]+/g, "-") === normalizedPkg);
	if (same !== undefined) return same;
	throw new InstallError(`the package has several executables (${names.join(", ")}): name the one to start`);
}

async function consoleScripts(file: string): Promise<string[]> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch {
		return []; // no entry points: reported as "no executable"
	}
	const body = /^\[console_scripts\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1] ?? "";
	return body
		.split("\n")
		.map((line) => /^\s*([A-Za-z0-9._-]+)\s*=/.exec(line)?.[1])
		.filter((n): n is string => n !== undefined && n !== "." && n !== "..");
}
