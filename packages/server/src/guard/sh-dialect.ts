/**
 * The guard judges every command as bash; a host without the pi-env helper runs it with its `/bin/sh` (busybox ash,
 * src/hosts/plain-shell.ts). Where the two read the same text differently, something else would run than was judged, so
 * such a command is refused. Refused are the constructs, not the harmful cases only: `((rm x))` is arithmetic to bash
 * and two subshells to sh, `[[ a || rm x ]]` is a test to bash and two commands to sh. Nested sources (`sh -c`, `eval`,
 * here-documents fed to a shell) are the classifier's own, so they are checked as far as the guard judged them.
 */
import { classifyCommand } from "./classify.ts";
import { astChildren, literalValue } from "./parse/ast.ts";
import type { ParsedScript, SyntaxNode } from "./vendor/unbash/types.js";

/**
 * Builtins sh does not have: what they would set or change (a variable, the current folder) stays as it was, and the
 * next command works on the wrong thing.
 */
const BASH_BUILTINS = new Set(["declare", "typeset", "mapfile", "readarray", "let", "pushd", "popd", "dirs", "shopt"]);

/** Variables bash sets itself and sh leaves empty. */
const BASH_VARIABLES = new Set(["BASH", "BASHPID", "BASH_COMMAND", "BASH_SOURCE", "BASH_SUBSHELL", "BASH_VERSION", "DIRSTACK", "EPOCHREALTIME", "EPOCHSECONDS", "EUID", "FUNCNAME", "GROUPS", "HOSTTYPE", "MACHTYPE", "OSTYPE", "PIPESTATUS", "SECONDS", "SHELLOPTS", "SRANDOM", "UID"]);

/** What the classifier found that sh must not get. */
const REFUSED_RULES: Record<string, string> = {
	// Not all of the command was read: sh must not get a command nobody read.
	"bash.parse-error": "a command that does not parse cleanly",
	"bash.too-deep": "a command that does not parse cleanly",
	"guard.classify-error": "a command that does not parse cleanly",
	// sh drops the byte and reads on; bash does not.
	"bash.nul-byte": "a NUL byte",
	// sh expands an alias in a script, bash does not.
	"bash.alias": "`alias` (write the command itself)",
};

const NODES: Partial<Record<SyntaxNode["type"], string>> = {
	TestCommand: "`[[ ]]` (use `[ ]`)",
	ArithmeticCommand: "`(( ))` (use `$(( ))`, or write `( (` for subshells)",
	ArithmeticFor: "`for ((…))`",
	Select: "`select`",
	Coproc: "`coproc`",
	AnsiCQuoted: "`$'…'` quoting",
	LocaleString: '`$"…"` quoting',
	BraceExpansion: "brace expansion `{…}` (write the words out, or quote them)",
	ExtendedGlob: "extended globs such as `!(…)`",
	// sh runs the program `time`, which cannot run a builtin or a function (and can hang).
	Time: "the `time` keyword (leave it out)",
	ProcessSubstitution: "process substitution `<(…)`",
};

function parameterDifference(node: Extract<SyntaxNode, { type: "ParameterExpansion" }>): string | undefined {
	if (node.index !== undefined) return "arrays";
	if (node.prefix === "!") return "`${!name}`";
	const operation = node.operation;
	if (operation?.type === "CaseModification") return "`${name^^}` and `${name,,}`";
	if (operation?.type === "Transform") return "`${name@…}`";
	if (operation?.type === "Slice" && node.parameter === "*") return "`${*:…}`";
	if (operation?.type !== "Replace") return undefined;
	if (operation.operator === "/#" || operation.operator === "/%") return "`${name/#…}` and `${name/%…}`";
	return operation.replacement?.text.includes("&") ? "`&` in a replacement" : undefined;
}

/** `$(<file)`: the content of the file in bash, nothing in sh. */
function readsFileAlone(script: ParsedScript | undefined): boolean {
	const only = script?.commands.length === 1 ? script.commands[0]!.command : undefined;
	return only?.type === "Command" && only.name === undefined && only.redirects.some((r) => r.operator === "<");
}

function commandDifference(node: Extract<SyntaxNode, { type: "Command" }>): string | undefined {
	const name = literalValue(node.name);
	const words = node.args.map((arg) => (arg.type === "Word" ? arg.value : ""));
	if (name !== null && BASH_BUILTINS.has(name)) return `the bash builtin \`${name}\``;
	// sh has no `builtin`, so the command behind it never runs.
	if (name === "builtin" || (name === "command" && words.includes("builtin"))) return "the bash builtin `builtin`";
	return name === null ? undefined : optionDifference(name, words);
}

/** Options and operands of builtins both have, which sh does not know: it stops there, or leaves a variable empty. */
function optionDifference(name: string, words: readonly string[]): string | undefined {
	const some = (option: RegExp) => words.some((w) => option.test(w));
	switch (name) {
		case "printf":
			return words[0]?.startsWith("-v") ? "`printf -v`" : undefined;
		case "read":
			return some(/^-[rs]*[aeiN]/) ? "`read -a`, `-e`, `-i` and `-N`" : undefined;
		case "test":
		case "[":
			return words.includes("-v") ? "`test -v`" : undefined;
		case "local":
			return some(/^-[a-zA-Z]/) ? "options of `local`" : undefined;
		case "export":
			return some(/^-[a-z]*f/) ? "`export -f`" : undefined;
		case "unset":
			return some(/^-[a-z]*n|\[/) ? "`unset -n` and `unset name[…]`" : undefined;
		case "set": {
			const end = words.indexOf("--");
			return words.slice(0, end < 0 ? words.length : end).some((w) => /^[-+][a-zA-Z]*[BhHkptT]/.test(w)) ? "that `set` option" : undefined;
		}
		default:
			return undefined;
	}
}

function difference(node: SyntaxNode): string | undefined {
	switch (node.type) {
		case "ParameterExpansion":
			return parameterDifference(node);
		case "CommandExpansion":
			return readsFileAlone(node.script) ? "`$(<file)` (use `$(cat file)`)" : undefined;
		case "HereString":
			return "`<<<`";
		case "Pipeline":
			return node.operators.includes("|&") ? "`|&` (write `2>&1 |`)" : undefined;
		case "ArrayValue":
			return "arrays";
		case "CaseItem":
			return node.terminator === ";&" || node.terminator === ";;&" ? "`;&` and `;;&`" : undefined;
		case "ArithmeticWord":
			return node.value.includes("[") ? "arrays" : undefined;
		case "Function":
			return node.name.pos > node.pos ? "the `function` keyword (write `name() { …; }`)" : undefined;
		case "ArithmeticExpansion":
			return node.text.startsWith("$[") ? "`$[…]` (use `$((…))`)" : undefined;
		case "Redirect":
			if (node.operator === "&>" || node.operator === "&>>") return "`&>` (write `>file 2>&1`)";
			return node.descriptor?.type === "FileDescriptorVariable" ? "`{name}>` redirects" : undefined;
		case "Assignment":
			if (node.index !== undefined) return "arrays";
			return node.append === true ? "`+=`" : undefined;
		case "Command":
			return commandDifference(node);
		default:
			return NODES[node.type];
	}
}

function find(node: SyntaxNode | undefined): string | undefined {
	if (node === undefined) return undefined;
	const own = difference(node);
	if (own !== undefined) return own;
	for (const child of astChildren(node)) {
		const found = find(child);
		if (found !== undefined) return found;
	}
	return undefined;
}

/** The variables `node` reads and the ones it sets itself. */
function variables(node: SyntaxNode | undefined, read: Set<string>, set: Set<string>): void {
	if (node === undefined) return;
	if (node.type === "SimpleExpansion") read.add(node.text.slice(1));
	else if (node.type === "ParameterExpansion") read.add(node.parameter);
	else if (node.type === "ArithmeticWord") read.add(node.value);
	else if (node.type === "Assignment" && node.name !== undefined) set.add(node.name);
	else if (node.type === "For") set.add(literalValue(node.name) ?? "");
	else if (node.type === "Command" && literalValue(node.name) === "read") for (const arg of node.args) if (arg.type === "Word") set.add(arg.value);
	for (const child of astChildren(node)) variables(child, read, set);
}

/** Why `command` must not run on a plain `/bin/sh` (words for the model), or undefined when both read it the same. */
export function shRefusal(command: string): string | undefined {
	const trees: ParsedScript[] = [];
	const judged = classifyCommand(command, { onSource: (tree) => trees.push(tree) });
	for (const part of judged.parts) {
		const rule = part.findings.find((f) => f.rule in REFUSED_RULES)?.rule;
		if (rule !== undefined) return REFUSED_RULES[rule];
		// Also behind `command`, `\` or `eval`.
		if (part.program !== undefined && BASH_BUILTINS.has(part.program)) return `the bash builtin \`${part.program}\``;
	}
	const read = new Set<string>();
	const set = new Set<string>();
	for (const tree of trees) {
		const found = find(tree);
		if (found !== undefined) return found;
		variables(tree, read, set);
	}
	const empty = [...read].find((name) => BASH_VARIABLES.has(name) && !set.has(name));
	return empty === undefined ? undefined : `\`$${empty}\` (sh leaves it empty)`;
}
