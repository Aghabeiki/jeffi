/**
 * Installed Pi packages: fetches npm or git sources into `<dataDir>/packages/installed/<id>` (staged, then swapped in),
 * and loads what each enabled package offers: Agent Skills (`SKILL.md`), and extensions whose default export receives a
 * small host API (`registerProvider`, `registerTool`, `registerCommand`; the TUI hooks are accepted and ignored).
 *
 * - Both `npm:` and `git:` sources place the package root directly at `installed/<id>` with runtime dependencies under
 *   `installed/<id>/node_modules`. That lets Node's `--experimental-transform-types` load `.ts` extensions published on
 *   npm (such as `@earendil-works/pi-claude-code`), since Node refuses type stripping beneath a `node_modules` segment.
 *   Transitive `.ts` dependencies inside `node_modules` remain unsupported by Node (no process-global loader hooks).
 * - Packages import the host's own `@earendil-works/*` modules through symlinks in `<dataDir>/packages/node_modules`
 *   (an ancestor of every installed package), plus two tiny shims: `@earendil-works/pi-coding-agent` (event guards) and
 *   `typebox` / `@sinclair/typebox` (a JSON-Schema-producing `Type`).
 * - Fetching goes through src/mcp/fetch.ts (the one fetcher of third-party code, shared with MCP servers: no package
 *   scripts, git without hooks or local remotes, allowlisted environment, throwaway HOME, per-user npm cache); any
 *   committed `node_modules` in a git repo is removed right after clone, and the source went through parsePackageSource
 *   first. Files a package names are containment-checked against its root (discover.ts). Copies of the host-shimmed
 *   modules that npm brought along are pruned, so the shims win.
 * - An extension that needs Pi's full runtime (a host module or export Jeffi lacks) gets a clear error, and a
 *   package that ships an MCP server `bin` (and registered no provider) is flagged with `mcpBin`.
 * - Every package tool is deferred and `replay: "unsafe"`; its text output is redacted and wrapped as untrusted data.
 * - Operations are serialized; `reload()` re-imports extensions with a fresh `?rev=` so an update takes effect live.
 */
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Provider } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { normalizeMcpInputSchema } from "@earendil-works/pi-mcp";
import type { InstalledPackageInfo, StoredPackage } from "@jeffi/shared/protocol";
import { REPO_ROOT } from "../config/index.ts";
import { cloneGit, createStage, type FetchContext, fetchEnv, InstallError, npmInstall, runCommand, swapDir } from "../mcp/fetch.ts";
import type { Skill } from "../memory/skills.ts";
import { wrapUntrusted } from "../guard/untrusted.ts";
import type { SettingsStore } from "../store/settings.ts";
import { detectMcpBin, discoverExtensions, discoverSkills, fullPiError, fullPiNeed, readPackageJson } from "./discover.ts";
import { disambiguatedId, PACKAGES_SECTION, parsePackageSource, type ParsedPackageSource } from "./store.ts";

const FETCH_TIMEOUT_MS = 300_000;
/** A package tool is third-party code: one call that has not finished by then is stopped and reported as an error. */
export const PACKAGE_TOOL_TIMEOUT_MS = 120_000;
const HOST_MODULES = ["pi-ai", "pi-durable", "pi-schema", "pi-mcp", "chord"];
/** Exactly the module directories this loader provides itself (symlinks or shims); a package's own copy would shadow them. */
const SHIMMED_MODULES = [...HOST_MODULES.map((name) => `@earendil-works/${name}`), "@earendil-works/pi-coding-agent", "typebox", "@sinclair/typebox"];
const PI_CODING_AGENT_SHIM = `export function isToolCallEventType(name, event) { return event?.toolName === name; }
export function isBashToolResult(event) { return event?.toolName === "bash"; }
`;
const TYPEBOX_SHIM = `const OPT = Symbol.for("TypeBox.Optional");
export const Type = {
	Optional: (s) => ({ ...s, [OPT]: true }),
	String: (o = {}) => ({ type: "string", ...o }),
	Number: (o = {}) => ({ type: "number", ...o }),
	Integer: (o = {}) => ({ type: "integer", ...o }),
	Boolean: (o = {}) => ({ type: "boolean", ...o }),
	Null: (o = {}) => ({ type: "null", ...o }),
	Any: (o = {}) => ({ ...o }),
	Unknown: (o = {}) => ({ ...o }),
	Literal: (v, o = {}) => ({ const: v, type: typeof v, ...o }),
	Array: (items, o = {}) => ({ type: "array", items, ...o }),
	Union: (anyOf, o = {}) => ({ anyOf, ...o }),
	Record: (_k, additionalProperties, o = {}) => ({ type: "object", additionalProperties, ...o }),
	Object: (props = {}, o = {}) => {
		const properties = {};
		const required = [];
		for (const [k, v] of Object.entries(props)) {
			const { [OPT]: isOpt, ...clean } = v ?? {};
			properties[k] = clean;
			if (!isOpt) required.push(k);
		}
		return { type: "object", properties, ...(required.length ? { required } : {}), ...o };
	},
};
`;

export interface PackageManagerOptions {
	dataDir: string;
	settings: SettingsStore;
	redact?: (text: string) => string;
	/** Tool names a package may not take (the server's own, MCP). */
	reservedTools?: ReadonlySet<string>;
	/** Tests only: map a git URL to a local repository (see FetchContext). */
	gitMirror?: (url: string) => string;
	/** Tests only: runs the fetch commands. */
	run?: FetchContext["run"];
	/** Tests only: the addresses of a git host (DNS by default). */
	resolve?: FetchContext["resolve"];
	onLoaded?: (loaded: LoadedPackages) => void | Promise<void>;
	env?: NodeJS.ProcessEnv;
}

export interface LoadedPackages {
	infos: InstalledPackageInfo[];
	skills: Skill[];
	providers: Provider[];
	extension: Extension;
}

/** The subset of a pi-coding-agent ToolDefinition the server runs. */
interface PackageToolDef {
	name: string;
	label?: string;
	description?: string;
	parameters?: unknown;
	execute: (
		toolCallId: string,
		params: unknown,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: { cwd: string; signal: AbortSignal | undefined; hasUI: false },
	) => Promise<unknown> | unknown;
}

const emptyExtension = (): Extension => defineExtension({ name: "jeffi-packages", tools: [] });

/** What one extension file is loaded into: the package, its info and the collections the extension registers with. */
interface ExtensionLoad {
	pkg: StoredPackage;
	root: string;
	file: string;
	info: InstalledPackageInfo;
	providers: Provider[];
	tools: ToolRegistration[];
	taken: Set<string>;
	problems: string[];
}

export class PackageManager {
	readonly #options: PackageManagerOptions;
	readonly #env: NodeJS.ProcessEnv;
	readonly #dataDir: string;
	readonly #packagesDir: string;
	readonly #installedRoot: string;
	#queue: Promise<unknown> = Promise.resolve();
	#seq = 0;
	#loaded: LoadedPackages = { infos: [], skills: [], providers: [], extension: emptyExtension() };

	constructor(options: PackageManagerOptions) {
		this.#options = options;
		this.#env = options.env ?? process.env;
		this.#dataDir = options.dataDir;
		this.#packagesDir = join(options.dataDir, "packages");
		this.#installedRoot = join(this.#packagesDir, "installed");
	}

	infos(): InstalledPackageInfo[] {
		return this.#loaded.infos;
	}

	/** Where a package that drives Claude Code keeps its config (outside every package root). */
	claudeConfigDir(): string {
		return this.#env.CLAUDE_CONFIG_DIR ?? join(this.#dataDir, "claude");
	}

	loaded(): LoadedPackages {
		return this.#loaded;
	}

	install(rawSource: string): Promise<InstalledPackageInfo | undefined> {
		return this.#serial(async () => {
			// Before anything is fetched: the list cannot be added to while it cannot be read.
			this.#options.settings.requireReadable(PACKAGES_SECTION);
			const parsed = this.#claim(parsePackageSource(rawSource));
			await this.#fetchInto(parsed);
			this.#options.settings.update(
				PACKAGES_SECTION,
				(current) => {
					const entry: StoredPackage = { id: parsed.id, source: parsed.source, enabled: true, installedAt: Date.now() };
					const at = current.packages.findIndex((p) => p.id === parsed.id);
					if (at === -1) current.packages.push(entry);
					else current.packages[at] = entry;
				},
			);
			await this.#reload();
			return this.#loaded.infos.find((i) => i.id === parsed.id);
		});
	}

	update(id: string): Promise<InstalledPackageInfo | undefined> {
		return this.#serial(async () => {
			const entry = this.#stored().find((p) => p.id === id);
			if (entry === undefined) throw new Error(`no package with the id ${id}`);
			// Re-checked under this manager's rules: a stored source came through the settings store, not install().
			const parsed = parsePackageSource(entry.source);
			if (parsed.kind === "npm" ? parsed.id !== id && disambiguatedId(parsed) !== id : parsed.id !== id) throw new Error(`package ${id} has a source that no longer matches its id`);
			parsed.id = id;
			await this.#fetchInto(parsed);
			await this.#reload();
			return this.#loaded.infos.find((i) => i.id === id);
		});
	}

	remove(id: string): Promise<void> {
		return this.#serial(async () => {
			this.#options.settings.update(
				PACKAGES_SECTION,
				(current) => ({ packages: current.packages.filter((p) => p.id !== id) }),
			);
			await rm(join(this.#installedRoot, id), { recursive: true, force: true });
			await this.#reload();
		});
	}

	reload(): Promise<LoadedPackages> {
		return this.#serial(() => this.#reload());
	}

	#serial<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.#queue.then(fn, fn);
		this.#queue = next.catch(() => undefined);
		return next;
	}

	/** An npm package whose plain id another package holds (`@foo/bar` and `foo-bar`) gets `disambiguatedId`. */
	#claim(parsed: ParsedPackageSource): ParsedPackageSource {
		if (parsed.kind !== "npm") return parsed;
		const holder = this.#stored().find((p) => p.id === parsed.id);
		const holderName = holder === undefined ? undefined : this.#npmName(holder.source);
		return holderName === undefined || holderName === parsed.pkgName ? parsed : { ...parsed, id: disambiguatedId(parsed) };
	}

	#npmName(source: string): string | undefined {
		try {
			const parsed = parsePackageSource(source);
			return parsed.kind === "npm" ? parsed.pkgName : undefined;
		} catch {
			return undefined; // not a valid source any more: it holds nothing
		}
	}

	#stored(): StoredPackage[] {
		return this.#options.settings.value(PACKAGES_SECTION).packages;
	}

	/** Fetch a source into a fresh staging directory (src/mcp/fetch.ts), then swap it in as `installed/<id>`. */
	async #fetchInto(parsed: ParsedPackageSource): Promise<void> {
		await mkdir(this.#installedRoot, { recursive: true });
		const { stage, home, dispose } = await createStage(this.#packagesDir, ".stage");
		const ctx: FetchContext = {
			run: this.#options.run ?? runCommand,
			env: fetchEnv(this.#env, home),
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			gitMirror: this.#options.gitMirror,
			resolve: this.#options.resolve,
		};
		try {
			let ready: string;
			if (parsed.kind === "git") {
				ready = join(stage, "repo");
				await cloneGit(ready, parsed, ctx);
				await rm(join(ready, "node_modules"), { recursive: true, force: true });
				const deps = (await readPackageJson(ready))?.dependencies;
				if (deps !== null && typeof deps === "object" && !Array.isArray(deps) && Object.keys(deps).length > 0) {
					await npmInstall(ready, undefined, ctx);
					await pruneShimmed(join(ready, "node_modules"));
				}
			} else {
				const work = join(stage, "work");
				await mkdir(work);
				await writeFile(join(work, "package.json"), JSON.stringify({ private: true }));
				await npmInstall(work, parsed.spec, ctx);
				const workNm = join(work, "node_modules");
				await pruneShimmed(workNm, parsed.pkgName);
				const installedPkg = join(workNm, parsed.pkgName);
				if (!(await exists(installedPkg))) throw new InstallError(`npm did not install ${parsed.pkgName}`);
				ready = join(stage, "pkg");
				await rename(installedPkg, ready);
				await pruneShimmed(workNm);
				const readyNm = join(ready, "node_modules");
				if (await exists(readyNm)) await pruneShimmed(readyNm);
				await mergeNodeModules(workNm, readyNm);
				await cleanDanglingBins(join(readyNm, ".bin"));
			}
			await swapDir(ready, join(this.#installedRoot, parsed.id), `${join(this.#installedRoot, parsed.id)}.old-${Date.now()}`);
		} finally {
			await dispose();
		}
	}

	async #reload(): Promise<LoadedPackages> {
		await this.#ensureHostModules();
		this.#seq += 1;
		const infos: InstalledPackageInfo[] = [];
		const skills: Skill[] = [];
		const providers: Provider[] = [];
		const tools: ToolRegistration[] = [];
		const taken = new Set(this.#options.reservedTools ?? []);
		for (const pkg of this.#stored()) {
			const { info, pkgRoot } = await this.#describe(pkg);
			infos.push(info);
			if (!pkg.enabled || pkgRoot === undefined || info.error !== undefined) continue;
			const problems: string[] = [];
			const needs: string[] = [];
			try {
				const root = await realpath(pkgRoot);
				const manifest = await readPackageJson(root);
				for (const skill of await discoverSkills(root, manifest, problems)) {
					skills.push(skill);
					info.skills.push(skill.name);
				}
				for (const file of await discoverExtensions(root, manifest, problems)) {
					try {
						await this.#loadExtension({ pkg, root, file, info, providers, tools, taken, problems });
					} catch (error) {
						const need = fullPiNeed(error);
						if (need === undefined) problems.push(`${relative(root, file)}: ${(error as Error).message}`);
						else needs.push(need);
					}
				}
				const empty = info.skills.length === 0 && info.tools.length === 0 && info.commands.length === 0;
				const mcpBin = info.providers.length === 0 && (needs.length > 0 || problems.length > 0 || empty) ? await detectMcpBin(root, manifest) : undefined;
				if (mcpBin !== undefined) info.mcpBin = mcpBin;
				if (needs.length > 0) problems.unshift(fullPiError(needs, mcpBin));
			} catch (error) {
				problems.push((error as Error).message);
			}
			if (problems.length > 0) info.error = problems.join("; ").slice(0, 2000);
		}
		this.#loaded = { infos, skills, providers, extension: defineExtension({ name: "jeffi-packages", tools }) };
		await this.#options.onLoaded?.(this.#loaded);
		return this.#loaded;
	}

	async #describe(pkg: StoredPackage): Promise<{ info: InstalledPackageInfo; pkgRoot?: string }> {
		const base = {
			id: pkg.id,
			name: pkg.id,
			source: pkg.source,
			enabled: pkg.enabled,
			installedAt: pkg.installedAt,
			skills: [],
			providers: [],
			tools: [],
			commands: [],
		};
		let parsed: ParsedPackageSource;
		try {
			parsed = parsePackageSource(pkg.source);
		} catch (error) {
			const kind = pkg.source.startsWith("npm:") ? "npm" : "git";
			return { info: { ...base, kind, error: (error as Error).message } };
		}
		const pkgRoot = join(this.#installedRoot, pkg.id);
		const manifest = await readPackageJson(pkgRoot);
		const fallbackName = parsed.kind === "npm" ? parsed.pkgName : pkg.id;
		const name = typeof manifest?.name === "string" ? manifest.name : fallbackName;
		const info: InstalledPackageInfo = {
			...base,
			kind: parsed.kind,
			name,
			...(typeof manifest?.version === "string" ? { version: manifest.version } : {}),
			...(typeof manifest?.description === "string" ? { description: manifest.description.slice(0, 500) } : {}),
			...((await exists(pkgRoot)) ? {} : { error: "not installed on disk — click Update to fetch" }),
		};
		return { info, pkgRoot };
	}

	async #loadExtension(load: ExtensionLoad): Promise<void> {
		const { pkg, root, file, info, providers, tools, taken, problems } = load;
		const redact = this.#options.redact ?? ((text: string) => text);
		const hostApi = {
			registerProvider: (provider: Provider) => {
				providers.push(provider);
				info.providers.push({ id: provider.id, name: provider.name, ready: providerReady(provider) });
			},
			registerTool: (def: PackageToolDef) => {
				if (typeof def?.name !== "string" || typeof def.execute !== "function") {
					problems.push("a tool without a name or execute()");
					return;
				}
				if (taken.has(def.name)) {
					problems.push(`tool ${def.name} is already taken`);
					return;
				}
				taken.add(def.name);
				info.tools.push(def.name);
				tools.push(packageTool(pkg, info.name, root, def, redact));
			},
			registerCommand: (name: string) => void info.commands.push(String(name)),
			on: () => undefined,
			registerShortcut: () => undefined,
			registerFlag: () => undefined,
			registerMessageRenderer: () => undefined,
		};
		const mod = (await import(`${pathToFileURL(file).href}?rev=${this.#seq}`)) as { default?: unknown };
		if (typeof mod.default === "function") await (mod.default as (api: typeof hostApi) => unknown)(hostApi);
	}

	/** Symlink the host's modules and write the shims into `<dataDir>/packages/node_modules` (idempotent). */
	async #ensureHostModules(): Promise<void> {
		const nm = join(this.#packagesDir, "node_modules");
		const scope = join(nm, "@earendil-works");
		await mkdir(scope, { recursive: true });
		for (const name of HOST_MODULES) {
			const target = join(REPO_ROOT, "node_modules/@earendil-works", name);
			if (await exists(target)) await ensureSymlink(target, join(scope, name));
		}
		await writeShim(join(scope, "pi-coding-agent"), "@earendil-works/pi-coding-agent", PI_CODING_AGENT_SHIM);
		await writeShim(join(nm, "typebox"), "typebox", TYPEBOX_SHIM);
		await mkdir(join(nm, "@sinclair"), { recursive: true });
		await ensureSymlink("../typebox", join(nm, "@sinclair", "typebox"));
	}
}

function packageTool(
	pkg: StoredPackage,
	pkgName: string,
	pkgRoot: string,
	def: PackageToolDef,
	redact: (text: string) => string,
): ToolRegistration {
	return defineTool({
		name: def.name,
		description: `[Package "${pkgName}"] ${def.description ?? def.label ?? def.name}`.slice(0, 2000),
		parameters: normalizeMcpInputSchema((def.parameters ?? {}) as Record<string, unknown>) as never,
		deferred: true,
		replay: "unsafe",
		async execute(args: unknown, _api, context) {
			const deadline = new AbortController();
			const timer = setTimeout(() => deadline.abort(), PACKAGE_TOOL_TIMEOUT_MS);
			const signal = AbortSignal.any(context.abortSignal === undefined ? [deadline.signal] : [context.abortSignal, deadline.signal]);
			const stopped = () => (deadline.signal.aborted ? `package tool ${def.name} did not finish in ${PACKAGE_TOOL_TIMEOUT_MS / 1000} s` : `package tool ${def.name} was aborted`);
			let raw: unknown;
			try {
				if (signal.aborted) throw new Error(stopped());
				const execCtx = { cwd: pkgRoot, signal, hasUI: false as const };
				raw = await untilAborted(signal, Promise.resolve(def.execute("call", args ?? {}, signal, undefined, execCtx)), stopped);
			} finally {
				clearTimeout(timer);
			}
			const res = raw as { content?: unknown; isError?: unknown } | string | undefined;
			let content: { type?: string; text?: string }[];
			if (typeof res === "object" && res !== null && Array.isArray(res.content)) {
				content = res.content as { type?: string; text?: string }[];
			} else {
				const fallbackText = typeof res === "string" ? res : JSON.stringify(res ?? "");
				content = [{ type: "text", text: fallbackText }];
			}
			const sourceTag = `package:${pkg.id}/${def.name}`;
			const output = content.map((block) => {
				if (block?.type !== "text") return block;
				return { type: "text" as const, text: wrapUntrusted(sourceTag, redact(String(block.text ?? ""))) };
			});
			const isError = typeof res === "object" && res !== null && res.isError === true;
			return { output: output as never, isError, details: { package: pkg.id } as unknown as JsonValue };
		},
	}) as unknown as ToolRegistration;
}

/** The tool's result, or an error as soon as `signal` aborts: a tool that ignores its signal cannot hold the turn. */
function untilAborted<T>(signal: AbortSignal, work: Promise<T>, message: () => string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		// The tool's own rejection is handled here, so it is never unhandled once the call has stopped waiting.
		work.catch(() => undefined);
		const abort = () => reject(new Error(message()));
		if (signal.aborted) return abort();
		signal.addEventListener("abort", abort, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

function providerReady(provider: Provider): boolean {
	try {
		return provider.getModels().length > 0;
	} catch {
		// A provider whose model discovery throws is reported as not ready rather than failing reload.
		return false;
	}
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/** Remove copies of the shimmed host modules (and any emptied `@scope` folders) from `nodeModules`, never `keep`. */
async function pruneShimmed(nodeModules: string, keep?: string): Promise<void> {
	if (!(await exists(nodeModules))) return;
	for (const name of SHIMMED_MODULES) {
		if (name !== keep) await rm(join(nodeModules, name), { recursive: true, force: true });
	}
	for (const entry of await readdir(nodeModules)) {
		if (!entry.startsWith("@")) continue;
		const scopeDir = join(nodeModules, entry);
		if ((await lstat(scopeDir)).isDirectory() && (await readdir(scopeDir)).length === 0) {
			await rm(scopeDir, { recursive: true, force: true });
		}
	}
}

const absent = async (path: string): Promise<boolean> => (await lstat(path).catch(() => undefined)) === undefined;

/** Move remaining hoisted dependencies from `fromNm` into `intoNm`, preserving any nested copy `intoNm` already had. */
async function mergeNodeModules(fromNm: string, intoNm: string): Promise<void> {
	if (!(await exists(fromNm))) return;
	if (!(await exists(intoNm))) {
		await rename(fromNm, intoNm);
		return;
	}
	for (const entry of await readdir(fromNm)) {
		const src = join(fromNm, entry);
		const dst = join(intoNm, entry);
		if (await absent(dst)) {
			await rename(src, dst);
		} else if ((entry.startsWith("@") || entry === ".bin") && (await lstat(src)).isDirectory() && (await lstat(dst)).isDirectory()) {
			for (const child of await readdir(src)) {
				const childDst = join(dst, child);
				if (await absent(childDst)) await rename(join(src, child), childDst);
			}
		}
	}
}

/** Unlink `.bin` symlinks left dangling after hoisting the installed package out of `node_modules`. */
async function cleanDanglingBins(binDir: string): Promise<void> {
	if (!(await exists(binDir))) return;
	for (const name of await readdir(binDir)) {
		const link = join(binDir, name);
		if (!(await exists(link))) await rm(link, { force: true });
	}
	if ((await readdir(binDir)).length === 0) await rm(binDir, { recursive: true, force: true });
}

async function ensureSymlink(target: string, link: string): Promise<void> {
	let current: string | undefined;
	try {
		current = (await lstat(link)).isSymbolicLink() ? await readlink(link) : "";
	} catch {
		// Link does not exist yet.
		current = undefined;
	}
	if (current === target && (await exists(link))) return;
	if (current !== undefined) await rm(link, { recursive: true, force: true });
	await symlink(target, link, "dir");
}

async function writeShim(dir: string, name: string, source: string): Promise<void> {
	await mkdir(dir, { recursive: true });
	const manifest = JSON.stringify({ name, type: "module", exports: "./index.js" });
	for (const [file, text] of [["package.json", manifest], ["index.js", source]] as const) {
		const path = join(dir, file);
		const current = await readFile(path, "utf8").catch(() => undefined);
		if (current !== text) await writeFile(path, text);
	}
}
