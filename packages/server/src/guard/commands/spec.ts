import type { CommandClass } from "@jeffi/shared/protocol";
import type { Word } from "../vendor/unbash/types.js";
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
	/** Classify nested shell source (bash -c, ssh remote command, ...). */
	nested(source: string, what: string): void;
	/** Classify a wrapped argv as its own part (container exec, sudo, xargs, find -exec). */
	inner(words: readonly Word[], opts?: { extra?: Finding[]; inputArgs?: boolean; stdin?: Stdin }): void;
	markRemoteCode(): void;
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
export const operands = (lits: readonly (string | null)[]) => lits.filter((v) => v === null || !v.startsWith("-"));

export interface Globals {
	valued?: string;
	flags?: string;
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
	/** Flags that turn any subcommand into a dry run (read). */
	dryRun?: string;
	/** Escalate after the base class is known. */
	escalate?: (c: CmdCtx, sub: string, rest: number, cls: CommandClass) => Finding | null;
}

export const has = (list: string | undefined, sub: string) => !!list && list.split(/\s+/).includes(sub);
export const HELP = /^(?:-h|--help|-V|--version|-v|version|help|--usage)$/;

export function runSpec(c: CmdCtx, spec: Spec, start: number, label: string): Result {
	const found = findSub(c.lits, start, spec.globals);
	if (found.problem) return found.problem;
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
	if (cls !== "read" && spec.dryRun && spec.dryRun.split(/\s+/).some((f) => hasExact(c.lits.slice(start), f))) {
		return F("read", `${rule}.dry-run`, `\`${full}\` runs as a dry run and changes nothing.`);
	}
	const base = said(full, cls, rule);
	const extra = spec.escalate?.(c, sub, rest, cls);
	return extra ? [base, extra] : base;
}
export const spec = (s: Spec, label?: string): Handler => (c) => runSpec(c, s, 0, label ?? c.name);

export const DEFAULT_DYN = "Make every target exact: write literal paths, unit and container names instead of variables, globs, $(...) or piped input.";
