// Runner and wrapper handling for the classifier: programs that run another command or code (sudo, su, env,
// timeout, xargs, find -exec, sh -c, eval, trap, interpreters -c, awk, sed). Each handler gets the command
// context and either delegates the inner command back to the walker (`c.inner` / `c.nested`) or returns findings.
import { hasUnquotedGlob, isSingleArg, COREUTILS_INFO, literalArg, optionTable, parseOptions } from "./parse/argv.ts";
import { isLiteral, wordText } from "./parse/ast.ts";
import { envAssignment, parseShellOptions, parseWrapperOptions } from "./parse/wrappers.ts";
import { classifyPath, containsProtected, secretDir, type Finding } from "./paths.ts";
import { COMMANDS } from "./commands.ts";
import { F, type CmdCtx, type Result, type Stdin } from "./commands/spec.ts";
import { DEFAULT_HINTS } from "./types.ts";

/** Variables that change what a command runs or how words split. */
export const HIJACK_VARS = /^(?:PATH|IFS|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|BASH_ENV|ENV|PROMPT_COMMAND|PS4|SHELLOPTS|BASHOPTS|GLOBIGNORE|PAGER|GIT_PAGER|SYSTEMD_PAGER|EDITOR|VISUAL|GIT_SSH_COMMAND|GIT_SSH|GIT_EXTERNAL_DIFF|GIT_EXEC_PATH|GIT_CONFIG.*|GIT_DIR|GIT_WORK_TREE|PYTHONSTARTUP|PYTHONPATH|NODE_OPTIONS|PERL5OPT|PERL5LIB|RUBYOPT|LESSOPEN|DOCKER_HOST|KUBECONFIG|.*_PROXY|.*_proxy)$/;
export const TTY: Stdin = { kind: "tty" };

const INLINE_HINT = "Inline code can do anything. Use shell tools for the change, or write the script to a file, show it, and ask the owner.";
const INLINE_FLAGS: Record<string, RegExp> = {
	python: /^-c/, pypy: /^-c/, perl: /^-[a-zA-Z]*[eE]/, ruby: /^-[a-zA-Z]*e/, node: /^(?:-e|-p|--eval|--print|-pe)$/, nodejs: /^(?:-e|-p|--eval|--print)$/,
	php: /^(?:-r|-R|-B|-E|-F)$/, bun: /^(?:-e|-p|--eval|--print)$/, tsx: /^(?:-e|-p|--eval|--print)$/, "ts-node": /^(?:-e|-p|--eval|--print)$/,
	lua: /^-e/, luajit: /^-e/, Rscript: /^-e$/, pwsh: /^-(?:c|command|Command|EncodedCommand|e|ec)$/i, powershell: /^-(?:c|command|EncodedCommand|e|ec)$/i,
	deno: /^(?:eval|-e)$/, irb: /^-e$/, groovy: /^-e$/, julia: /^-e$/, expect: /^-c$/, tclsh: /^-e$/,
};
const SUDO_OPTIONS = optionTable({
	short: "AbEeHiKklnPSsVv",
	long: "askpass background edit set-home login remove-timestamp reset-timestamp list non-interactive preserve-groups stdin shell version validate help",
	valued: ["C close-from", "D chdir", "g group", "h host", "p prompt", "R chroot", "r role", "T command-timeout", "t type", "U other-user", "u user"],
	attached: ["preserve-env"],
});
const DOAS_OPTIONS = optionTable({ short: "nsL", valued: ["u", "C"] });
const SU_OPTIONS = optionTable({
	short: "flmpPT", long: "login preserve-environment pty help version",
	valued: ["c command", "s shell", "g group", "G supp-group", "w whitelist-environment", "u user", "session-command"],
}).concat([{ short: "-" }]);
const AWK_OPTIONS = optionTable({
	short: "bcnNPOSrtgMs", long: `${COREUTILS_INFO} traditional posix lint sandbox re-interval characters-as-bytes optimize use-lc-numeric`,
	valued: ["F field-separator", "v assign", "f file", "e source", "i include", "l load", "W", "E exec"],
});
const SED_OPTIONS = optionTable({
	short: "nErsuz", long: `${COREUTILS_INFO} quiet silent debug follow-symlinks posix regexp-extended separate unbuffered zero-terminated sandbox null-data line-length`,
	valued: ["e expression", "f file", "l"], attached: ["i in-place"],
});

export function sudo(c: CmdCtx): Result {
	const { name, words } = c;
	if (name === "pkexec" || name === "run0") {
		let i = 0;
		while (i < words.length && (c.lits[i]?.startsWith("-") ?? false)) i += /^--?(?:u|user|D|chdir|property|slice|unit|description|background|nice|machine)$/.test(c.lits[i]!) ? 2 : 1;
		if (c.lits.slice(0, i).some((v) => v === null)) return F("dynamic", `bash.${name}-options`, `\`${name}\` options are not literal.`, "Write the options literally.");
		return i < words.length ? (c.inner(words.slice(i)), "delegated") : F("unknown", `bash.${name}-shell`, `\`${name}\` without a command opens an interactive root shell.`, "Run the exact command instead.");
	}
	const table = name === "doas" ? DOAS_OPTIONS : SUDO_OPTIONS;
	const opts = parseOptions(words, table, { leading: true, singleValues: true });
	if (opts.kind === "uncertain") return F("dynamic", `bash.${name}-options`, `Cannot read the \`${name}\` options at \`${wordText(opts.word)}\`.`, "Use plain sudo options and a literal command.");
	const { flags, operands } = opts;
	const has = (...f: string[]) => f.some((x) => flags.has(x));
	if (has("e", "edit")) {
		const findings: Finding[] = [F("write", "cmd.sudoedit", "`sudo -e` edits files as root.")];
		for (const w of operands) {
			const p = literalArg(w);
			const f = p === null ? F("dynamic", "bash.dynamic-target", `\`${wordText(w)}\` is not an exact path.`, DEFAULT_HINTS.dynamic) : classifyPath(p, "write", c.rules);
			if (f) findings.push(f);
		}
		return findings;
	}
	if (!operands.length) {
		if (has("i", "login", "s", "shell")) return F("unknown", "bash.sudo-shell", `\`${name}\` with a login shell and no command is interactive.`, "Run the exact command instead.");
		return F("read", `cmd.${name}.info`, `\`${name}\` without a command only lists or refreshes privileges.`);
	}
	if (has("i", "login", "s", "shell")) {
		if (!operands.every((w) => isLiteral(w))) return F("dynamic", "bash.sudo-shell", "The command given to `sudo -s/-i` is not literal.", DEFAULT_HINTS.dynamic);
		c.nested(operands.map((w) => w.value).join(" "), "`sudo -s` command");
		return "delegated";
	}
	c.inner(operands);
	return "delegated";
}

export function su(c: CmdCtx): Result {
	const opts = parseOptions(c.words, SU_OPTIONS, { singleValues: true, dynamicOperands: true });
	if (opts.kind === "uncertain") return F("dynamic", `bash.${c.name}-options`, `Cannot read the \`${c.name}\` options.`, "Use `su -c '<literal command>' <user>`.");
	const cmd = opts.values.get("command")?.at(-1);
	if (cmd) {
		const src = literalArg(cmd);
		if (src === null) return F("dynamic", "bash.su-dynamic", `The command given to \`${c.name} -c\` is not literal.`, DEFAULT_HINTS.dynamic);
		c.nested(src, `\`${c.name} -c\` command`);
		return "delegated";
	}
	if (c.name === "runuser" && opts.values.has("user") && opts.operands.length) {
		c.inner(opts.operands);
		return "delegated";
	}
	return F("unknown", "bash.su-shell", `\`${c.name}\` without -c opens an interactive shell.`, `Use \`${c.name} -c '<exact command>' <user>\` or sudo -u.`);
}

export function time(c: CmdCtx): Result {
	let i = 0;
	const findings: Finding[] = [];
	while (i < c.words.length && c.lits[i]?.startsWith("-")) {
		const v = c.lits[i]!;
		if (v === "--") { i++; break; }
		if (/^(?:-o|--output)$/.test(v) || /^--output=/.test(v)) {
			findings.push(F("write", "bash.redirect-write", "`time -o` writes a file."));
			i += v.includes("=") ? 1 : 2;
		} else if (/^(?:-f|--format)$/.test(v)) i += 2;
		else i++;
	}
	if (c.lits.slice(0, i).some((v) => v === null) || i < c.words.length && c.lits[i] === null && !c.words[i]) return F("dynamic", "bash.time-options", "`time` options are not literal.", DEFAULT_HINTS.dynamic);
	if (i >= c.words.length) return F("read", "cmd.time", "`time` without a command does nothing.");
	c.inner(c.words.slice(i), { extra: findings });
	return "delegated";
}

export function watch(c: CmdCtx): Result {
	let i = 0;
	let exec = false;
	for (; i < c.words.length; i++) {
		const v = c.lits[i];
		if (v === null || v === undefined) return F("dynamic", "bash.watch-dynamic", "`watch` arguments are not literal.", DEFAULT_HINTS.dynamic);
		if (v === "--") { i++; break; }
		if (!v.startsWith("-")) break;
		if (/^(?:-n|--interval|-q|--equexit)$/.test(v)) i++;
		if (/^(?:-x|--exec)$/.test(v) || /^-[a-z]*x[a-z]*$/.test(v)) exec = true;
	}
	const rest = c.words.slice(i);
	if (!rest.length) return F("unknown", "bash.missing-command", "`watch` has no command.", "Name the command.");
	if (exec) {
		c.inner(rest);
		return "delegated";
	}
	if (!rest.every((w) => isLiteral(w))) return F("dynamic", "bash.watch-dynamic", "`watch` is given an expanded command.", DEFAULT_HINTS.dynamic);
	c.nested(rest.map((w) => w.value).join(" "), "`watch` command");
	return "delegated";
}

export function strace(c: CmdCtx): Result {
	const findings: Finding[] = [];
	let i = 0;
	let attach = false;
	for (; i < c.words.length; i++) {
		const v = c.lits[i];
		if (v === null || v === undefined) return F("dynamic", "bash.strace-dynamic", "`strace` arguments are not literal.", DEFAULT_HINTS.dynamic);
		if (v === "--") { i++; break; }
		if (!v.startsWith("-")) break;
		if (/^-[a-zA-Z]*p$/.test(v) || v === "--attach") { attach = true; i++; continue; }
		if (/^-[a-zA-Z]*o$/.test(v) || v === "--output") { findings.push(F("write", "bash.redirect-write", "`strace -o` writes a trace file.")); i++; continue; }
		if (/^-[a-zA-Z]*[eEsuaIPXbO]$/.test(v)) i++;
	}
	if (i >= c.words.length) return attach ? [F("read", "cmd.strace.attach", "`strace -p` traces a running process without changing it."), ...findings] : F("unknown", "bash.missing-command", "`strace` has no command.", "Name the command.");
	c.inner(c.words.slice(i), { extra: findings });
	return "delegated";
}

/** env, timeout, nice, ionice, stdbuf, nohup, command, builtin, exec. */
export function wrapper(c: CmdCtx): Result | null {
	const { name, words } = c;
	if (name === "xargs") return null;
	const opts = parseWrapperOptions(name, words);
	if (!opts) return name === "env" && !words.length ? F("read", "cmd.env.print", "`env` without a command prints the environment.") : null;
	if (opts.kind === "uncertain") return F("dynamic", `bash.${name}-options`, `Cannot read the \`${name}\` options at \`${wordText(opts.word)}\`.`, "Use literal options and run the inner command directly.");
	const { flags, values, operands } = opts;
	const go = (from: number, extra: Finding[] = []): Result => (operands[from] ? (c.inner(operands.slice(from), { extra }), "delegated") : F("read", `cmd.${name}`, `\`${name}\` without a command changes nothing.`));
	switch (name) {
		case "timeout":
			if (!operands.length) return F("read", "cmd.timeout", "`timeout` without a command does nothing.");
			return go(1);
		case "env": {
			if (flags.has("split-string")) return F("dynamic", "bash.env-split", "`env -S` splits a string into a command the guard cannot see exactly.", "Run the inner command directly.");
			const extra: Finding[] = [];
			if (values.has("chdir")) extra.push(F("dynamic", "bash.env-chdir", "`env --chdir` runs the command in another directory, so relative paths are not exact.", "Use absolute paths."));
			let i = operands[0]?.value === "-" ? 1 : 0;
			for (; i < operands.length; i++) {
				const a = envAssignment(operands[i]!);
				if (!a) break;
				if (!isSingleArg(operands[i]!)) return F("dynamic", "bash.env-dynamic", "An `env` assignment is not literal.", DEFAULT_HINTS.dynamic);
				if (HIJACK_VARS.test(a[1]!)) extra.push(F("dynamic", "bash.env-hijack", `Setting ${a[1]} changes what the command runs or how it parses.`, `Run the command without overriding ${a[1]}.`));
			}
			if (i === operands.length) return F("read", "cmd.env.print", "`env` without a command prints the environment.");
			return go(i, extra);
		}
		case "command":
			if (flags.has("v") || flags.has("V")) return F("read", "cmd.command.lookup", "`command -v` only looks a name up.");
			return go(0);
		case "ionice":
			if (flags.has("pid") || flags.has("pgid") || flags.has("uid")) return F("write", "cmd.ionice.set", "`ionice -p` changes the I/O priority of running processes.", DEFAULT_HINTS.write);
			if (!operands.length) return F("read", "cmd.ionice.show", "`ionice` without a command shows the current priority.");
			return go(0);
		default:
			return go(0);
	}
}

export function xargs(c: CmdCtx): Result {
	const opts = parseWrapperOptions("xargs", c.words);
	if (!opts || opts.kind === "uncertain") return F("dynamic", "bash.xargs-options", "Cannot read the `xargs` options.", "List the targets literally instead of using xargs.");
	if (!opts.operands.length) return F("read", "cmd.xargs.echo", "`xargs` without a command only echoes its input.");
	c.inner(opts.operands, { inputArgs: true, stdin: TTY });
	return "delegated";
}

// ── code runners ──

export function shell(c: CmdCtx): Result {
	const opts = parseShellOptions(c.name === "bash" ? "bash" : "sh", c.words);
	if (opts.kind === "uncertain") return F("dynamic", "bash.shell-options", `Cannot read the \`${c.name}\` options at \`${wordText(opts.word)}\`.`, "Run the commands directly instead of through a shell.");
	if (opts.flags.has("init-file") || opts.flags.has("rcfile")) return F("unknown", "bash.script-file", `\`${c.name} --rcfile\` runs a file the guard cannot read.`, "Run the commands directly.");
	if (opts.flags.has("c")) {
		const src = opts.operands[0];
		const text = src ? literalArg(src) : null;
		if (text === null) return F("dynamic", "bash.shell-c-dynamic", `\`${c.name} -c\` is given an expanded string, so the code it runs is not explicit.`, `Pass ${c.name} -c a literal single-quoted script, or run the commands directly.`);
		c.nested(text, `\`${c.name} -c\` script`);
		return "delegated";
	}
	const operand = opts.operands[0] ? literalArg(opts.operands[0]) : undefined;
	if (opts.operands[0] && operand === null) return F("dynamic", "bash.script-file", `\`${c.name}\` runs a script named by an expansion.`, DEFAULT_HINTS.dynamic);
	if (operand && operand !== "-" && !opts.flags.has("s")) {
		return F("unknown", "bash.script-file", `\`${c.name} ${operand}\` runs a script file the guard cannot read.`, "Show the script with cat first, then run its commands directly.");
	}
	return codeOnStdin(c, "shell");
}

function codeOnStdin(c: CmdCtx, kind: "shell" | "interpreter"): Result {
	const s = c.stdin;
	if (s.kind === "heredoc") {
		if (s.text === null) return F("dynamic", "bash.heredoc-expansion", `The script fed to \`${c.name}\` contains expansions, so the code it runs is not explicit.`, "Quote the heredoc delimiter (<<'EOF') or run the commands directly.");
		if (kind === "shell") {
			c.nested(s.text, `script fed to \`${c.name}\``);
			return "delegated";
		}
		return F("dynamic", "bash.inline-code", `\`${c.name}\` runs inline code the guard does not inspect.`, INLINE_HINT);
	}
	if (s.kind === "pipe") {
		if (s.download) {
			c.markRemoteCode();
			return F("dynamic", "bash.download-to-shell", `Code downloaded from the network is piped into \`${c.name}\` and runs unseen.`, "Download the script to a file, show it, and run reviewed commands instead.");
		}
		return F("dynamic", "bash.piped-code", `Piping into \`${c.name}\` runs code produced by another command, which cannot be checked.`, "Run the commands directly instead of generating them.");
	}
	if (s.kind === "file") return F("unknown", "bash.script-file", `\`${c.name}\` reads its code from ${s.path ? `\`${s.path}\`` : "a file"} the guard cannot read.`, "Show the script with cat first, then run its commands directly.");
	return F("unknown", "bash.interactive-shell", `\`${c.name}\` with no code would start an interactive session.`, "Run the exact command instead.");
}

export function evalCmd(c: CmdCtx): Result {
	if (!c.words.length) return F("read", "cmd.eval", "`eval` with nothing does nothing.");
	if (!c.words.every((w) => isLiteral(w) && isSingleArg(w))) return F("dynamic", "bash.eval-dynamic", "`eval` is given expanded text, so the code it runs is not explicit.", "Run the commands directly.");
	c.nested(c.words.map((w) => w.value).join(" "), "`eval` text");
	return "delegated";
}

export function trap(c: CmdCtx): Result {
	const ops = c.words.filter((_, i) => !(c.lits[i] ?? "").startsWith("-"));
	if (ops.length < 2) return F("read", "cmd.trap", "`trap` without an action only lists or resets traps.");
	const src = literalArg(ops[0]);
	if (src === null) return F("dynamic", "bash.trap-dynamic", "The `trap` action is not literal.", DEFAULT_HINTS.dynamic);
	c.nested(src, "`trap` action");
	return F("read", "cmd.trap", "`trap` registers an action, classified as if it ran.");
}

export function interpreter(c: CmdCtx): Result {
	const { lits, name } = c;
	if (lits.length && lits.every((v) => v !== null && /^(?:--?version|-V|-v|--?help|-h)$/.test(v))) return F("read", `cmd.${name}.version`, `\`${name} ${lits.join(" ")}\` only prints version or help.`);
	const m = lits.findIndex((v) => v === "-m");
	if (/^python/.test(name) && m >= 0 && lits.slice(0, m).every((v) => v !== null && /^-[bBdEiIOPqRsSuvVx]+$/.test(v))) {
		const mod = lits[m + 1];
		const rest = c.words.slice(m + 2);
		if (mod === "json.tool") return F("read", "cmd.python.json-tool", "`python -m json.tool` pretty-prints JSON.");
		if (mod === "pip") return COMMANDS.pip!({ ...c, name: "pip", words: rest, lits: lits.slice(m + 2) });
		if (mod === "http.server") return F("write", "cmd.python.http-server", "`python -m http.server` serves files over HTTP.", DEFAULT_HINTS.write);
		return F("unknown", "bash.python-module", `\`${name} -m ${mod ?? "…"}\` runs a module the guard does not know.`, "Use a known command instead.");
	}
	const inline = INLINE_FLAGS[name.replace(/[0-9.]+$/, "")] ?? /^(?:-e|-c|--eval)$/;
	if (lits.some((v) => v !== null && (inline.test(v) || /^--(?:eval|print)=/.test(v) || (name === "deno" && v === "eval") || /^-[a-zA-Z]*[ce]$/.test(v) && /^(?:python|perl|ruby)/.test(name)))) {
		return F("dynamic", "bash.inline-code", `\`${name}\` runs inline code the guard does not inspect.`, INLINE_HINT);
	}
	const operand = c.words.findIndex((_, i) => lits[i] === null || !lits[i]!.startsWith("-"));
	if (operand >= 0 && lits[operand] !== "-") {
		return lits[operand] === null
			? F("dynamic", "bash.script-file", `\`${name}\` runs a script named by an expansion.`, DEFAULT_HINTS.dynamic)
			: F("unknown", "bash.script-file", `\`${name} ${lits[operand]}\` runs a script file the guard cannot read.`, "Show the script with cat first and describe what it does, or ask the owner.");
	}
	return codeOnStdin(c, "interpreter");
}

export function awk(c: CmdCtx): Result {
	const parsed = parseOptions(c.words, AWK_OPTIONS, { leading: true, singleValues: true });
	if (parsed.kind === "uncertain") return F("dynamic", "bash.awk-options", `Cannot read the awk options at \`${wordText(parsed.word)}\`.`, DEFAULT_HINTS.dynamic);
	if (parsed.values.get("include")?.some((w) => literalArg(w) === "inplace")) return F("write", "cmd.awk.inplace", "`gawk -i inplace` rewrites files.", DEFAULT_HINTS.write);
	if (parsed.flags.has("file")) return F("unknown", "bash.script-file", "`awk -f` runs a program file the guard cannot read.", "Pass the awk program inline as a literal.");
	const scripts = parsed.values.get("source") ?? parsed.operands.slice(0, 1);
	const findings: Finding[] = [];
	for (const s of scripts) {
		const src = literalArg(s);
		if (src === null) return F("dynamic", "bash.awk-dynamic", "The awk program is not literal.", "Pass a literal single-quoted awk program.");
		const code = src.replace(/\\\r?\n/g, "");
		if (/\bsystem\s*\(|\bgetline\b|\|&|\|\s*["a-zA-Z_]/.test(code)) return F("dynamic", "bash.awk-runs-commands", "The awk program runs shell commands (system, getline or a pipe).", "Use awk only to filter text; run commands directly.");
		if (/\b(?:print|printf)\b[^;{}]*>/.test(code) || /\bfflush\s*\(\s*"/.test(code)) findings.push(F("write", "cmd.awk.writes", "The awk program writes to a file.", DEFAULT_HINTS.write));
	}
	return findings.length ? findings : F("read", "cmd.awk", "The awk program only filters text.");
}

export function sed(c: CmdCtx): Result {
	const parsed = parseOptions(c.words, SED_OPTIONS, { prefixes: true, dynamicOperands: true, singleValues: true });
	if (parsed.kind === "uncertain") return F("dynamic", "bash.sed-options", `Cannot read the sed options at \`${wordText(parsed.word)}\`.`, DEFAULT_HINTS.dynamic);
	const scripted = parsed.values.has("expression") || parsed.values.has("file");
	if (parsed.values.has("file")) return F("unknown", "bash.script-file", "`sed -f` runs a script file the guard cannot read.", "Pass the sed script inline.");
	const scripts = scripted ? parsed.values.get("expression") ?? [] : parsed.operands.slice(0, 1);
	const findings: Finding[] = [];
	for (const s of scripts) {
		const src = literalArg(s);
		if (src === null) return F("dynamic", "bash.sed-dynamic", "The sed script is not literal.", "Pass a literal single-quoted sed script.");
		if (/(?:^|[;\n{}]|\/[gIiMm0-9p]*)\s*e(?:\s|;|$)|\/[gIiMm0-9p]*e\b/.test(src)) return F("dynamic", "bash.sed-exec", "The sed script executes commands (the `e` command or flag).", "Use sed only to edit text.");
		if (/\b[wW]\s+\S|\/[gIiMm0-9p]*w\s/.test(src)) findings.push(F("write", "cmd.sed.writes", "The sed script writes to a file (`w`).", DEFAULT_HINTS.write));
	}
	if (parsed.flags.has("in-place")) findings.push(F("write", "cmd.sed.in-place", "`sed -i` edits files in place.", DEFAULT_HINTS.write));
	return findings.length ? findings : F("read", "cmd.sed", "sed without -i only prints edited text.");
}

/** find: names only, unless -delete, -exec/-ok or -fprint. */
export function find(c: CmdCtx): Result {
	const { words, lits } = c;
	const findings: Finding[] = [];
	let i = 0;
	while (i < words.length && (lits[i] === "-H" || lits[i] === "-L" || lits[i] === "-P" || /^-O\d+$/.test(lits[i] ?? "") || lits[i] === "-D")) i += lits[i] === "-D" ? 2 : 1;
	const roots: string[] = [];
	for (; i < words.length; i++) {
		const v = lits[i];
		if (v !== null && v !== undefined && /^[-(!,)]/.test(v)) break;
		if (v === null || v === undefined) {
			if (isLiteral(words[i]) && hasUnquotedGlob(words[i]!)) roots.push(words[i]!.value);
			else findings.push(F("dynamic", "bash.dynamic-args", `The find root \`${wordText(words[i])}\` is not exact.`, DEFAULT_HINTS.dynamic));
			continue;
		}
		roots.push(v);
	}
	const secretRoot = roots.find((r) => secretDir(r, c.rules) || classifyPath(r, "read", c.rules)?.rule === "path.agent-read");
	const holdsProtected = roots.find((r) => containsProtected(r, c.rules));
	for (; i < words.length; i++) {
		const v = lits[i];
		if (v === null || v === undefined) {
			findings.push(F("dynamic", "bash.dynamic-args", `The find expression \`${wordText(words[i])}\` is not literal.`, DEFAULT_HINTS.dynamic));
			continue;
		}
		if (v === "-delete") {
			findings.push(F("destructive", "cmd.find.delete", `\`find ${roots.join(" ") || "."} … -delete\` deletes every match.`, "List the files first with -print, then delete exact paths."));
		} else if (/^-(?:exec|execdir|ok|okdir)$/.test(v)) {
			const start = i + 1;
			let end = start;
			for (; end < words.length; end++) {
				const t = lits[end];
				if (t === ";" || (t === "+" && lits[end - 1] === "{}")) break;
			}
			if (end === start || end >= words.length) {
				findings.push(F("unknown", "bash.find-exec", "The find -exec command is not terminated.", "End -exec with \\; or +."));
				break;
			}
			const child = words.slice(start, end);
			if (secretRoot) findings.push(F("unknown", "path.secret-dir", `\`find ${secretRoot} -exec\` runs a command on secret files.`, "Do not read secret files."));
			else if (holdsProtected) findings.push(F("dynamic", "path.contains-protected", `\`find ${holdsProtected} -exec\` runs a command on every file below a directory holding the agent's own protected files.`, "Search a narrower directory."));
			c.inner(child, { inputArgs: child.some((w) => w.value.includes("{}")), stdin: TTY });
			findings.push(F("read", "cmd.find.exec", "find runs the -exec command, classified separately."));
			i = end;
		} else if (/^-(?:fprint0?|fprintf|fls)$/.test(v)) {
			const out = lits[i + 1];
			findings.push(out ? classifyPath(out, "write", c.rules) ?? F("write", "cmd.find.fprint", `\`find ${v}\` writes to \`${out}\`.`, DEFAULT_HINTS.write) : F("dynamic", "bash.dynamic-target", "find writes to a path that is not exact.", DEFAULT_HINTS.dynamic));
			i += v === "-fprintf" ? 2 : 1;
		}
	}
	const exec = findings.some((f) => f.rule === "cmd.find.exec");
	if (!findings.some((f) => f.class !== "read") && !exec) findings.push(F("read", "cmd.find", "find without -delete or -exec only lists names."));
	return findings;
}
