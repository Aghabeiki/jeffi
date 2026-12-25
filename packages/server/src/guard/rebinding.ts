// What a later word runs: aliases, the lookup table of the shell and the variables that steer it or a program. A
// command that changes one of these is not a read, whatever it looks like. Also the builtins that take a name or an
// expression: bash runs code held in either.
import { envAssignment } from "./parse/wrappers.ts";
import { isSingleArg } from "./parse/argv.ts";
import { wordText } from "./parse/ast.ts";
import { F, type CmdCtx, type Handler } from "./commands/spec.ts";
import type { Finding } from "./paths.ts";
import type { Word } from "./vendor/unbash/types.js";

/** Variables that change what a command runs or how words split. */
export const HIJACK_VARS = /^(?:PATH|BASH_CMDS|BASH_ALIASES|IFS|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|BASH_ENV|ENV|PROMPT_COMMAND|PS4|SHELLOPTS|BASHOPTS|GLOBIGNORE|PAGER|GIT_PAGER|SYSTEMD_PAGER|EDITOR|VISUAL|GIT_SSH_COMMAND|GIT_SSH|GIT_EXTERNAL_DIFF|GIT_EXEC_PATH|GIT_CONFIG.*|GIT_DIR|GIT_WORK_TREE|PYTHONSTARTUP|PYTHONPATH|NODE_OPTIONS|PERL5OPT|PERL5LIB|RUBYOPT|LESSOPEN|DOCKER_HOST|KUBECONFIG|.*_PROXY|.*_proxy)$/;
/** The variables a program may be given and stay a read: they set how it prints, or which server a flag would name too. */
const HARMLESS_ENV = /^(?:LANG|LANGUAGE|LC_[A-Z]+|TZ|TERM|COLORTERM|COLUMNS|LINES|NO_COLOR|FORCE_COLOR|CLICOLOR(?:_FORCE)?|SYSTEMD_COLORS|LS_COLORS|GREP_COLORS?|XDG_RUNTIME_DIR|DOCKER_CLI_HINTS|DEBIAN_FRONTEND|NEEDRESTART_MODE|PG(?:HOST|PORT|USER|PASSWORD|DATABASE|CONNECT_TIMEOUT)|MYSQL_PWD|REDISCLI_AUTH|AWS_(?:PROFILE|REGION|DEFAULT_REGION))$/;

/** A variable handed to a program. Programs read many that make them run something, so only known ones pass. */
export function envChange(name: string): Finding | undefined {
	return HARMLESS_ENV.test(name) ? undefined : F("dynamic", "bash.env-unknown", `${name} is given to a program, and what the program does with it is not known.`, `Run the command without setting ${name}.`);
}

/** A variable the command sets for itself (`=`, `read`, `for`, `getopts`): a name of its own, not one that is read elsewhere. */
export function nameChange(name: string): Finding | undefined {
	if (HIJACK_VARS.test(name)) return F("dynamic", "bash.env-hijack", `Setting ${name} changes what later commands run.`, `Don't override ${name}.`);
	if (HARMLESS_ENV.test(name) || (/^[A-Za-z_]\w*$/.test(name) && /[a-z]/.test(name) && !/_proxy$/i.test(name))) return undefined;
	return F("dynamic", "bash.name", `\`${name}\` is a name the shell or a program may read by itself.`, "Use a lower-case name for your own variables.");
}

const NOT_LITERAL = F("dynamic", "bash.dynamic-variable", "The name of the variable that changes comes from an expansion.", "Write the variable name literally.");
const read = (c: CmdCtx) => F("read", `cmd.${c.name}`, `\`${c.name}\` only reads.`);

/** A word that expands stays one word: quoted, or `$!`, which is a number. */
const contained = (w: Word) => isSingleArg(w) || w.text === "$!";

const TEST_UNARY = /^(?:!|-[abcdefghknprstuwxzGLNOS])$/;
const TEST_BINARY = /^(?:=|==|!=|<|>|-eq|-ne|-lt|-le|-gt|-ge|-nt|-ot|-ef)$/;

/**
 * `test` reads its words as an expression: an expansion that splits, or one that stands where an operator may, can
 * become `-v name[…]`, which runs what the subscript holds.
 */
const test: Handler = (c) => {
	const unclear = c.lits.some((v, i) => {
		if (v === "-v") return true;
		if (v !== null) return false;
		const before = c.lits[i - 1] ?? "";
		if (!(TEST_UNARY.test(before) || TEST_BINARY.test(before) || TEST_BINARY.test(c.lits[i + 1] ?? ""))) return true;
		if (isSingleArg(c.words[i]!)) return false;
		// A number is one word and never an operator, quoted or not (`[ $i -lt 3 ]` on a counter).
		const name = /^\$([A-Za-z_]\w*)$/.exec(c.words[i]!.text)?.[1];
		if (name) c.numeric(name);
		return !name;
	});
	return unclear ? F("dynamic", "bash.test-operand", "The test holds `-v`, or an expansion that could be read as part of the expression.", 'Quote each variable and put it beside an operator: `[ -n "$x" ]`, `[ "$x" = y ]`.') : read(c);
};

/** `read`: every operand is a variable; the valued options are not (`-a` is not in its table). */
function readNames(c: CmdCtx): Finding | undefined {
	for (let i = 0; i < c.words.length; i++) {
		const v = c.lits[i] ?? null;
		if (v === null && !contained(c.words[i]!)) return NOT_LITERAL;
		const valued = v === null ? null : /^-[rs]*[pntdu](.*)$/.exec(v);
		if (valued) {
			const value = valued[1] ? undefined : c.words[++i];
			if (value && c.lits[i] === null && !contained(value)) return NOT_LITERAL;
			continue;
		}
		if (v?.startsWith("-")) continue;
		const bad = v === null ? NOT_LITERAL : nameChange(v);
		if (bad) return bad;
	}
	return undefined;
}

const SET_OPTION = F("unknown", "bash.set-option", "`set` changes how later words are read.", "Use only `set -e`, `-u`, `-x` and `-o pipefail`.");

/** Commands of the read-only table whose arguments can change what is run. */
export const REBINDING: Record<string, Handler> = {
	alias: (c) => (c.lits.every((v) => v !== null && !v.slice(1).includes("=")) ? read(c) : F("unknown", "bash.alias", "`alias` can make a later word run something else.", "Write the command itself instead of an alias.")),
	hash: (c) => (c.lits.every((v) => v !== null && !/^-\w*p/.test(v)) ? read(c) : F("unknown", "bash.hash-path", "`hash -p` makes a name run another program.", "Call the program by its path.")),
	set: (c) => {
		for (let i = 0; i < c.lits.length; i++) {
			const v = c.lits[i];
			if (!v || !/^[-+](?:[eux]+|[eux]*o)$/.test(v) || (v.endsWith("o") && c.lits[++i] !== "pipefail")) return SET_OPTION;
		}
		return read(c);
	},
	unset: (c) => {
		for (const name of c.lits.filter((v) => v === null || !v.startsWith("-"))) {
			if (name === null || !/^[A-Za-z_]\w*$/.test(name)) return NOT_LITERAL;
			if (HIJACK_VARS.test(name)) return nameChange(name)!;
		}
		return read(c);
	},
	read: (c) => readNames(c) ?? read(c),
	getopts: (c) => {
		const name = c.lits.filter((v) => v !== "--")[1];
		return (name === null ? NOT_LITERAL : name === undefined ? undefined : nameChange(name)) ?? read(c);
	},
	// Any other expansion can turn into `-p 'a[$(…)]'`, even quoted, and bash runs that subscript.
	wait: (c) => (c.words.every((w, i) => c.lits[i] !== null || /^(?:\$!|"\$!")$/.test(w.text)) ? read(c) : NOT_LITERAL),
	printf: (c) => {
		const at = c.lits[0] === "--" ? 1 : 0;
		const format = c.lits[at];
		if (c.words.length <= at) return read(c);
		if (format === null || format === undefined) return F("dynamic", "bash.printf-format", "The `printf` format comes from an expansion.", "Write the format literally: `printf '%s\\n' \"$x\"`.");
		if ((at === 0 && format.startsWith("-")) || /%[-+ #0-9.*']*n/.test(format.replaceAll("%%", ""))) return F("dynamic", "bash.printf-variable", "This `printf` writes into a variable.", "Use `name=$(printf …)`.");
		return read(c);
	},
	test,
	"[": test,
};

export const DECLARING: ReadonlySet<string> = new Set(["export", "declare", "typeset", "local", "readonly"]);

/** `export`, `declare` and their kin: they change shell variables, and with export what later programs are given. */
export function declaration(c: CmdCtx): Finding {
	// A name reference writes to whatever it names later.
	if (c.name !== "export" && c.name !== "readonly" && c.lits.some((v) => v !== null && /^-[a-zA-Z]*n/.test(v))) return F("dynamic", "bash.env-hijack", `\`${c.name} -n\` makes a name stand for another variable, so what later assignments change is not explicit.`, "Assign the variable directly.");
	const names: Array<{ name: string; set: boolean }> = [];
	for (const [i, w] of c.words.entries()) {
		if (/^[-+]/.test(c.lits[i] ?? "")) continue;
		const assigned = envAssignment(w)?.[1];
		const name = assigned ?? c.lits[i];
		if (!name) return NOT_LITERAL;
		// `export PATH` changes nothing: it is exported already.
		if (HIJACK_VARS.test(name) && (assigned || c.name !== "export" || name !== "PATH")) return F("dynamic", "bash.env-hijack", `Setting ${wordText(w)} changes what later commands run or how they parse.`, `Don't override ${name}.`);
		names.push({ name, set: !!assigned });
	}
	const given = exported(c, names.map((n) => n.name));
	if (given) return given;
	if (c.name === "declare" || c.name === "typeset") return F("unknown", "bash.declare", `\`${c.name}\` can change how later words are read.`, "Assign with `name=value`.");
	const bad = c.name === "export" ? undefined : names.map((n) => (n.set ? nameChange(n.name) : undefined)).find(Boolean);
	return bad ?? F("read", "bash.builtin", `\`${c.name}\` only changes shell variables.`);
}

function exported(c: CmdCtx, names: readonly string[]): Finding | undefined {
	const options = c.lits.filter((v): v is string => v !== null && /^[-+]/.test(v));
	const has = (letter: string) => options.some((v) => v.startsWith("-") && v.includes(letter));
	if (c.name === "export" ? has("n") || has("p") : !has("x")) return undefined;
	if (has("f")) return F("dynamic", "bash.env-unknown", "An exported function replaces a program in the shells that run later.", "Run the commands directly.");
	return names.map((name) => envChange(name)).find(Boolean);
}
