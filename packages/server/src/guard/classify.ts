// Bash command classifier: a real bash parse (vendored unbash) walked into simple commands, each of which
// gets one or more findings (class + stable rule + reason + hint). The command's class is the most severe
// finding; policy later applies the strictest action across *all* findings (see policy.ts), so a loose
// setting for one class can never loosen a command that is also another class (`rm -rf $X` is both
// destructive and dynamic).
//
// The command judge: the AST walk, wrapper unwrapping,
// nested-source parsing (bash -c, eval, trap, heredocs into shells), the find/xargs/awk/sed handling and
// the option tables. Dropped: everything that probed the local filesystem (the guard runs on the server, the
// commands on remote hosts), worktree/lead rules, mktemp trust, hub routes. The deny list became the
// per-CLI classification table in commands.ts.
import type { CommandClass } from "@jeffi/shared/protocol";
import type { Command, ParsedScript, PipelineNode, AndOr, CompoundList, Redirection, SyntaxNode, Word } from "./vendor/unbash/types.js";
import { astChildren, containsType, EXPANSION_TYPES, firstOutsideForm, isLiteral, literalPrefix, literalValue, Numbers, parseScript, syntheticWord, wordText, type OutsideForm } from "./parse/ast.ts";
import { argvWords, hasUnquotedGlob, literalArg } from "./parse/argv.ts";
import { BUSYBOX_LIKE, envAssignment, hasWrapperOptions, OPAQUE_WRAPPERS, OTHER_SHELLS, RUNNERS, SHELLS, SU_LIKE, SUDO_LIKE } from "./parse/wrappers.ts";
import { basename, extractTargets } from "./parse/targets.ts";
import { classifyPath, containsProtected, globMayReachSecret, globHoldsSecret, globReachesProtected, holdsSecret, secretDir, type Finding, type PathRules } from "./paths.ts";
import { COMMANDS } from "./commands.ts";
import { declaration, DECLARING, envChange, HIJACK_VARS, nameChange } from "./rebinding.ts";
import { F, hasFlag, operandsOf, type CmdCtx, type Result, type Stdin } from "./commands/spec.ts";
import { READ_ONLY } from "./commands/tables.ts";
import { TTY, awk, evalCmd, find, interpreter, sed, shell, strace, sudo, su, time, trap, watch, wrapper, xargs } from "./runners.ts";
import { DEFAULT_HINTS } from "./types.ts";

export type { Finding } from "./paths.ts";

export const SEVERITY: Record<CommandClass, number> = { read: 0, write: 1, unknown: 2, dynamic: 3, destructive: 4 };
export const maxClass = (a: CommandClass, b: CommandClass): CommandClass => (SEVERITY[b] > SEVERITY[a] ? b : a);

/** One simple command (after unwrapping sudo, env, timeout, ...), or a structural finding (argv null). */
export interface Part {
	/** The exact argv when every word is literal; null when anything is expanded, globbed or input-fed. */
	argv: string[] | null;
	findings: Finding[];
	/** For deny patterns: the literal program name and its arguments, null where a word is not literal. */
	program?: string;
	args?: Array<string | null>;
	/** More arguments arrive from input (xargs, find -exec). */
	openArgs?: boolean;
}

export interface CommandClassification extends Finding {
	parts: Part[];
	/** Code downloaded from the network is piped into a shell or interpreter (asked on prod). */
	remoteCode: boolean;
}

export interface ClassifyOptions {
	rules?: PathRules;
	/** Sees every source the walk parses, nested ones included (src/guard/sh-dialect.ts). */
	onSource?: (tree: ParsedScript) => void;
}

const MAX_DEPTH = 16;
const MAX_HOPS = 10;
/** A loop body is walked once per value up to here; nested loops multiply, so their walks are capped too. */
const MAX_VALUES = 16;
const MAX_WALKS = 256;
const MAX_FOLDERS = 32;
const DOWNLOADERS = new Set(["curl", "wget", "fetch", "aria2c", "http", "https", "xh", "lwp-request", "GET"]);
/** Commands that only see names or metadata of their path operands, or never touch them at all. */
const META = new Set([
	"ls", "stat", "test", "[", "du", "chmod", "chown", "chgrp", "getfacl", "setfacl", "lsattr", "cd", "pushd", "tree",
	"namei", "realpath", "readlink", "basename", "dirname", "mkdir", "which", "type", "command", "echo", "printf",
	"ssh-keygen", "file", "find", "systemctl", "journalctl",
]);
/** Expanding a variable in these is harmless: they print or compare and touch no file, or their handler checks the words. */
const SAFE_DYNAMIC = new Set(["echo", "printf", "test", "[", "true", "false", ":", "sleep", "basename", "dirname", "seq", "expr", "export", "local", "readonly", "read", "shift", "exit", "return", "cd", "pushd", "popd", "wait"]);
const WRITE_REDIRECTS = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);
const TRUNCATING = new Set([">", ">|", "&>"]);
const SAFE_DEVICES = /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/;
const INTERPRETER = /^(?:python[0-9.]*|pypy[0-9.]*|perl[0-9.]*|ruby[0-9.]*|node|nodejs|php[0-9.]*|bun|deno|tsx|ts-node|lua[0-9.]*|luajit|Rscript|pwsh|powershell|irb|jshell|groovy|julia|tclsh|wish|expect)$/;

/** Severity-max finding; ties keep the first. */
export function topFinding(findings: readonly Finding[]): Finding {
	let top: Finding | undefined;
	for (const f of findings) if (!top || SEVERITY[f.class] > SEVERITY[top.class]) top = f;
	return top ?? F("unknown", "bash.empty", "The command is empty.", "Send a command.");
}

function isProcSubWord(word: Word): boolean {
	const parts = word.parts;
	return !!parts && parts.length === 1 && parts[0]!.type === "ProcessSubstitution";
}


class Walker {
	parts: Part[] = [];
	remoteCode = false;
	private depth = 0;
	/** The value each enclosing `for` variable has in this walk of its body. */
	private readonly bound = new Map<string, string>();
	private walks = 1;
	private formReported = false;
	readonly numbers = new Numbers();

	/** Path rules with the folders a relative path may be in (every `cd` adds one; a subshell's are gone after it). */
	rules: PathRules;

	private readonly onSource: ClassifyOptions["onSource"];

	constructor(rules: PathRules, onSource?: ClassifyOptions["onSource"]) {
		this.rules = rules;
		this.onSource = onSource;
	}

	/** Run `fn` in a subshell: a `cd` inside it does not exist after it. */
	private subshell(fn: () => void) {
		const saved = this.rules;
		try {
			fn();
		} finally {
			this.rules = saved;
		}
	}

	form(outside: OutsideForm | undefined) {
		if (!outside || this.formReported) return;
		this.formReported = true;
		this.structural(F("dynamic", "bash.form", `The command is written in an unusual way (${outside.what}), so Jeffi cannot tell exactly what it does.`, outside.hint));
	}

	private push(argv: string[] | null, findings: Finding[], loose?: Pick<Part, "program" | "args" | "openArgs">) {
		this.parts.push(loose ? { argv, findings, ...loose } : { argv, findings });
	}

	private structural(f: Finding) {
		this.push(null, [f]);
	}

	// ── structure ──

	source(text: string, what: string, sameShell = false) {
		// A nested shell does not see this shell's unexported loop variables, nor keep them.
		const saved = new Map(this.bound);
		this.bound.clear();
		try {
			// `eval` and `trap` run here: a `cd` in them stays.
			if (sameShell) this.parseAndWalk(text, what);
			else this.subshell(() => this.parseAndWalk(text, what));
		} finally {
			for (const [k, v] of saved) this.bound.set(k, v);
		}
	}

	private parseAndWalk(text: string, what: string) {
		let tree: ParsedScript;
		try {
			tree = parseScript(text);
		} catch (e) {
			this.structural(F("unknown", "bash.parse-error", `The ${what} could not be parsed as bash (${e instanceof Error ? e.message : String(e)}).`, "Fix the quoting and send a simpler command."));
			return;
		}
		this.onSource?.(tree);
		this.form(firstOutsideForm(tree, this.numbers));
		if (text.includes("\0")) this.structural(F("unknown", "bash.nul-byte", `The ${what} holds a NUL byte, which cuts off the word it is in.`, "Send the command without NUL bytes."));
		this.script(tree, what);
	}

	script(s: ParsedScript | undefined, what = "command") {
		if (!s) return;
		if (++this.depth > MAX_DEPTH) {
			this.structural(F("unknown", "bash.too-deep", "The command nests too deeply to check.", "Split it into simpler commands."));
			this.depth--;
			return;
		}
		if (s.errors?.length) {
			this.structural(F("unknown", "bash.parse-error", `The ${what} does not parse as bash (${s.errors.map((e) => e.message).join("; ")}).`, "Fix the quoting and send a simpler command."));
		}
		for (const st of s.commands ?? []) this.node(st.command, TTY);
		this.depth--;
	}

	private list(l: CompoundList | undefined, stdin: Stdin) {
		for (const st of l?.commands ?? []) this.node(st.command, stdin);
	}

	private node(n: PipelineNode | AndOr | CompoundList | undefined, stdin: Stdin): void {
		if (!n) return;
		switch (n.type) {
			case "Command":
				return this.command(n, stdin);
			case "Pipeline": {
				let download = stdin.kind === "pipe" && stdin.download;
				n.commands.forEach((c, i) => {
					// Each element of a real pipeline runs in its own subshell.
					if (n.commands.length > 1) this.subshell(() => this.node(c, i === 0 ? stdin : { kind: "pipe", download }));
					else this.node(c, i === 0 ? stdin : { kind: "pipe", download });
					if (isDownloader(c)) download = true;
				});
				return;
			}
			case "AndOr":
				for (const c of n.commands) this.node(c, stdin);
				return;
			case "Negation":
			case "Time":
				return this.node(n.command, stdin);
			case "CompoundList":
				return this.list(n, stdin);
			case "Subshell":
				return this.subshell(() => this.list(n.body, stdin));
			case "BraceGroup":
				return this.list(n.body, stdin);
			case "If":
				this.list(n.clause, stdin);
				this.list(n.then, stdin);
				if (n.else?.type === "If") this.node(n.else as unknown as PipelineNode, stdin);
				else this.list(n.else, stdin);
				return;
			case "While":
				this.list(n.clause, stdin);
				return this.list(n.body, stdin);
			case "For":
			case "Select": {
				for (const w of n.wordlist ?? []) this.scan(w);
				const name = literalValue(n.name) ?? "";
				const bad = nameChange(name);
				if (bad) this.structural(bad);
				// `for s in nginx redis; do systemctl status $s; done`: the body runs once with each of these exact words.
				const values = n.type === "For" ? (n.wordlist ?? []).map((w) => literalArg(w)) : [];
				const walks = this.walks * values.length;
				if (!values.length || values.length > MAX_VALUES || walks > MAX_WALKS || values.some((v) => v === null) || rebinds(n.body, name)) return this.list(n.body, stdin);
				const [before, outer] = [this.bound.get(name), this.walks];
				this.walks = walks;
				for (const value of values) {
					this.bound.set(name, value!);
					this.list(n.body, stdin);
				}
				this.walks = outer;
				if (before === undefined) this.bound.delete(name);
				else this.bound.set(name, before);
				return;
			}
			case "ArithmeticFor":
				this.scan(n.initialize);
				this.scan(n.test);
				this.scan(n.update);
				return this.list(n.body, stdin);
			case "Case":
				this.scan(n.word);
				for (const item of n.items ?? []) {
					for (const w of item.pattern) this.scan(w);
					this.list(item.body, stdin);
				}
				return;
			case "TestCommand":
			case "ArithmeticCommand":
				return this.scan(n.expression);
			case "Redirected": {
				const r = this.redirects(n.redirects, stdin);
				if (r.findings.length) this.push(null, r.findings);
				return this.node(n.command as PipelineNode, r.stdin);
			}
			case "Function": {
				const name = literalValue(n.name) ?? "";
				if (name && forkBomb(n.body as SyntaxNode, name)) {
					this.structural(F("destructive", "bash.fork-bomb", `The function \`${name}\` calls itself in a pipe or in the background: a fork bomb.`, "Never run fork bombs."));
				}
				return this.node(n.body as PipelineNode, stdin);
			}
			case "Coproc":
				return this.node(n.body as PipelineNode, stdin);
			default:
				this.structural(F("unknown", "bash.unknown-syntax", `Unrecognized shell construct (${(n as { type: string }).type}).`, "Use plain commands."));
		}
	}

	/** Walk any syntax for command substitutions: they run too. */
	private scan(x: SyntaxNode | undefined) {
		if (!x) return;
		if (x.type === "CommandExpansion" || x.type === "ProcessSubstitution" || x.type === "ArithmeticCommandExpansion") {
			this.subshell(() => this.script(x.script, "command substitution"));
			return;
		}
		for (const child of astChildren(x)) this.scan(child);
	}

	private redirects(list: readonly Redirection[], stdin: Stdin): { findings: Finding[]; stdin: Stdin } {
		const findings: Finding[] = [];
		for (const r of list ?? []) {
			// Any redirection (input, output, here-doc, here-string, fd dup) changes what a command reads or writes beyond
			// its argv.
			findings.push(F("read", "bash.redirect", "The command redirects input or output.", DEFAULT_HINTS.read));
			const fd = r.descriptor?.type === "FileDescriptor" ? r.descriptor.value : undefined;
			const toStdin = r.descriptor === undefined || fd === 0;
			if (r.type === "HereDoc") {
				const expands = !r.delimiter?.quoted && containsType(r.body.parts, EXPANSION_TYPES);
				if (!r.delimiter?.quoted) this.scan(r.body);
				if (toStdin) stdin = { kind: "heredoc", text: expands ? null : r.body.text };
				continue;
			}
			this.scan(r.target);
			const file = r.target ? this.value(r.target) : undefined;
			if (r.descriptor?.type === "FileDescriptorVariable") findings.push(F("dynamic", "bash.dynamic-redirect", "A redirect uses a file descriptor variable.", DEFAULT_HINTS.dynamic));
			if (r.type === "HereString") {
				if (toStdin) stdin = { kind: "heredoc", text: literalValue(r.target) };
				continue;
			}
			const op = r.operator;
			const target = file ? literalArg(file) : null;
			if ((op === ">&" || op === "<&") && target !== null && /^(?:\d+-?|-)$/.test(target)) continue;
			if (op === "<") {
				if (target === null) findings.push(F("dynamic", "bash.dynamic-redirect", `Input is read from \`${wordText(r.target)}\`, which is not an exact path.`, DEFAULT_HINTS.dynamic));
				else {
					const f = classifyPath(target, "read", this.rules) ?? this.lostFolder(target);
					if (f) findings.push(f);
				}
				if (toStdin) stdin = { kind: "file", path: target };
				continue;
			}
			if (WRITE_REDIRECTS.has(op) || op === ">&") {
				if (target === null) {
					findings.push(F("dynamic", "bash.dynamic-redirect", `Output goes to \`${wordText(r.target)}\`, which is not an exact path.`, DEFAULT_HINTS.dynamic));
					continue;
				}
				if (SAFE_DEVICES.test(target)) continue;
				const f = classifyPath(target, "write", this.rules);
				if (f) findings.push(f);
				else if (TRUNCATING.has(op) && /^\/var\/log\//.test(target)) {
					findings.push(F("destructive", "bash.truncate-log", `\`${op} ${target}\` truncates a log file, destroying its history.`, "Rotate logs with logrotate, or copy the log aside before truncating."));
				} else findings.push(F("write", "bash.redirect-write", `The command writes to \`${target}\`.`, DEFAULT_HINTS.write));
			}
		}
		return { findings, stdin };
	}

	// ── simple commands ──

	private command(c: Command, stdin: Stdin) {
		const extra: Finding[] = [];
		const assigns = c.prefix.filter((p) => p.type === "Assignment");
		if (c.name && assigns.length > 0) extra.push(F("read", "bash.env-prefix", "The command runs with variables set in front of it.", DEFAULT_HINTS.read));
		for (const a of assigns) {
			this.scan(a.index);
			this.scan(a.value);
			if (HIJACK_VARS.test(a.name)) extra.push(F("dynamic", "bash.env-hijack", `Setting ${a.name} changes what the command runs or how it parses.`, `Run the command without overriding ${a.name}.`));
			else extra.push(...[(c.name ? envChange(a.name) : nameChange(a.name)) ?? []].flat());
		}
		const r = this.redirects(c.redirects, stdin);
		extra.push(...r.findings);
		if (!c.name) {
			this.push(null, [F("read", "bash.assignment", "A shell variable assignment changes nothing on the host."), ...extra]);
			return;
		}
		this.scan(c.name);
		for (const a of c.args) this.scan(a.type === "Assignment" ? a.value : a);
		// Both as this walk of a loop sees them.
		this.simple(this.value(c.name), argvWords(c.args).map((w) => this.value(w)), r.stdin, 0, extra, false);
	}

	/** The word as this walk of a loop sees it: `$s`, `${s}` or `"$s"` of a bound `s` is its value. */
	private value(word: Word): Word {
		const name = variableOf(word);
		const value = name === null ? undefined : this.bound.get(name);
		// Unquoted values split on whitespace and glob: only words without either stay one exact argument.
		return value && !/[\s*?[\]]/.test(value) ? syntheticWord(value) : word;
	}

	/** Classify one simple command (or a wrapped argv). Records exactly one part unless delegated. */
	simple(nameWord: Word | undefined, words: readonly Word[], stdin: Stdin, hops: number, extra: Finding[], inputArgs: boolean): void {
		if (!nameWord) {
			this.push(null, [F("unknown", "bash.missing-command", "A wrapper has no command to run.", "Name the command explicitly."), ...extra]);
			return;
		}
		if (hops > MAX_HOPS) {
			this.push(null, [F("unknown", "bash.too-deep", "Too many nested command wrappers.", "Run the inner command directly."), ...extra]);
			return;
		}
		const written = literalArg(nameWord);
		// `sudo X=/bin/ls rm` sets X and runs rm.
		if (written === null || written.includes("=")) {
			this.push(null, [F("dynamic", "bash.dynamic-command-name", `The program name \`${wordText(nameWord)}\` comes from an expansion or holds \`=\`, so what runs is not explicit.`, "Write the program name literally."), ...extra]);
			return;
		}
		const name = basename(written);
		const lits = words.map((w) => (isProcSubWord(w) ? wordText(w) : literalArg(w)));
		const argv = inputArgs || lits.some((v) => v === null) ? null : [written, ...(lits as string[])];
		if (inputArgs) extra = [...extra, F("dynamic", "bash.input-args", `\`${name}\` gets some of its arguments from input (xargs or find -exec), so its targets are not exact.`, "List the targets literally instead of feeding them through xargs or find -exec.")];

		const ctx: CmdCtx = {
			name,
			written,
			words,
			lits,
			stdin,
			rules: this.rules,
			nested: (source, what, sameShell) => this.source(source, what, sameShell),
			inner: (inner, opts = {}) => this.simple(inner[0], inner.slice(1), opts.stdin ?? stdin, hops + 1, opts.extra ?? [], inputArgs || !!opts.inputArgs),
			markRemoteCode: () => {
				this.remoteCode = true;
			},
			numeric: (name) => this.numbers.use(name),
		};

		const result = this.dispatch(ctx);
		if (result !== "delegated") {
			const own = Array.isArray(result) ? result : [result];
			this.push(argv, [...own, ...this.post(ctx, own, inputArgs)], { program: written, args: lits, openArgs: inputArgs });
		}
		if (name === "cd" || name === "pushd" || name === "popd") this.followCd(name, lits, inputArgs);
		// Redirects, prefix assignments and wrapper effects are their own part (also when the command was
		// delegated to a nested shell or wrapped command): an allow pattern on the command's argv must not
		// cover `> /etc/sudoers` or `LD_PRELOAD=...`.
		if (extra.length) this.push(null, extra);
	}

	private dispatch(c: CmdCtx): Result {
		const { name } = c;
		if (SUDO_LIKE.has(name)) return sudo(c);
		if (SU_LIKE.has(name)) return su(c);
		if (BUSYBOX_LIKE.has(name)) return c.words.length ? (c.inner(c.words), "delegated") : F("read", "cmd.busybox.list", "`busybox` without an applet lists its applets.");
		if (name === RUNNERS.time) return time(c);
		if (name === RUNNERS.watch) return watch(c);
		if (name === RUNNERS.strace) return strace(c);
		if (OPAQUE_WRAPPERS.has(name)) {
			return F("dynamic", "bash.opaque-wrapper", `\`${name}\` runs another command in a way the guard does not model.`, "Run the inner command directly.");
		}
		const wrapped = wrapper(c);
		if (wrapped !== null) return wrapped;
		if (SHELLS.has(name) || OTHER_SHELLS.has(name)) return shell(c);
		if (name === RUNNERS.eval) return evalCmd(c);
		if (name === "trap") return trap(c);
		if (name === "source" || name === ".") {
			return F("unknown", "bash.source", `\`${name}\` runs a file the guard cannot read.`, "Show the file with cat first, then run its commands directly.");
		}
		if (INTERPRETER.test(name)) return interpreter(c);
		if (name === "awk" || name === "gawk" || name === "mawk" || name === "nawk" || name === "busybox-awk") return awk(c);
		if (name === "sed" || name === "gsed") return sed(c);
		if (name === "find") return find(c);
		if (name === RUNNERS.xargs) return xargs(c);
		if (DECLARING.has(name)) return declaration(c);
		const handler = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
		if (handler) return handler(c);
		if (/^mkfs(?:\.|$)/.test(name) || /^mkswap$/.test(name)) return F("destructive", `cmd.${name}`, `\`${name}\` formats a device, erasing it.`, DEFAULT_HINTS.destructive);
		return F("unknown", "bash.unknown-program", `\`${name}\` is not a command the guard knows, so its effect is unknown.`, "Use a known command, or explain exactly what the program does so the owner can decide.");
	}

	/**
	 * Add the folder a `cd` may leave the shell in. It never replaces one: the `cd` may fail, or not run. A `cd` that is
	 * not one literal word leaves a folder nobody can tell.
	 */
	private followCd(name: string, lits: readonly (string | null)[], inputArgs: boolean) {
		const ops = lits.filter((v) => v === null || !/^(?:-[LPe@]+|--)$/.test(v));
		// `cd` alone goes home.
		const target = inputArgs || name === "popd" || ops.length > 1 ? null : ops.length ? ops[0] : name === "cd" ? "~" : null;
		const known = this.rules.cwd ?? [];
		const added = !target || /^[-+]/.test(target) ? [] : /^[/~]/.test(target) || !known.length ? [target] : known.map((folder) => `${folder}/${target}`);
		const cwd = [...new Set([...known, ...added])];
		if (!added.length || cwd.length > MAX_FOLDERS) this.rules = { ...this.rules, cwdLost: true };
		else this.rules = { ...this.rules, cwd };
	}

	/** A relative path that is read after a `cd` nobody can follow. */
	private lostFolder(path: string): Finding | null {
		return this.rules.cwdLost && !/^[/~-]/.test(path) ? F("dynamic", "bash.lost-folder", `\`${path}\` is read from a folder that an earlier \`cd\` does not name exactly.`, "`cd` to one literal folder, or use the absolute path.") : null;
	}

	/** Generic checks after the command's own classification: secret paths, dynamic words, protected targets. */
	private post(c: CmdCtx, own: Finding[], inputArgs: boolean): Finding[] {
		const out: Finding[] = [];
		const ownMax = topFinding(own).class;
		const meta = META.has(c.name);
		const recursion = recursiveAccess(c);
		const skip = new Set<number>();
		if (c.name === "ssh" || c.name === "scp" || c.name === "sftp") c.lits.forEach((v, i) => (v === "-i" ? skip.add(i + 1) : undefined));
		let dynamicWord: Word | undefined;
		let relative: Word | undefined;
		let globWord: Word | undefined;
		c.words.forEach((w, i) => {
			if (skip.has(i) || isProcSubWord(w)) return;
			const v = c.lits[i];
			if (!meta && !SAFE_DYNAMIC.has(c.name) && !/^[/~-]/.test(w.value)) relative ??= w;
			if (v !== null && v !== undefined) {
				if (recursion && !/^-/.test(v)) {
					for (const candidate of pathCandidates(v)) {
						const held = containsProtected(candidate, this.rules, recursion !== "write");
						if (!held) continue;
						if (recursion === "link") return void out.push(F("destructive", "path.agent-link", `\`${c.name} ${candidate}\` would make ${held.label ?? "the agent's own protected files"} reachable through a link.`, "Never link to the agent's own files."));
						out.push(F("dynamic", "path.contains-protected", `\`${candidate}\` contains ${held.label ?? "the agent's own protected files"}, and \`${c.name}\` works on it recursively.`, "Name the exact files or a narrower directory that does not hold the agent's own files."));
						break;
					}
				}
				if (meta) return;
				for (const candidate of pathCandidates(v)) {
					const f = classifyPath(candidate, "read", this.rules);
					if (f) return void out.push(f);
					if (recursion === "read" && !/^-/.test(v) && READS_CONTENT.test(c.name) && holdsSecret(candidate, this.rules)) return void out.push(secretHolder(candidate, c.name));
					if (secretDir(candidate, this.rules) && !/^-/.test(v)) {
						return void out.push(F("unknown", "path.secret-dir", `\`${candidate}\` holds secret material (private keys or vault data) and \`${c.name}\` reads it.`, "List it with ls -l or check single public files instead."));
					}
				}
				return;
			}
			if (isLiteral(w) && hasUnquotedGlob(w)) {
				globWord ??= w;
				if (recursion === "read" && READS_CONTENT.test(c.name) && globHoldsSecret(w.value, this.rules)) out.push(secretHolder(w.value, c.name));
				for (const candidate of pathCandidates(w.value)) {
					const reach = globReachesProtected(candidate, this.rules, recursion !== "write");
					if (!reach) continue;
					if (reach.reach === "inside" && (!meta || recursion)) out.push(F(recursion === "write" && !reach.path.readForbidden ? "dynamic" : ownMax === "read" ? "unknown" : "destructive", "path.agent-glob", `The glob \`${wordText(w)}\` matches ${reach.path.label ?? "the agent's own protected files"}.`, "Name exact files outside the agent's own data."));
					else if (reach.reach === "ancestor" && recursion) out.push(F(recursion === "link" ? "destructive" : "dynamic", "path.contains-protected", `The glob \`${wordText(w)}\` matches a directory holding ${reach.path.label ?? "the agent's own protected files"}, and \`${c.name}\` works on it recursively.`, "Name exact files or a narrower directory."));
					break;
				}
				if (!meta) {
					const reach = pathCandidates(w.value).map((p) => globMayReachSecret(p, this.rules));
					if (reach.includes("certain")) out.push(F("unknown", "path.secret-glob", `The glob \`${wordText(w)}\` matches secret files (private keys, shadow).`, "Name the exact non-secret files instead of a glob."));
					else if (reach.includes("maybe")) out.push(F("dynamic", "path.glob-may-read-secret", `The glob \`${wordText(w)}\` could match secret files depending on the directory.`, "Use an absolute path, or name the exact files."));
				}
				return;
			}
			dynamicWord ??= w;
			const prefix = literalPrefix(w);
			const dir = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "";
			if (!meta && dir && secretDir(dir, this.rules)) out.push(F("unknown", "path.secret-glob", `\`${wordText(w)}\` expands to a path inside a secret directory.`, "Name the exact non-secret files instead."));
			else if (!meta && dir && classifyPath(dir, "read", this.rules)?.rule === "path.agent-read") out.push(F("unknown", "path.agent-read", `\`${wordText(w)}\` expands to a path inside the agent's own protected files.`, "Leave the agent's own files alone."));
		});
		// `grep -r pattern` and `rg pattern` search the folder they are in.
		if (recursion === "read" && /^(?:grep|egrep|fgrep|rgrep|zgrep|rg)$/.test(c.name) && operandsOf(c.words, READ_ONLY[c.name]!).length <= (hasFlag(c.lits, "-e", "-f", "--regexp", "--file") ? 0 : 1) && holdsSecret(".", this.rules)) out.push(secretHolder(".", c.name));
		const lost = relative && this.lostFolder(relative.value);
		if (lost) out.push(lost);
		if (dynamicWord && !SAFE_DYNAMIC.has(c.name) && !inputArgs) {
			out.push(ownMax === "read"
				? F("dynamic", "bash.dynamic-args", `\`${wordText(dynamicWord)}\` is expanded at run time, so what \`${c.name}\` reads is not exact.`, DEFAULT_HINTS.dynamic)
				: F("dynamic", "bash.dynamic-target", `\`${wordText(dynamicWord)}\` is expanded at run time, so what \`${c.name}\` changes is not exact.`, DEFAULT_HINTS.dynamic));
		}
		if (globWord && ownMax !== "read" && !SAFE_DYNAMIC.has(c.name)) {
			out.push(F("dynamic", "bash.glob-target", `\`${wordText(globWord)}\` is a glob, so the files \`${c.name}\` changes are not exact.`, "List each path literally."));
		}
		if (SEVERITY[ownMax] >= SEVERITY.write && ownMax !== "unknown") {
			for (const path of this.mutationTargets(c)) {
				const f = classifyPath(path, "write", this.rules);
				if (f) out.push(f);
			}
		}
		return out;
	}

	/** Literal paths a mutating command changes: modelled targets when known, else every path-like operand. */
	private mutationTargets(c: CmdCtx): string[] {
		const values = (w: Word) => literalArg(w) ?? [];
		const targets = extractTargets(c.name, c.words);
		if (targets.length) return targets.flatMap(values);
		if (["cp", "mv", "install", "ln", "rsync", "dd", "tee", "sed", "perl"].includes(c.name)) return [];
		return c.words.flatMap(values).filter((v) => /^(?:\/|~|\.{1,2}\/)/.test(v));
	}

}
/**
 * How a command works on directory operands as a whole: "read" (recursive readers, archivers, copiers), "write"
 * (recursive mode/owner changes and removals), "link" (a link makes the whole target reachable), or null.
 */
function recursiveAccess(c: CmdCtx): "read" | "write" | "link" | null {
	const { name, lits } = c;
	const flag = (...f: string[]) => lits.some((v) => v !== null && f.some((x) => (x.startsWith("--") ? v === x || v.startsWith(`${x}=`) : /^-[A-Za-z0-9]+$/.test(v) && !v.startsWith("--") && v.includes(x.slice(1)))));
	if (name === "ln" || name === "link") return "link";
	if (/^(?:rg|ag|ack|ack-grep|rgrep|tar|bsdtar|zip|7z|7za|7zr|rsync|cpio|pax|borg|restic|duplicity|rclone)$/.test(name)) return "read";
	if (/^(?:grep|egrep|fgrep|zgrep)$/.test(name) && (flag("-r", "-R", "--recursive", "--dereference-recursive") || lits.some((v) => v === "--directories=recurse" || v === "recurse"))) return "read";
	if (/^(?:cp|scp|diff)$/.test(name) && flag("-r", "-R", "-a", "--recursive", "--archive")) return "read";
	if (/^(?:chmod|chown|chgrp|setfacl)$/.test(name) && flag("-R", "--recursive")) return "write";
	if (name === "rm" && flag("-r", "-R", "--recursive")) return "write";
	return null;
}

/** A literal operand and the path-shaped pieces inside it (`@file`, `--opt=/path`, `if=/path`, `host:/path`). */
function pathCandidates(v: string): string[] {
	const out = new Set<string>([v]);
	out.add(v.replace(/^[@<]/, ""));
	const eq = /^-{0,2}[\w.-]+=(.*)$/s.exec(v);
	if (eq) out.add(eq[1]!.replace(/^[@<]/, ""));
	const remote = /^[\w.@-]+:(\/.*|~.*)$/.exec(v);
	if (remote) out.add(remote[1]!);
	return [...out].filter(Boolean);
}

function isDownloader(node: PipelineNode): boolean {
	if (node.type !== "Command" || !node.name) return false;
	let name = literalArg(node.name);
	const args = node.args.filter((a): a is Word => a.type === "Word");
	// look through the wrappers that run the next word as a command
	let i = 0;
	while (name && (SUDO_LIKE.has(basename(name)) || hasWrapperOptions(basename(name))) && i < args.length) {
		const v = literalArg(args[i]);
		i++;
		if (v && !v.startsWith("-") && !v.includes("=") && !/^\d/.test(v)) name = v;
	}
	return !!name && DOWNLOADERS.has(basename(name));
}

/** A function that calls itself from a pipeline or in the background. */
function forkBomb(body: SyntaxNode, name: string): boolean {
	const visit = (n: SyntaxNode | undefined, risky: boolean): boolean => {
		if (!n) return false;
		if (n.type === "Statement" && n.background) risky = true;
		if (n.type === "Pipeline") risky = true;
		if (n.type === "Command" && risky && n.name && literalValue(n.name) === name) return true;
		return astChildren(n).some((child) => visit(child, risky));
	};
	return visit(body, false);
}

/** The name of a word that is only a variable (`$s`, `${s}`, `"$s"`), else null. */
function variableOf(word: Word): string | null {
	let parts = word.parts;
	if (parts?.length === 1 && parts[0]!.type === "DoubleQuoted") parts = parts[0]!.parts;
	const p = parts?.length === 1 ? parts[0]! : undefined;
	if (p?.type === "SimpleExpansion") return p.text.slice(1);
	return p?.type === "ParameterExpansion" && !p.operation && !p.index && !p.prefix ? p.parameter : null;
}

/** Programs that print or copy what is in the files below a folder they are given. */
const READS_CONTENT = /^(?:grep|egrep|fgrep|rgrep|zgrep|rg|diff|cp|tar|bsdtar)$/;
const secretHolder = (path: string, name: string) => F("unknown", "path.secret-dir", `\`${path}\` holds secret material (password hashes, private keys or credentials) and \`${name}\` reads everything in it.`, "Name the exact files or a narrower folder.");

/** Could the loop body rebind the variable? (assignments, read/declare-style builtins, functions, eval) */
function rebinds(body: SyntaxNode | undefined, name: string): boolean {
	const visit = (n: SyntaxNode | undefined): boolean => {
		if (!n) return false;
		if (n.type === "Assignment" && n.name === name) return true;
		if (n.type === "For" && literalValue(n.name) === name) return true;
		if (n.type === "Function") return true;
		if (n.type === "ParameterExpansion" && n.parameter === name && n.operation?.type === "Default") return true;
		if (n.type === "Command" && n.name && /^(?:read|mapfile|readarray|getopts|printf|declare|typeset|local|export|unset|eval|source|\.|let)$/.test(literalValue(n.name) ?? "")) return true;
		return astChildren(n).some(visit);
	};
	return visit(body);
}

const NO_RULES: PathRules = { agentPaths: [] };

/** Classify a bash command string. Pure; never throws (an internal failure is `unknown`). */
export function classifyCommand(command: string, options: ClassifyOptions = {}): CommandClassification {
	const walker = new Walker(options.rules ?? NO_RULES, options.onSource);
	try {
		if (!command.trim()) {
			return { ...F("unknown", "bash.empty", "The command is empty.", "Send a command."), parts: [], remoteCode: false };
		}
		walker.source(command, "command");
		walker.form(walker.numbers.unproven());
	} catch (e) {
		walker.parts.push({ argv: null, findings: [F("unknown", "guard.classify-error", `The command could not be classified (${e instanceof Error ? e.message : String(e)}).`, "Send a simpler command.")] });
	}
	const all = walker.parts.flatMap((p) => p.findings);
	const top = topFinding(all);
	return { ...top, hint: top.hint ?? (DEFAULT_HINTS[top.class] || undefined), parts: walker.parts, remoteCode: walker.remoteCode };
}
