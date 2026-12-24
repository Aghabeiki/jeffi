/**
 * The architecture gate: a fast (< 500 ms) AST pass over production sources. `node scripts/quality-gate.ts [--tighten]`.
 * Rules are documented in architecture/principles.md; capabilities come from architecture/capabilities.ts.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { enableCompileCache } from "node:module";
import type TS from "typescript";
import type { CapabilitySpec } from "../architecture/capabilities.ts";

// typescript.js is 9 MB of JavaScript: the on-disk compile cache takes its load time from ~170 ms to ~40 ms.
enableCompileCache();
const { default: ts } = await import("typescript");
const { CAPABILITIES } = await import("../architecture/capabilities.ts");

export interface Violation {
	rule: string;
	file: string;
	line: number;
	message: string;
}

export interface GateOptions {
	/** Lower baseline entries that shrank (never raises one). */
	tighten?: boolean;
	capabilities?: readonly CapabilitySpec[];
}

interface Baseline {
	fileMaxLines: Record<string, number>;
	allowedActionFrames: string[];
}

export const DEFAULT_MAX_LINES = 650;
const BASELINE_PATH = "scripts/quality-baseline.json";
const SOURCE_ROOTS = ["packages/shared/src", "packages/server/src", "packages/web/src"];
const ENV_ALLOWED_FILES = new Set([
	"packages/server/src/config/index.ts",
	"packages/server/src/main.ts",
	"packages/server/src/auth/cli.ts",
	"packages/server/src/vault/bw.ts",
	"packages/server/src/hosts/password.ts",
	"packages/server/src/vault/ssh-agent.ts",
]);
const ENV_HINT = "Pass env: NodeJS.ProcessEnv = process.env via options/parameters instead of reading process.env directly inside business logic (do NOT create a getEnv() wrapper).";
const DOC_PATH_PREFIXES = ["packages/", "architecture/", "scripts/", "gatekeeper/", "docker/", "rig/", "docs/"];
const FRAME_NAME = /^[a-z0-9_]+_(get|save|view)$/;

interface ParsedFile {
	path: string;
	source: TS.SourceFile;
	text: string;
	lines: number;
	imports: { spec: string; line: number; typeOnly: boolean }[];
}

const posix = (path: string): string => path.split(sep).join("/");

function walk(root: string, dir: string, out: string[]): void {
	const absolute = join(root, dir);
	if (!existsSync(absolute)) return;
	for (const entry of readdirSync(absolute, { withFileTypes: true })) {
		const path = `${dir}/${entry.name}`;
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name === "vendor") continue;
			walk(root, path, out);
		} else if (/\.tsx?$/.test(entry.name) && !/\.(test\.tsx?|d\.ts)$/.test(entry.name)) out.push(path);
	}
}

function lineOf(source: TS.SourceFile, node: TS.Node): number {
	return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function isTypeOnlyDeclaration(node: TS.ImportDeclaration | TS.ExportDeclaration): boolean {
	if (ts.isExportDeclaration(node)) return node.isTypeOnly || (node.exportClause !== undefined && ts.isNamedExports(node.exportClause) && node.exportClause.elements.length > 0 && node.exportClause.elements.every((e) => e.isTypeOnly));
	const clause = node.importClause;
	if (!clause) return false;
	if (clause.isTypeOnly) return true;
	const bindings = clause.namedBindings;
	return clause.name === undefined && bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every((e) => e.isTypeOnly);
}

function parseFile(root: string, path: string): ParsedFile {
	const text = readFileSync(join(root, path), "utf8");
	const source = ts.createSourceFile(path, text, ts.ScriptTarget.ES2023, false, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
	const imports: ParsedFile["imports"] = [];
	const deep = text.includes("import(");
	const visit = (node: TS.Node): void => {
		if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
			imports.push({ spec: node.moduleSpecifier.text, line: lineOf(source, node), typeOnly: isTypeOnlyDeclaration(node) });
		} else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
			const [arg] = node.arguments;
			if (arg && ts.isStringLiteralLike(arg)) imports.push({ spec: arg.text, line: lineOf(source, node), typeOnly: false });
		} else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
			imports.push({ spec: node.argument.literal.text, line: lineOf(source, node), typeOnly: true });
		}
		if (deep) ts.forEachChild(node, visit);
	};
	// Static imports are top-level; only files that spell `import(` can hold dynamic or `import("x")` type imports deeper down.
	for (const statement of source.statements) visit(statement);
	return { path, source, text, lines: text.split("\n").length - (text.endsWith("\n") ? 1 : 0), imports };
}

function resolveImport(from: string, spec: string, known: ReadonlySet<string>): string | undefined {
	let base: string;
	if (spec.startsWith(".")) base = posix(join(dirname(from), spec));
	else if (spec === "@jeffi/shared") base = "packages/shared/src/index";
	else if (spec.startsWith("@jeffi/shared/")) base = `packages/shared/src/${spec.slice("@jeffi/shared/".length)}`;
	else return undefined;
	const stem = base.replace(/\.(js|ts|tsx)$/, "");
	for (const candidate of [base, `${stem}.ts`, `${stem}.tsx`, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) if (known.has(candidate)) return candidate;
	return undefined;
}

function findCycles(graph: ReadonlyMap<string, readonly string[]>): string[][] {
	let counter = 0;
	const index = new Map<string, number>();
	const low = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const cycles: string[][] = [];
	const connect = (v: string): void => {
		index.set(v, counter);
		low.set(v, counter++);
		stack.push(v);
		onStack.add(v);
		for (const w of graph.get(v) ?? []) {
			if (!index.has(w)) {
				connect(w);
				low.set(v, Math.min(low.get(v)!, low.get(w)!));
			} else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
		}
		if (low.get(v) === index.get(v)) {
			const component: string[] = [];
			let w: string;
			do {
				w = stack.pop()!;
				onStack.delete(w);
				component.push(w);
			} while (w !== v);
			if (component.length > 1 || (graph.get(v) ?? []).includes(v)) cycles.push(component);
		}
	};
	for (const v of graph.keys()) if (!index.has(v)) connect(v);
	return cycles;
}

/** A concrete path through the component that returns to its start. */
function cycleChain(component: readonly string[], graph: ReadonlyMap<string, readonly string[]>): string[] {
	const members = new Set(component);
	const start = [...component].sort()[0]!;
	const seen = new Set<string>();
	const search = (v: string, path: string[]): string[] | undefined => {
		for (const w of graph.get(v) ?? []) {
			if (!members.has(w)) continue;
			if (w === start) return [...path, w];
			if (seen.has(w)) continue;
			seen.add(w);
			const found = search(w, [...path, w]);
			if (found) return found;
		}
		return undefined;
	};
	return search(start, [start]) ?? [...component, start];
}

const startsWithAny = (file: string, prefixes: readonly string[]): boolean => prefixes.some((p) => file.startsWith(p));

function exportedNames(source: TS.SourceFile): { name: string; line: number }[] {
	const names: { name: string; line: number }[] = [];
	for (const statement of source.statements) {
		const line = lineOf(source, statement);
		if (ts.isExportDeclaration(statement)) {
			if (statement.exportClause && ts.isNamedExports(statement.exportClause)) for (const el of statement.exportClause.elements) names.push({ name: el.name.text, line });
			continue;
		}
		if (!ts.canHaveModifiers(statement) || !ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
		if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) names.push({ name: statement.name.text, line });
		else if (ts.isVariableStatement(statement)) for (const d of statement.declarationList.declarations) if (ts.isIdentifier(d.name)) names.push({ name: d.name.text, line });
	}
	return names;
}

function isProcessEnv(node: TS.Node): node is TS.PropertyAccessExpression {
	return ts.isPropertyAccessExpression(node) && node.name.text === "env" && ts.isIdentifier(node.expression) && node.expression.text === "process";
}

function envReadAllowed(node: TS.PropertyAccessExpression): boolean {
	let outer: TS.Node = node;
	while (outer.parent && (ts.isPropertyAccessExpression(outer.parent) || ts.isElementAccessExpression(outer.parent)) && outer.parent.expression === outer) outer = outer.parent;
	const parent = outer.parent;
	if (ts.isParameter(parent) && parent.initializer === outer) return true;
	if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && parent.right === outer) return true;
	for (let up: TS.Node | undefined = outer.parent; up && !ts.isFunctionLike(up) && !ts.isSourceFile(up); up = up.parent) {
		if (ts.isPropertyAssignment(up) && ts.isIdentifier(up.name) && up.name.text === "env") return true;
	}
	return false;
}

function memoLiteralKey(node: TS.Node): string | undefined {
	if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "memo") return undefined;
	const [arg] = node.arguments;
	return arg && ts.isStringLiteralLike(arg) ? arg.text : undefined;
}

const WRAPPERS_PATH = "packages/server/src/guard/parse/wrappers.ts";
const PROGRAM_LIST_DIRS = ["packages/server/src/guard/", "packages/server/src/applets/"];
const PROGRAM_LIST_TAIL = " outside guard/parse/wrappers.ts. Programs that run other commands have one owner: import its sets (SUDO_LIKE, SHELLS, OPAQUE_WRAPPERS, runsOtherCommands, ...) instead of listing names.";
const PROGRAM_LIST_BROKEN = `${WRAPPERS_PATH} is missing or defines no programs that run other commands, so the program-list rule can't check guard/.`;

/** The programs that run other commands, read from the owner's own declarations: its `new Set([...])` literals, the values of RUNNERS and the keys of WRAPPER_OPTIONS. */
function ownerPrograms(owner: ParsedFile): Set<string> {
	const names = new Set<string>();
	for (const statement of owner.source.statements) {
		if (!ts.isVariableStatement(statement)) continue;
		for (const declaration of statement.declarationList.declarations) {
			let init = declaration.initializer;
			while (init && (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init))) init = init.expression;
			if (!init) continue;
			const id = ts.isIdentifier(declaration.name) ? declaration.name.text : "";
			if (ts.isNewExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "Set" && init.arguments?.[0] && ts.isArrayLiteralExpression(init.arguments[0])) {
				for (const el of init.arguments[0].elements) if (ts.isStringLiteralLike(el)) names.add(el.text);
			} else if (ts.isObjectLiteralExpression(init) && (id === "RUNNERS" || id === "WRAPPER_OPTIONS")) {
				for (const prop of init.properties) {
					if (!ts.isPropertyAssignment(prop)) continue;
					if (id === "RUNNERS" && ts.isStringLiteralLike(prop.initializer)) names.add(prop.initializer.text);
					else if (id === "WRAPPER_OPTIONS" && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))) names.add(prop.name.text);
				}
			}
		}
	}
	return names;
}

function frameNames(file: ParsedFile): { name: string; line: number }[] {
	const found: { name: string; line: number }[] = [];
	const visit = (node: TS.Node): void => {
		if (ts.isPropertySignature(node) && node.type && ts.isLiteralTypeNode(node.type) && ts.isStringLiteral(node.type.literal) && ts.isIdentifier(node.name) && node.name.text === "type" && FRAME_NAME.test(node.type.literal.text)) {
			found.push({ name: node.type.literal.text, line: lineOf(file.source, node) });
		} else if (file.path === "packages/shared/src/protocol.ts" && ts.isPropertySignature(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && FRAME_NAME.test(node.name.text)) {
			found.push({ name: node.name.text, line: lineOf(file.source, node) });
		}
		ts.forEachChild(node, visit);
	};
	visit(file.source);
	return found;
}

function docPaths(text: string): { path: string; line: number }[] {
	const found: { path: string; line: number }[] = [];
	text.split("\n").forEach((content, i) => {
		for (const match of content.matchAll(/`([^`\s]+)`/g)) {
			let path = match[1]!;
			if (!DOC_PATH_PREFIXES.some((p) => path.startsWith(p)) || path.includes("/.state/") || /[*<>{}$]/.test(path) || path.includes("...")) continue;
			path = path.replace(/#.*$/, "").replace(/:\d+(-\d+)?$/, "").replace(/[.,;)]+$/, "");
			found.push({ path, line: i + 1 });
		}
	});
	return found;
}

function readBaseline(root: string): Baseline {
	const path = join(root, BASELINE_PATH);
	if (!existsSync(path)) return { fileMaxLines: {}, allowedActionFrames: [] };
	const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Baseline>;
	return { fileMaxLines: parsed.fileMaxLines ?? {}, allowedActionFrames: parsed.allowedActionFrames ?? [] };
}

export function runQualityGate(rootDir: string, options: GateOptions = {}): Violation[] {
	const root = resolve(rootDir);
	const capabilities = options.capabilities ?? CAPABILITIES;
	const violations: Violation[] = [];
	const add = (rule: string, file: string, line: number, message: string): void => void violations.push({ rule, file, line, message });

	const paths: string[] = [];
	for (const dir of SOURCE_ROOTS) walk(root, dir, paths);
	paths.sort();
	const files = paths.map((p) => parseFile(root, p));
	const known = new Set(paths);

	// 1. runtime import cycles (type-only imports are erased and cannot form a runtime cycle)
	const graph = new Map<string, string[]>();
	const resolved = new Map<string, { spec: string; line: number; typeOnly: boolean; target: string | undefined }[]>();
	for (const file of files) {
		const edges = file.imports.map((i) => ({ ...i, target: resolveImport(file.path, i.spec, known) }));
		resolved.set(file.path, edges);
		graph.set(file.path, [...new Set(edges.flatMap((e) => (e.target && !e.typeOnly ? [e.target] : [])))]);
	}
	for (const component of findCycles(graph)) {
		const chain = cycleChain(component, graph);
		add("import-cycle", chain[0]!, 1, `import cycle: ${chain.join(" -> ")}`);
	}

	// 2. layer and seam deny-rules
	for (const file of files) {
		const isMockHome = file.path.startsWith("packages/web/src/mock/") || file.path === "packages/web/src/main.tsx";
		for (const { spec, line, target } of resolved.get(file.path)!) {
			const where = target ?? posix(join(dirname(file.path), spec));
			const deny = (what: string): void => add("layer", file.path, line, `imports "${spec}": ${what}`);
			if (file.path.startsWith("packages/shared/src/") && /^(@jeffi\/(server|web|e2e)|(\.\.\/)+(server|web|e2e)\/|packages\/(server|web|e2e)\/)/.test(spec.startsWith(".") ? posix(relative(join(root, "packages/shared/src"), join(root, where))) : spec)) deny("packages/shared must not import server, web or e2e");
			if (file.path.startsWith("packages/shared/src/") && /^packages\/(server|web|e2e)\//.test(where)) deny("packages/shared must not import server, web or e2e");
			if (file.path.startsWith("packages/web/src/") && (/^packages\/(server|e2e)\//.test(where) || /^@jeffi\/(server|e2e)/.test(spec))) deny("packages/web may import only packages/shared");
			if (!isMockHome && /(^|\/)(test|mock)\//.test(where.replace(/^packages\/[^/]+\/src\//, ""))) deny("production code must not import test/ or mock/");
			if (file.path === "packages/server/src/approvals/call-context.ts") deny("call-context.ts is a pure leaf module and must import nothing");
			if ((file.path === "packages/server/src/browser/gate.ts" || file.path === "packages/server/src/hosts/resolve.ts") && target === "packages/server/src/approvals/gate.ts") deny("this module must not import approvals/gate.ts");
			if (file.path === "packages/server/src/memory/quarantine.ts" && (spec === "fs" || spec === "node:fs" || spec.startsWith("node:fs/") || spec === "fs/promises")) deny("quarantine.ts must not touch the filesystem");
		}
	}

	// 3. capability registry
	for (const cap of capabilities) {
		for (const owner of cap.owners) if (!paths.some((p) => p.startsWith(owner)) && !existsSync(join(root, owner))) add("capability-registry", "architecture/capabilities.ts", 1, `capability "${cap.id}" owner "${owner}" matches no file`);
	}
	for (const file of files) {
		for (const cap of capabilities) {
			if (startsWithAny(file.path, cap.owners)) continue;
			for (const { spec, line } of file.imports) {
				if (cap.ownedImports?.includes(spec)) add("sink-ownership", file.path, line, `imports "${spec}" — capability "${cap.id}" is owned by ${cap.owners.join(", ")}. Extend ${cap.entrypoints.join(" | ")} instead.`);
			}
			if (cap.forbidExportsOutsideOwners) {
				for (const { name, line } of exportedNames(file.source)) {
					for (const { pattern, hint } of cap.forbidExportsOutsideOwners) {
						if (new RegExp(pattern).test(name)) add("sink-ownership", file.path, line, `exports "${name}" — capability "${cap.id}" is owned by ${cap.owners.join(", ")}. Extend ${cap.entrypoints.join(" | ")} instead. ${hint}`);
					}
				}
			}
		}
	}

	// 4. domain invariants
	const baseline = readBaseline(root);
	const allowedFrames = new Set(baseline.allowedActionFrames);
	for (const file of files) {
		if (file.path.startsWith("packages/shared/src/")) {
			for (const { name, line } of frameNames(file)) {
				if (!allowedFrames.has(name)) add("settings-rpc", file.path, line, `new protocol frame "${name}". Settings CRUD frames belong in SETTINGS_SPECS (settings_get / settings_save / settings_section), not bespoke protocol frames.`);
			}
		}
		if (!file.path.startsWith("packages/server/src/")) continue;
		const checkEnv = !ENV_ALLOWED_FILES.has(file.path);
		const checkMemo = file.path !== "packages/server/src/approvals/call-context.ts";
		const scanEnv = checkEnv && file.text.includes("process.env");
		if (!scanEnv && !file.text.includes(".memo(")) continue;
		// Parent pointers (needed to classify a process.env read) cost parse time, so only files that mention it get them.
		const source = scanEnv ? ts.createSourceFile(file.path, file.text, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TS) : file.source;
		const visit = (node: TS.Node): void => {
			if (scanEnv && isProcessEnv(node) && !envReadAllowed(node)) add("injectable-env", file.path, lineOf(source, node), ENV_HINT);
			if (checkMemo) {
				const key = memoLiteralKey(node);
				if (key !== undefined) add("memo-key", file.path, lineOf(source, node), `memo key "${key}" is a string literal. Import CALL_MEMO from packages/server/src/approvals/call-context.ts and define the key there.`);
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
	}

	// 4b. program-list: programs that run other commands have one owner (guard/parse/wrappers.ts)
	const owner = files.find((f) => f.path === WRAPPERS_PATH);
	const programs = owner ? ownerPrograms(owner) : new Set<string>();
	const listFiles = files.filter((f) => f.path !== WRAPPERS_PATH && startsWithAny(f.path, PROGRAM_LIST_DIRS) && !f.path.includes("/vendor/"));
	if (programs.size === 0 && listFiles.length > 0) add("program-list", WRAPPERS_PATH, 1, PROGRAM_LIST_BROKEN);
	if (programs.size > 0) {
		for (const file of listFiles) {
			const visit = (node: TS.Node): void => {
				if (ts.isArrayLiteralExpression(node)) {
					const hits = node.elements.filter((el): el is TS.StringLiteralLike => ts.isStringLiteralLike(el) && programs.has(el.text));
					if (hits.length >= 2) {
						const shown = hits.slice(0, 2).map((el) => `"${el.text}"`).join(", ");
						add("program-list", file.path, lineOf(file.source, node), `list of shell programs (${shown}${hits.length > 2 ? ", ..." : ""})${PROGRAM_LIST_TAIL}`);
					}
				}
				ts.forEachChild(node, visit);
			};
			visit(file.source);
		}
	}

	// 5. file size ratchet
	const next: Record<string, number> = {};
	for (const file of files) {
		const limit = baseline.fileMaxLines[file.path] ?? DEFAULT_MAX_LINES;
		if (file.lines > limit) add("file-size", file.path, 1, `${file.lines} lines exceeds the ${limit}-line limit${limit === DEFAULT_MAX_LINES ? "" : " (baseline)"}. Split the module by responsibility; baselines only go down.`);
		if (file.path in baseline.fileMaxLines && file.lines > DEFAULT_MAX_LINES) next[file.path] = Math.min(file.lines, limit);
	}
	if (options.tighten) {
		const tightened = { ...baseline, fileMaxLines: Object.fromEntries(Object.entries(next).sort(([a], [b]) => (a < b ? -1 : 1))) };
		if (JSON.stringify(tightened.fileMaxLines) !== JSON.stringify(baseline.fileMaxLines)) writeFileSync(join(root, BASELINE_PATH), `${JSON.stringify(tightened, null, "\t")}\n`);
	}

	// 6. doc paths
	const docs = ["README.md", "AGENTS.md"];
	const archDir = join(root, "architecture");
	if (existsSync(archDir)) for (const entry of readdirSync(archDir, { recursive: true, withFileTypes: true })) if (entry.isFile() && entry.name.endsWith(".md")) docs.push(posix(relative(root, join(entry.parentPath, entry.name))));
	for (const doc of docs) {
		if (!existsSync(join(root, doc))) continue;
		for (const { path, line } of docPaths(readFileSync(join(root, doc), "utf8"))) if (!existsSync(join(root, path))) add("doc-paths", doc, line, `references \`${path}\`, which does not exist`);
	}
	return violations;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const started = performance.now();
	const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const tighten = process.argv.includes("--tighten");
	const violations = runQualityGate(root, { tighten });
	for (const v of violations) console.error(`[${v.rule}] ${v.file}:${v.line} ${v.message}`);
	const ms = Math.round(performance.now() - started);
	if (violations.length > 0) {
		console.error(`quality gate: ${violations.length} violation(s) in ${ms} ms`);
		process.exit(1);
	}
	console.log(`quality gate: ok (${ms} ms)${tighten ? ", baseline tightened" : ""}`);
}
