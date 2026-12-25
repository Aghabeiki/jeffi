import type { CommandClass } from "@jeffi/shared/protocol";
import type { Word } from "../vendor/unbash/types.js";
import { literalArg, optionTable, parseOptions } from "../parse/argv.ts";
import { type Finding, type PathRules } from "../paths.ts";

export type Stdin =
	| { kind: "tty" }
	| { kind: "pipe"; download: boolean }
	| { kind: "heredoc"; text: string | null }
	| { kind: "file"; path: string | null };

export interface CmdCtx {
	/** basename of the program */
	name: string;
	/** program as written */
	written: string;
	words: readonly Word[];
	/** cooked literal value of each word, or null when it expands or globs */
	lits: readonly (string | null)[];
	stdin: Stdin;
	rules: PathRules;
	/** Classify nested shell source (bash -c, ssh remote command, ...). `sameShell`: it runs in this shell (`eval`, `trap`). */
	nested(source: string, what: string, sameShell?: boolean): void;
	/** Classify a wrapped argv as its own part (container exec, sudo, xargs, find -exec). */
	inner(words: readonly Word[], opts?: { extra?: Finding[]; inputArgs?: boolean; stdin?: Stdin }): void;
	markRemoteCode(): void;
	/** `name` must turn out to be a number this command sets itself, as in `$((…))`. */
	numeric(name: string): void;
}

export type Result = Finding | Finding[] | "delegated";
export type Handler = (c: CmdCtx) => Result;

export const F = (cls: CommandClass, rule: string, reason: string, hint?: string): Finding => (hint ? { class: cls, rule, reason, hint } : { class: cls, rule, reason });
const PHRASE: Record<CommandClass, string> = {
	read: "only reads state",
	write: "changes state in a routine, bounded way",
	destructive: "is destructive: hard to undo or with a wide blast radius",
	dynamic: "has targets that are not exact",
	unknown: "is not something the guard can classify",
};
export const HINT: Partial<Record<CommandClass, string>> = {
	destructive: "Prefer a narrower, reversible step (a dry run, a backup first, stop instead of remove) and say why it is needed.",
	unknown: "Use a subcommand the guard knows, or explain exactly what it does so the owner can decide.",
};
export const said = (label: string, cls: CommandClass, rule: string) => F(cls, rule, `\`${label}\` ${PHRASE[cls]}.`, HINT[cls]);


/** Loose flag test on literal words: `--long`, `--long=v`, or a short letter inside a `-abc` cluster. */
export function hasFlag(lits: readonly (string | null)[], ...names: string[]): boolean {
	return lits.some((v) => {
		if (!v || !v.startsWith("-") || v === "-" || v === "--") return false;
		return names.some((n) => {
			if (n.startsWith("--")) return v === n || v.startsWith(`${n}=`);
			if (v.startsWith("--")) return false;
			return n.length === 2 && v.slice(1).includes(n[1]!) && /^-[A-Za-z0-9]+$/.test(v);
		});
	});
}
/** Exact option test (`-x` or `--long`/`--long=`), no clusters. */
export const hasExact = (lits: readonly (string | null)[], ...names: string[]) => lits.some((v) => !!v && names.some((n) => v === n || (n.startsWith("--") && v.startsWith(`${n}=`))));
export function optValue(lits: readonly (string | null)[], ...names: string[]): string | null | undefined {
	for (let i = 0; i < lits.length; i++) {
		const v = lits[i];
		if (!v) continue;
		for (const n of names) {
			if (v === n) return lits[i + 1] ?? null;
			if (n.startsWith("--") && v.startsWith(`${n}=`)) return v.slice(n.length + 1);
			if (!n.startsWith("--") && v.startsWith(n) && v.length > n.length && !v.startsWith("--")) return v.slice(n.length);
		}
	}
	return undefined;
}
/** Input that is not the terminal and not `/dev/null`: a program that sends its input on sends this. */
export const fed = (stdin: Stdin) => stdin.kind !== "tty" && !(stdin.kind === "file" && stdin.path === "/dev/null");

/**
 * Whether `ps` words ask for process environments: the BSD option `e` (`ps auxe`, `ps eww 1`). A cluster with `x` and a
 * dash is read the BSD way too (`ps -auxe`). The word after a BSD `o`, `O`, `U` or `k` is its value.
 */
export function psShowsEnv(words: readonly Word[]): boolean {
	const found = operandsOf(words, "-AaCcdefFHjlLMmNVwy -o= -O= -p= -u= -U= -g= -G= -t= -s= -C= -q= --sort= --pid= --ppid= --user= --format= --cols= --width=");
	return words.some((w) => /^-(?=[A-Za-z]*x)[A-Za-z]*e/.test(literalArg(w) ?? "")) || found.some((v, i) => !!v?.includes("e") && !/^[A-Za-z]*[oOUk]$/.test(found[i - 1] ?? ""));
}

export const operands = (lits: readonly (string | null)[]) => lits.filter((v) => v === null || !v.startsWith("-"));

type ReadOptions = { options: ReturnType<typeof optionTable>; words: ReadonlySet<string> };
const readOptions = new Map<string, ReadOptions>();

/** A table of commands/tables.ts in the shape parseOptions takes. */
function parseTable(table: string): ReadOptions {
	const known = readOptions.get(table);
	if (known) return known;
	let short = "";
	const long = ["help", "version"];
	const valued: string[] = [];
	const attached: string[] = [];
	const words = new Set<string>();
	for (const token of table.split(/\s+/).filter(Boolean)) {
		const takes = token.endsWith("=?") ? attached : token.endsWith("=") ? valued : undefined;
		const name = token.replace(/=\??$/, "");
		if (name === "#") short += "0123456789";
		else if (name.startsWith("~")) words.add(token.slice(1));
		else if (name.startsWith("--")) (takes ?? long).push(name.slice(2));
		else if (takes) takes.push(name.slice(1));
		else short += name.slice(1);
	}
	const parsed = { options: optionTable({ short, long: long.join(" "), valued, attached }), words };
	readOptions.set(table, parsed);
	return parsed;
}

/** The first word that looks like an option and is not in the table. Long names are exact: an abbreviation is unusual. */
function unlisted(words: readonly Word[], table: string): Word | undefined {
	if (table === "*") return undefined;
	const { options, words: exact } = parseTable(table);
	const rest = words.filter((w) => !exact.has(literalArg(w) ?? ""));
	const parsed = parseOptions(rest, options, { dynamicOperands: true, dynamicAttached: true });
	if (parsed.kind === "uncertain") return parsed.word;
	// A value that looks like an option may be one: whether an option takes a value differs between programs.
	return parsed.options.find(({ value }) => value && rest.includes(value) && /^-(?!\d+$)./.test(literalArg(value) ?? ""))?.value;
}

/**
 * The operands, as the program's table reads its options: a value is not one, a bare `-` is. With an option the table
 * does not have, it is every word without a dash, so that no verb is lost (such a call is not a `read` anyway).
 */
export function operandsOf(words: readonly Word[], table: string): Array<string | null> {
	const { options, words: exact } = parseTable(table);
	const parsed = parseOptions(words.filter((w) => !exact.has(literalArg(w) ?? "")), options, { dynamicOperands: true, dynamicAttached: true });
	const found = parsed.kind === "parsed" ? parsed.operands : words.filter((w) => !literalArg(w)?.startsWith("-"));
	return found.map((w) => literalArg(w));
}

/**
 * Whether the words are one of the listed commands, word for word. In a path `a|b` is either word, `list-*` any word
 * with that start (`dhcp.*`), `?` one word of any kind, and a last `*` lets any words follow.
 */
export function isListed(paths: readonly string[] | undefined, words: ReadonlyArray<string | null>): boolean {
	return !!paths?.some((path) => {
		const parts = path.split(" ").filter(Boolean);
		const open = parts.at(-1) === "*";
		if (open) parts.pop();
		if (open ? words.length < parts.length : words.length !== parts.length) return false;
		return parts.every((part, i) => {
			const word = words[i];
			return part === "?" || (typeof word === "string" && part.split("|").some((one) => (one.length > 1 && one.endsWith("*") ? word.startsWith(one.slice(0, -1)) : word === one)));
		});
	});
}

/**
 * The only way to `read`: a program that only reads, run with options from its table. Anything else it was classified as
 * stands; a `read` with an unlisted option is `unknown`.
 */
export function readWith(words: readonly Word[], table: string | undefined, label: string, result: Result): Result {
	if (result === "delegated" || [result].flat().some((f) => f.class !== "read")) return result;
	const word = unlisted(words, table ?? "");
	return word ? F("unknown", "bash.unknown-option", `\`${label}\` is run with \`${word.text}\`, which is not an option the guard knows as harmless.`, "Drop the option, or write it in its plain, full spelling.") : result;
}

export interface Globals {
	valued?: string;
	flags?: string;
	/** Table of the global options a `read` may use (commands/tables.ts format). */
	read?: string;
	/** What the global options themselves do, whatever the subcommand. */
	judge?: (words: ReadonlyArray<string | null>) => Finding | undefined;
	/** Unknown options before the subcommand make the command unknown. Default true. */
	strict?: boolean;
}

/** Find the subcommand after global options. */
export function findSub(lits: readonly (string | null)[], start: number, g: Globals = {}): { i: number; sub: string | null; problem?: Finding } {
	const valued = new Set((g.valued ?? "").split(/\s+/).filter(Boolean));
	const flags = new Set((g.flags ?? "").split(/\s+/).filter(Boolean));
	const strict = g.strict ?? true;
	for (let i = start; i < lits.length; i++) {
		const v = lits[i];
		if (v === null || v === undefined) return { i, sub: null, problem: F("dynamic", "bash.dynamic-subcommand", "The subcommand or a global option is expanded at run time.", "Write the subcommand and options literally.") };
		if (v === "--") return { i: i + 1, sub: lits[i + 1] ?? null };
		if (!v.startsWith("-") || v === "-") return { i, sub: v };
		const eq = v.indexOf("=");
		const opt = eq > 0 ? v.slice(0, eq) : v;
		if (valued.has(opt)) {
			if (eq < 0) i++;
			continue;
		}
		if (flags.has(opt)) continue;
		if (/^-[A-Za-z0-9]{2,}$/.test(v)) {
			const chars = [...v.slice(1)];
			if (chars.every((ch) => flags.has(`-${ch}`))) continue;
			if (valued.has(`-${chars[0]}`)) continue; // -xVALUE
		}
		if (strict) return { i, sub: null, problem: F("unknown", "bash.unknown-option", `\`${v}\` is not a global option the guard knows, so the subcommand cannot be found reliably.`, "Put options after the subcommand, or use the standard ones.") };
	}
	return { i: lits.length, sub: null };
}


export interface Spec {
	globals?: Globals;
	/** Table of the options the read subcommands may use. */
	options?: string;
	read?: string;
	write?: string;
	destructive?: string;
	unknown?: string;
	subs?: Record<string, Spec>;
	custom?: Record<string, (c: CmdCtx, rest: number, label: string) => Result>;
	/** Class with no subcommand (default: read for --help/--version only, else unknown). */
	bare?: CommandClass;
	/** Class for unlisted subcommands (default unknown). */
	fallback?: CommandClass;
	/** The exact words that make one of these subcommands a dry run (read). */
	dryRun?: { words: string; of: string };
	/** Escalate after the base class is known. */
	escalate?: (c: CmdCtx, sub: string, rest: number, cls: CommandClass) => Finding | null;
}

export const has = (list: string | undefined, sub: string) => !!list && list.split(/\s+/).includes(sub);
export const HELP = /^(?:-h|--help|-V|--version|-v|version|help|--usage)$/;

/** Handlers that check their own options, so the registry does not check them again; with what a spec lets be a read. */
export const OWN_OPTIONS = new WeakMap<Handler, { tables: readonly string[]; reads: readonly string[] }>();

const tablesOf = (s: Spec): string[] => [s.globals?.read, s.options, ...Object.values(s.subs ?? {}).flatMap(tablesOf)].filter((table) => table !== undefined);

/** Every subcommand of a spec that can be a read, as the path the person types. */
const readsOf = (s: Spec, path = ""): string[] => [
	...[...(s.read?.split(/\s+/) ?? []), ...Object.keys(s.custom ?? {})].filter(Boolean).map((sub) => `${path}${sub}`),
	...Object.entries(s.subs ?? {}).flatMap(([name, inner]) => readsOf(inner, `${path}${name} `)),
];

export function runSpec(c: CmdCtx, spec: Spec, start: number, label: string): Result {
	const found = findSub(c.lits, start, spec.globals);
	if (found.problem) return found.problem;
	const result = runSub(c, spec, start, label, found);
	const global = spec.globals?.judge?.(c.lits.slice(start, found.i));
	return readWith(c.words.slice(start, found.i), spec.globals?.read, label, global && result !== "delegated" ? [result, global].flat() : result);
}

function runSub(c: CmdCtx, spec: Spec, start: number, label: string, found: { i: number; sub: string | null }): Result {
	const sub = found.sub;
	const rest = found.i + 1;
	if (sub === null) {
		const args = c.lits.slice(start);
		if (args.length && args.every((v) => v !== null && HELP.test(v))) return F("read", `cmd.${label.replace(/ /g, ".")}.help`, `\`${label} ${args.join(" ")}\` only prints help or version.`);
		const cls = spec.bare ?? "unknown";
		return said(label, cls, `cmd.${label.replace(/ /g, ".")}`);
	}
	const full = `${label} ${sub}`;
	const rule = `cmd.${full.replace(/ /g, ".")}`;
	if (spec.custom && Object.hasOwn(spec.custom, sub)) return spec.custom[sub]!(c, rest, full);
	if (spec.subs && Object.hasOwn(spec.subs, sub)) return runSpec(c, spec.subs[sub]!, rest, full);
	let cls: CommandClass | undefined;
	if (has(spec.destructive, sub)) cls = "destructive";
	else if (has(spec.write, sub)) cls = "write";
	else if (has(spec.read, sub)) cls = "read";
	else if (has(spec.unknown, sub)) cls = "unknown";
	else if (HELP.test(sub)) cls = "read";
	else cls = spec.fallback ?? "unknown";
	if (cls !== "read" && has(spec.dryRun?.of, sub) && isDryRun(c.lits.slice(start), spec.dryRun!.words)) {
		return readWith(c.words.slice(rest), spec.options, full, F("read", `${rule}.dry-run`, `\`${full}\` runs as a dry run and changes nothing.`));
	}
	const base = said(full, cls, rule);
	const extra = spec.escalate?.(c, sub, rest, cls);
	return readWith(c.words.slice(rest), spec.options, full, extra ? [base, extra] : base);
}
/** Every dry-run word before `--` is one of the listed ones: the last one wins, and `--dry-run=none` is a real run. */
function isDryRun(lits: readonly (string | null)[], words: string): boolean {
	const end = lits.indexOf("--");
	const asked = lits.slice(0, end < 0 ? lits.length : end).filter((v): v is string => v !== null && (v.startsWith("--dry-run") || has(words, v)));
	return asked.length > 0 && asked.every((v) => has(words, v));
}

export const spec = (s: Spec, label?: string): Handler => {
	const handler: Handler = (c) => runSpec(c, s, 0, label ?? c.name);
	OWN_OPTIONS.set(handler, { tables: tablesOf(s), reads: readsOf(s) });
	return handler;
};

export const DEFAULT_DYN = "Make every target exact: write literal paths, unit and container names instead of variables, globs, $(...) or piped input.";
