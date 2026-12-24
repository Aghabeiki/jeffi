/**
 * What an installed Pi package offers, found on disk: extension entry files, Agent Skills, and an MCP server `bin`.
 * Entries follow Pi's package spec (docs/packages.md): paths relative to the package root, a folder entry resolves to its
 * own `package.json` `pi.extensions`, its `index.{ts,mjs,js}`, or (at top level) one-level discovery of its contents;
 * patterns accept globs and `!exclude` (`[]` means none). Every returned file is a real path inside the package root;
 * escaping symlinks are reported and never walked or followed.
 */
import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { pathExists } from "../store/exists.ts";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { parseFrontMatter } from "../memory/frontmatter.ts";
import { SKILL_NAME, type Skill } from "../memory/skills.ts";

interface PackageJson {
	name?: unknown;
	version?: unknown;
	description?: unknown;
	dependencies?: unknown;
	bin?: unknown;
	pi?: { skills?: unknown; extensions?: unknown };
}

const EXTENSION_FILE = /\.(?:ts|js|mjs)$/;
const INDEX_FILES = ["index.ts", "index.mjs", "index.js"];
const GLOB_CHARS = /[*?[{]/;
const MAX_PATTERNS = 50;
const MAX_PATTERN_LENGTH = 200;
const MAX_WALK_DEPTH = 8;
const MAX_WALK_ENTRIES = 5000;
const MAX_MANIFEST_DEPTH = 3;
const MCP_BIN = /mcp/i;
/** Host modules Jeffi does not ship in full (unlike `pi-ai`, where only the legacy TypeBox `Type` export is gone). */
const PI_HOST_MODULE = String.raw`@(?:earendil-works|mariozechner)\/pi-(?:coding-agent|tui|agent-core)`;
const MISSING_MODULE = new RegExp(String.raw`Cannot find (?:package|module) '(${PI_HOST_MODULE})(?:\/[^']*)?'`);
const MISSING_SUBPATH = new RegExp(
	String.raw`Package subpath '\.\/([^']+)' is not defined by "exports" in [^\n]*?(${PI_HOST_MODULE})\/package\.json`,
);
const MISSING_EXPORT = new RegExp(String.raw`The requested module '(${PI_HOST_MODULE})' does not provide an export named '([^']+)'`);
const LEGACY_PI_AI_TYPE = /The requested module '(@(?:earendil-works|mariozechner)\/pi-ai)' does not provide an export named '(Type)'/;

/** `lstat` that answers undefined for a missing path (and for one under a file). */
const lstatOpt = (path: string) => lstat(path).catch(() => undefined);

export async function readPackageJson(dir: string): Promise<PackageJson | undefined> {
	const file = join(dir, "package.json");
	if (!(await pathExists(file))) return undefined;
	try {
		const raw = JSON.parse(await readFile(file, "utf8")) as unknown;
		if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) return raw as PackageJson;
		return undefined;
	} catch {
		// Malformed package.json is treated as absent so reload stays resilient.
		return undefined;
	}
}

type PathCheck = { kind: "ok"; real: string } | { kind: "outside" } | { kind: "missing" };

/** Classify `path` against `root` (already a real path): inside `root`, escaping `root`, or missing inside `root`. */
async function inspectPath(root: string, path: string): Promise<PathCheck> {
	const relLex = relative(root, path);
	if (relLex === ".." || relLex.startsWith(`..${sep}`)) return { kind: "outside" };
	if (await pathExists(path)) {
		const real = await realpath(path);
		if (real === root || real.startsWith(root + sep)) return { kind: "ok", real };
		return { kind: "outside" };
	}
	let probe = path;
	const lst = await lstatOpt(path);
	if (lst?.isSymbolicLink() === true) {
		probe = resolve(dirname(path), await readlink(path));
		const relTarget = relative(root, probe);
		if (relTarget === ".." || relTarget.startsWith(`..${sep}`)) return { kind: "outside" };
	}
	let ancestor = dirname(probe);
	while (ancestor !== root && ancestor !== dirname(ancestor)) {
		if (await pathExists(ancestor)) {
			const realAncestor = await realpath(ancestor);
			if (realAncestor !== root && !realAncestor.startsWith(root + sep)) return { kind: "outside" };
			break;
		}
		ancestor = dirname(ancestor);
	}
	return { kind: "missing" };
}

function stringList(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

const toPosix = (path: string): string => path.split(sep).join("/");

interface ExcludeGuard {
	base: string;
	excludes: string[];
}

/** Whether `targetPath` (or any ancestor folder / basename when an exclude has no `/`) matches any `guards`. */
function isExcluded(targetPath: string, guards: readonly ExcludeGuard[]): boolean {
	for (const { base, excludes } of guards) {
		if (excludes.length === 0) continue;
		const rel = toPosix(relative(base, targetPath));
		if (rel === "" || rel === "." || rel === ".." || rel.startsWith("../")) continue;
		const parts = rel.split("/");
		for (let i = 0; i < parts.length; i++) {
			const prefix = parts.slice(0, i + 1).join("/");
			const segment = parts[i]!;
			for (const ex of excludes) {
				if (posix.matchesGlob(prefix, ex)) return true;
				if (!ex.includes("/") && posix.matchesGlob(segment, ex)) return true;
			}
		}
	}
	return false;
}

type ExpandedStep =
	| { kind: "match"; path: string; real: string; isGlob: boolean }
	| { kind: "problem"; message: string };

interface ExpandInput {
	root: string;
	base: string;
	patterns: readonly string[];
	labels: { item: string; pattern: string };
	strict: boolean;
	guards: readonly ExcludeGuard[];
	problems: string[];
}

/** Shared pattern expansion for extensions and skills: validates patterns, walks contained prefixes, checks containment. */
async function expandPatterns(input: ExpandInput): Promise<{ steps: ExpandedStep[]; guard: ExcludeGuard }> {
	const { root, base, patterns: rawPatterns, labels, strict, guards, problems } = input;
	const includes: string[] = [];
	const excludes: string[] = [];
	for (const raw of rawPatterns.slice(0, MAX_PATTERNS)) {
		if (raw.length > MAX_PATTERN_LENGTH) {
			problems.push(`${labels.pattern} pattern is longer than ${MAX_PATTERN_LENGTH} characters`);
			continue;
		}
		const isExclude = raw.startsWith("!");
		const trimmed = (isExclude ? raw.slice(1) : raw).replace(/\/+$/, "");
		let cleaned = trimmed;
		if (trimmed === "." || trimmed === "./") cleaned = ".";
		else if (trimmed.startsWith("./")) cleaned = trimmed.slice(2);
		let braces = 0;
		let syntaxOk = cleaned !== "" && !cleaned.includes("\0");
		for (let i = 0; syntaxOk && i < cleaned.length; i++) {
			const ch = cleaned[i]!;
			if (ch === "\\") i += 1;
			else if (ch === "[") {
				const close = cleaned.indexOf("]", i + 2);
				if (close === -1) syntaxOk = false;
				else i = close;
			} else if (ch === "{") braces += 1;
			else if (ch === "}") {
				if (braces === 0) syntaxOk = false;
				else braces -= 1;
			}
		}
		if (syntaxOk && braces === 0) {
			try {
				posix.matchesGlob("", cleaned);
			} catch {
				// Unparseable pattern syntax becomes a problem entry instead of aborting discovery.
				syntaxOk = false;
			}
		} else {
			syntaxOk = false;
		}
		if (!syntaxOk) {
			problems.push(`${labels.pattern} pattern "${raw}" is invalid`);
			continue;
		}
		if (isExclude) excludes.push(cleaned);
		else includes.push(cleaned);
	}
	const guard: ExcludeGuard = { base, excludes };
	const allGuards = [...guards, guard];
	const steps: ExpandedStep[] = [];
	for (const pattern of includes) {
		const isGlob = GLOB_CHARS.test(pattern);
		const candidates: string[] = [];
		if (!isGlob) {
			candidates.push(resolve(base, pattern));
		} else {
			const segments = pattern.split("/");
			const firstGlob = segments.findIndex((s) => GLOB_CHARS.test(s));
			const fixed = firstGlob === -1 ? segments : segments.slice(0, firstGlob);
			const start = resolve(base, ...fixed);
			const startCheck = await inspectPath(root, start);
			if (startCheck.kind === "ok" && (await stat(startCheck.real)).isDirectory()) {
				const sortEntries = async (dir: string): Promise<Dirent[]> =>
					(await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
				const stack: { dir: string; depth: number; entries: Dirent[]; index: number }[] = [
					{ dir: start, depth: 0, entries: await sortEntries(start), index: 0 },
				];
				let seen = 0;
				while (stack.length > 0) {
					const frame = stack[stack.length - 1]!;
					if (frame.index >= frame.entries.length) {
						stack.pop();
						continue;
					}
					const entry = frame.entries[frame.index++]!;
					if (entry.name.startsWith(".") || entry.name === "node_modules" || ++seen > MAX_WALK_ENTRIES) continue;
					const entryPath = join(frame.dir, entry.name);
					if (posix.matchesGlob(toPosix(relative(base, entryPath)), pattern)) candidates.push(entryPath);
					if (entry.isDirectory() && frame.depth < MAX_WALK_DEPTH && (await pathExists(entryPath))) {
						stack.push({ dir: entryPath, depth: frame.depth + 1, entries: await sortEntries(entryPath), index: 0 });
					}
				}
			}
		}
		for (const candidate of candidates) {
			if (isExcluded(candidate, allGuards)) continue;
			const rel = toPosix(relative(root, candidate));
			const check = await inspectPath(root, candidate);
			if (check.kind === "outside") {
				steps.push({ kind: "problem", message: `${labels.item} ${rel} is outside the package` });
			} else if (check.kind === "missing") {
				if (strict && !isGlob) steps.push({ kind: "problem", message: `${labels.item} ${rel} is missing` });
			} else {
				steps.push({ kind: "match", path: candidate, real: check.real, isGlob });
			}
		}
	}
	return { steps, guard };
}

type DirUnit = { kind: "manifest"; patterns: string[] } | { kind: "index"; file?: string } | { kind: "none" };

/** Check whether an extension folder directly declares `package.json` `pi.extensions` or `index.{ts,mjs,js}`. */
async function inspectExtensionDir(root: string, dir: string, problems: string[]): Promise<DirUnit> {
	const nestedRaw = (await readPackageJson(dir))?.pi?.extensions;
	if (Array.isArray(nestedRaw)) return { kind: "manifest", patterns: stringList(nestedRaw) };
	for (const name of INDEX_FILES) {
		const indexPath = join(dir, name);
		if ((await lstatOpt(indexPath)) === undefined) continue;
		const rel = toPosix(relative(root, indexPath));
		const check = await inspectPath(root, indexPath);
		if (check.kind === "outside") {
			problems.push(`extension ${rel} is outside the package`);
			return { kind: "index" };
		}
		if (check.kind === "missing") {
			problems.push(`extension ${rel} is missing`);
			return { kind: "index" };
		}
		if ((await stat(check.real)).isFile()) return { kind: "index", file: check.real };
	}
	return { kind: "none" };
}

type ExtensionWork =
	| { kind: "patterns"; base: string; patterns: string[]; strict: boolean; depth: number; guards: ExcludeGuard[] }
	| { kind: "file"; path: string; real: string; guards: ExcludeGuard[] }
	| { kind: "problem"; message: string };

/** Real paths of the extension files of a package: `pi.extensions` (folders, globs, `!exclude`, `[]`), else `extensions/`. */
export async function discoverExtensions(root: string, manifest: PackageJson | undefined, problems: string[]): Promise<string[]> {
	const hasDeclared = Array.isArray(manifest?.pi?.extensions);
	let initialPatterns: string[];
	if (hasDeclared) {
		initialPatterns = stringList(manifest?.pi?.extensions);
		if (initialPatterns.length === 0) return [];
	} else {
		if ((await lstatOpt(join(root, "extensions"))) === undefined) return [];
		initialPatterns = ["extensions"];
	}
	const stack: ExtensionWork[] = [{ kind: "patterns", base: root, patterns: initialPatterns, strict: hasDeclared, depth: 0, guards: [] }];
	const files: string[] = [];
	while (stack.length > 0) {
		const work = stack.pop()!;
		if (work.kind === "problem") {
			problems.push(work.message);
			continue;
		}
		if (work.kind === "file") {
			if (!isExcluded(work.path, work.guards) && !isExcluded(work.real, work.guards)) files.push(work.real);
			continue;
		}
		const { steps, guard } = await expandPatterns({ root, base: work.base, patterns: work.patterns, labels: { item: "extension", pattern: "extension" }, strict: work.strict, guards: work.guards, problems });
		const nextGuards = [...work.guards, guard];
		const produced: ExtensionWork[] = [];
		for (const step of steps) {
			if (step.kind === "problem") {
				produced.push(step);
				continue;
			}
			const match = step;
			const rel = toPosix(relative(root, match.path));
			if (!(await stat(match.real)).isDirectory()) {
				if (EXTENSION_FILE.test(match.real) && !match.real.endsWith(".d.ts")) {
					produced.push({ kind: "file", path: match.path, real: match.real, guards: nextGuards });
				} else if (work.strict && !match.isGlob) {
					produced.push({ kind: "problem", message: `extension ${rel} is not a .ts, .js or .mjs file` });
				}
				continue;
			}
			const unitProblems: string[] = [];
			const unit = await inspectExtensionDir(root, match.real, unitProblems);
			for (const msg of unitProblems) produced.push({ kind: "problem", message: msg });
			if (unit.kind === "manifest") {
				if (work.depth < MAX_MANIFEST_DEPTH && unit.patterns.length > 0) {
					produced.push({ kind: "patterns", base: match.real, patterns: unit.patterns, strict: true, depth: work.depth + 1, guards: nextGuards });
				}
				continue;
			}
			if (unit.kind === "index") {
				if (unit.file !== undefined) produced.push({ kind: "file", path: unit.file, real: unit.file, guards: nextGuards });
				continue;
			}
			// Top-level folder entry without its own manifest or index.*: Pi 1-level discovery (`*.{ts,mjs,js}` and `*/index.*` or `*/package.json`).
			const beforeItems = produced.length;
			if (work.depth === 0 && !match.isGlob) {
				for (const name of (await readdir(match.real)).sort()) {
					if (name.startsWith(".") || name === "node_modules") continue;
					const childPath = join(match.real, name);
					if (isExcluded(childPath, nextGuards)) continue;
					const check = await inspectPath(root, childPath);
					if (check.kind === "outside") {
						produced.push({ kind: "problem", message: `extension ${toPosix(relative(root, childPath))} is outside the package` });
						continue;
					}
					if (check.kind === "missing") continue;
					const childStat = await stat(check.real);
					if (childStat.isFile()) {
						if (EXTENSION_FILE.test(name) && !name.endsWith(".d.ts")) {
							produced.push({ kind: "file", path: childPath, real: check.real, guards: nextGuards });
						}
					} else if (childStat.isDirectory()) {
						const subProblems: string[] = [];
						const subUnit = await inspectExtensionDir(root, check.real, subProblems);
						for (const msg of subProblems) produced.push({ kind: "problem", message: msg });
						if (subUnit.kind === "manifest" && work.depth + 1 < MAX_MANIFEST_DEPTH && subUnit.patterns.length > 0) {
							produced.push({
								kind: "patterns",
								base: check.real,
								patterns: subUnit.patterns,
								strict: true,
								depth: work.depth + 2,
								guards: nextGuards,
							});
						} else if (subUnit.kind === "index" && subUnit.file !== undefined) {
							produced.push({ kind: "file", path: subUnit.file, real: subUnit.file, guards: nextGuards });
						}
					}
				}
			}
			if (work.strict && !match.isGlob && produced.length === beforeItems) {
				produced.push({ kind: "problem", message: `extension folder ${rel} has no index.ts, index.mjs, index.js or pi.extensions` });
			}
		}
		for (let i = produced.length - 1; i >= 0; i--) stack.push(produced[i]!);
	}
	return [...new Set(files)];
}

/** Iteratively find `SKILL.md` leaves below `startDir`, checking containment at every hop. */
async function collectSkillFiles(root: string, startDir: string, guard: ExcludeGuard, problems: string[]): Promise<string[]> {
	const found: string[] = [];
	const stack: { dir: string; depth: number }[] = [{ dir: startDir, depth: 0 }];
	while (stack.length > 0) {
		const { dir, depth } = stack.pop()!;
		const ownSkill = join(dir, "SKILL.md");
		if ((await lstatOpt(ownSkill)) !== undefined) {
			if (isExcluded(ownSkill, [guard])) continue;
			const check = await inspectPath(root, ownSkill);
			if (check.kind === "outside") {
				problems.push(`skills path ${toPosix(relative(root, ownSkill))} is outside the package`);
			} else if (check.kind === "ok" && (await stat(check.real)).isFile() && basename(check.real) === "SKILL.md") {
				found.push(check.real);
			}
			continue;
		}
		if (depth >= MAX_WALK_DEPTH) continue;
		const subdirs: string[] = [];
		for (const name of (await readdir(dir)).sort()) {
			if (name.startsWith(".") || name === "node_modules") continue;
			const child = join(dir, name);
			if (isExcluded(child, [guard])) continue;
			const check = await inspectPath(root, child);
			if (check.kind === "outside") {
				problems.push(`skills path ${toPosix(relative(root, child))} is outside the package`);
			} else if (check.kind === "ok" && (await stat(check.real)).isDirectory()) {
				subdirs.push(child);
			}
		}
		for (let i = subdirs.length - 1; i >= 0; i--) stack.push({ dir: subdirs[i]!, depth: depth + 1 });
	}
	return found;
}

/** The skills of a package: `pi.skills` (folders, `SKILL.md` files, globs, `!exclude`, `[]`), else `skills/` + root `SKILL.md`. */
export async function discoverSkills(root: string, manifest: PackageJson | undefined, problems: string[]): Promise<Skill[]> {
	const hasDeclared = Array.isArray(manifest?.pi?.skills);
	let patterns: string[];
	if (hasDeclared) {
		patterns = stringList(manifest?.pi?.skills);
		if (patterns.length === 0) return [];
	} else {
		patterns = (await lstatOpt(join(root, "skills"))) !== undefined ? ["skills"] : [];
	}
	const { steps, guard } = await expandPatterns({ root, base: root, patterns, labels: { item: "skills path", pattern: "skills" }, strict: hasDeclared, guards: [], problems });
	const files: string[] = [];
	for (const step of steps) {
		if (step.kind === "problem") {
			problems.push(step.message);
			continue;
		}
		const st = await stat(step.real);
		if (st.isDirectory()) {
			files.push(...(await collectSkillFiles(root, step.path, guard, problems)));
		} else if (st.isFile() && basename(step.real) === "SKILL.md") {
			files.push(step.real);
		}
	}
	if (!hasDeclared) {
		const rootSkill = join(root, "SKILL.md");
		if ((await lstatOpt(rootSkill)) !== undefined) {
			const check = await inspectPath(root, rootSkill);
			if (check.kind === "outside") {
				problems.push("skills path SKILL.md is outside the package");
			} else if (check.kind === "ok" && (await stat(check.real)).isFile() && basename(check.real) === "SKILL.md") {
				files.push(check.real);
			}
		}
	}
	const skills = new Map<string, Skill>();
	for (const real of files) {
		if (basename(real) !== "SKILL.md") continue;
		const rel = toPosix(relative(root, real));
		try {
			const { data } = parseFrontMatter(await readFile(real, "utf8"));
			const name = typeof data.name === "string" ? data.name.trim() : "";
			const description = typeof data.description === "string" ? data.description.trim().replace(/\s+/g, " ") : "";
			if (!SKILL_NAME.test(name)) problems.push(`${rel}: name "${name}" must be lowercase letters, digits and dashes`);
			else if (description === "") problems.push(`${rel}: description is required`);
			else if (!skills.has(name)) skills.set(name, { name, description, source: "package", dir: dirname(real) });
		} catch (error) {
			problems.push(`${rel}: ${(error as Error).message}`);
		}
	}
	return [...skills.values()];
}

/** The `bin` of a package that looks like an MCP server (name or path matches `/mcp/i`) and is a real file inside the package. */
export async function detectMcpBin(root: string, manifest: PackageJson | undefined): Promise<string | undefined> {
	const bin = manifest?.bin;
	const entries: [string, string][] = [];
	if (typeof bin === "string") {
		const pkgName = typeof manifest?.name === "string" ? basename(manifest.name) : "";
		if (pkgName !== "") entries.push([pkgName, bin]);
	} else if (bin !== null && typeof bin === "object" && !Array.isArray(bin)) {
		for (const [name, target] of Object.entries(bin)) {
			if (typeof target === "string") entries.push([name, target]);
		}
	}
	entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	for (const [name, target] of entries) {
		if (name === "" || target === "") continue;
		if (!MCP_BIN.test(name) && !MCP_BIN.test(target)) continue;
		const check = await inspectPath(root, resolve(root, target));
		if (check.kind === "ok" && (await stat(check.real)).isFile()) return name;
	}
	return undefined;
}

/** What an extension that failed to import needed from Pi's full runtime (a host module or export Jeffi lacks), if so. */
export function fullPiNeed(error: unknown): string | undefined {
	const message = error instanceof Error ? error.message : String(error);
	const missing = MISSING_MODULE.exec(message);
	if (missing !== null) return `it needs ${missing[1]!}`;
	const subpath = MISSING_SUBPATH.exec(message);
	if (subpath !== null) return `it needs ${subpath[2]!}/${subpath[1]!}`;
	const absent = MISSING_EXPORT.exec(message) ?? LEGACY_PI_AI_TYPE.exec(message);
	if (absent !== null) return `it needs ${absent[2]!} from ${absent[1]!}`;
	return undefined;
}

/** The owner-facing error for an extension that needs Pi's full runtime. */
export function fullPiError(needs: string[], mcpBin: string | undefined): string {
	const detail = [...new Set(needs)].join("; ");
	const suffix = mcpBin === undefined ? "" : " — install it as an MCP server instead";
	return `This package needs the full Pi coding agent (${detail}); it can't run inside Jeffi${suffix}`;
}
