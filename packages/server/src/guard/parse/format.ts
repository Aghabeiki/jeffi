// A shell command laid out for people (the approval card): one simple command per line, `|` `&&` `||` `;` opening the
// continuation lines, long option lists wrapped, comments dropped. Every token is a slice of the source, so nothing is
// rewritten: with the whitespace removed, the lines are the command. What is not laid out (compound commands, heredocs,
// a negation) keeps its own source lines as plain text, and a command that does not parse stays one plain line each.
import type { FormattedShell, ShellToken, ShellTokenKind } from "@jeffi/shared/protocol";
import type { AndOr, Command, PipelineNode, Word } from "../vendor/unbash/types.js";
import { parseScript } from "./ast.ts";

/** A line longer than this wraps before an option. */
const WRAP_AT = 80;
const WRAP_INDENT = "    ";
const CONTINUATION_INDENT = "  ";

/** `glued`: no space before it (the target of a redirection written without one: `>out`, `2>&1`). */
type Tok = ShellToken & { glued?: true };
type Line = Tok[];

const plainLines = (text: string): Line[] => text.split("\n").map((l) => [{ text: l, kind: "plain" }]);
const lineText = (line: readonly ShellToken[]): string => line.map((t) => t.text).join("");

/** The kind of one word as written (`text` is its source). */
function wordKind(text: string): ShellTokenKind {
	if (/^--?[^\s"'$`]/.test(text) || text === "-" || text === "--") return "option";
	if (/^\$?["']/.test(text)) return "string";
	if (/[$`]/.test(text)) return "expansion";
	if (/["']/.test(text)) return "string";
	if (/^(?:[~/]|\.{1,2}\/)/.test(text) || (text.includes("/") && !/\s/.test(text))) return "path";
	return "plain";
}

/** Tokens of a simple command in source order, each a source slice: assignments, the program, arguments and redirections. */
function commandTokens(source: string, cmd: Command): Tok[] {
	const tokens: Tok[] = [];
	const parts: Array<Command["prefix"][number] | Command["suffix"][number]> = [...cmd.prefix];
	const nameAt = parts.length;
	parts.push(...cmd.suffix);
	if (cmd.name !== undefined) tokens.push({ text: source.slice(cmd.name.pos, cmd.name.end), kind: "program" });
	const before: Tok[] = [];
	const after: Tok[] = [];
	for (const [index, part] of parts.entries()) {
		const out = index < nameAt ? before : after;
		if (part.type === "Assignment") {
			const text = source.slice(part.pos, part.end);
			out.push({ text, kind: /[$`]/.test(text) ? "expansion" : "plain" });
		} else if (part.type === "Redirect" || part.type === "HereString") {
			const target: Word | undefined = "target" in part ? part.target : undefined;
			if (target === undefined) {
				out.push({ text: source.slice(part.pos, part.end).trim(), kind: "operator" });
				continue;
			}
			const head = source.slice(part.pos, target.pos);
			const text = source.slice(target.pos, target.end);
			const kind = wordKind(text);
			out.push({ text: head.trim(), kind: "operator" }, { text, kind: kind === "plain" ? "path" : kind, ...(head.endsWith(" ") ? {} : { glued: true as const }) });
		} else {
			const text = source.slice(part.pos, part.end);
			out.push({ text, kind: wordKind(text) });
		}
	}
	return [...before, ...tokens, ...after];
}

/** One simple command as lines: on one line when it fits, else wrapped before an option group (4 spaces in). */
function commandLines(tokens: readonly Tok[]): Line[] {
	// The words up to the first option stay with the program; each option and the words after it form a group.
	const groups: Tok[][] = [[]];
	for (const token of tokens) {
		if (token.kind === "option" && groups[groups.length - 1]!.length > 0) groups.push([token]);
		else groups[groups.length - 1]!.push(token);
	}
	const space = (t: Tok, first: boolean): ShellToken => ({ text: t.glued === true || first ? t.text : ` ${t.text}`, kind: t.kind });
	const lines: Line[] = [[]];
	for (const [index, group] of groups.entries()) {
		const current = lines[lines.length - 1]!;
		const width = group.reduce((n, t) => n + t.text.length + 1, 0);
		if (index > 0 && lineText(current).length + width > WRAP_AT) {
			lines.push(group.map((t, i) => (i === 0 ? { text: `${WRAP_INDENT}${t.text}`, kind: t.kind } : space(t, false))));
		} else current.push(...group.map((t, i) => space(t, i === 0 && current.length === 0)));
	}
	return lines;
}

/** `op` opens the first line of `lines`, indented. */
function lead(lines: Line[], op: string): Line[] {
	const [first = [], ...rest] = lines;
	return [[{ text: `${CONTINUATION_INDENT}${op}`, kind: "operator" }, ...first.map((t, i) => (i === 0 ? { ...t, text: ` ${t.text}` } : t))], ...rest];
}

/** A statement cut into its simple commands, each with the operator that leads it (none for the first). */
type Leaf = { op?: string; node: PipelineNode };
function leaves(n: PipelineNode | AndOr): Leaf[] {
	if (n.type === "AndOr") return n.commands.flatMap((c, i) => leaves(c).map((leaf, k) => (i > 0 && k === 0 ? { ...leaf, op: n.operators[i - 1]! } : leaf)));
	if (n.type === "Pipeline") return n.commands.map((c, i) => (i > 0 ? { node: c, op: n.operators[i - 1]! } : { node: c }));
	return [{ node: n }];
}

/** A token holding line breaks (a quoted multi-line argument) becomes one token per line, so the lines count as lines. */
function splitBreaks(line: Line): Line[] {
	const out: Line[] = [[]];
	for (const token of line) {
		const [head, ...rest] = token.text.split("\n");
		out[out.length - 1]!.push({ ...token, text: head! });
		for (const text of rest) out.push([{ ...token, text }]);
	}
	return out;
}

/** A heredoc anywhere makes the statement run past its own line: leave the whole command as written. */
const hasHeredoc = (command: string): boolean => /<<-?\s*['"\\]?\w/.test(command.replace(/<<<[^\n]*/g, ""));

/** The command laid out; unparseable or heredoc scripts come back as their own lines, plain. */
export function formatShell(command: string): FormattedShell {
	if (command.trim() === "" || hasHeredoc(command)) return { lines: plainLines(command) };
	try {
		const script = parseScript(command);
		if ((script.errors?.length ?? 0) > 0 || script.source !== undefined) return { lines: plainLines(command) };
		const lines: Line[] = [];
		let previousEnd = 0;
		for (const [i, st] of script.commands.entries()) {
			const gap = command.slice(previousEnd, st.pos).replace(/#[^\n]*/g, "");
			const own: Line[] = [];
			const semicolon = i > 0 && gap.includes(";");
			for (const [k, leaf] of leaves(st.command).entries()) {
				const laid = leaf.node.type === "Command" ? commandLines(commandTokens(command, leaf.node)) : plainLines(command.slice(leaf.node.pos, leaf.node.end));
				const op = leaf.op ?? (k === 0 && semicolon ? ";" : undefined);
				own.push(...(op === undefined ? laid : lead(laid, op)).flatMap(splitBreaks));
			}
			if (st.background === true) own[own.length - 1]!.push({ text: " &", kind: "operator" });
			lines.push(...own);
			previousEnd = st.end;
		}
		// What follows the last statement (`;`, as in `find … -exec rm {} ;`) is part of the command.
		const tail = command.slice(previousEnd).replace(/#[^\n]*/g, "").trim();
		if (tail !== "" && lines.length > 0) lines[lines.length - 1]!.push({ text: ` ${tail}`, kind: "operator" });
		return { lines: lines.length > 0 ? lines : plainLines(command) };
	} catch {
		// A script the parser rejects outright is shown as typed.
		return { lines: plainLines(command) };
	}
}

/**
 * The layout of `command` with every token redacted. Redacting token by token can miss a secret that spans words, so the
 * result must equal the redaction of the whole text (and of the command as typed, ignoring whitespace) or it falls back
 * to the redacted command as plain lines: never weaker than the redacted summary.
 */
export function formatRedacted(command: string, redact: (text: string) => string): FormattedShell {
	const laid = formatShell(command);
	const shown = laid.lines.map((line) => line.map((t) => ({ ...t, text: redact(t.text) })));
	const squash = (text: string) => text.replace(/\s+/g, "");
	const original = laid.lines.map(lineText).join("\n");
	const shownText = shown.map(lineText).join("\n");
	if (shownText === redact(original) && (command.includes("#") || squash(shownText) === squash(redact(command)))) return { lines: shown };
	return { lines: plainLines(redact(command)) };
}
