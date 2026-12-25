import type { SyntaxNode, Word, WordPart } from "../vendor/unbash/types.js";

// Keep the live tree: the command, word and heredoc nodes expose lazy getters.
import { parse as parseScript } from "../vendor/unbash/parser.js";
export { parseScript };

export const EXPANSION_TYPES: ReadonlySet<SyntaxNode["type"]> = new Set([
  "SimpleExpansion", "ParameterExpansion", "CommandExpansion", "ArithmeticExpansion", "ProcessSubstitution",
]);

/** Read only documented child fields, including those exposed through lazy getters. */
export function astChildren(node: SyntaxNode): readonly (SyntaxNode | undefined)[] {
  const type = node.type;
  switch (type) {
    case "Script":
    case "CompoundList":
    case "Pipeline":
    case "AndOr":
      return node.commands;
    case "Statement":
    case "Negation":
    case "Time":
      return [node.command];
    case "Command":
      return [...node.prefix, node.name, ...node.suffix];
    case "If":
      return [node.clause, node.then, node.else];
    case "While":
      return [node.clause, node.body];
    case "For":
    case "Select":
      return [node.name, ...(node.wordlist ?? []), node.body];
    case "ArithmeticFor":
      return [node.initialize, node.test, node.update, node.body];
    case "Subshell":
    case "BraceGroup":
      return [node.body];
    case "Case":
      return [node.word, ...node.items];
    case "CaseItem":
      return [...node.pattern, node.body];
    case "Redirected":
      return [node.command, ...node.redirects];
    case "Function":
    case "Coproc":
      return [node.name, node.body];
    case "DoubleQuoted":
    case "LocaleString":
      if (!Array.isArray(node.parts)) throw new Error(`Missing word parts (${type})`);
      return node.parts;
    case "Word":
    case "ExtendedGlob":
    case "BraceExpansion":
    case "ArithmeticWord":
    case "HereDocBody":
      return node.parts ?? [];
    case "Assignment":
      return [node.index, node.value];
    case "ArrayValue":
      return node.elements;
    case "ParameterExpansion":
      return [node.index, node.operation];
    case "Default":
    case "Remove":
    case "CaseModification":
    case "Transform":
    case "ArithmeticUnary":
    case "TestUnary":
    case "TestNot":
      return [node.operand];
    case "Replace":
      return [node.pattern, node.replacement];
    case "Slice":
      return [node.offset, node.length];
    case "ArithmeticTernary":
      return [node.test, node.consequent, node.alternate];
    case "ArithmeticBinary":
    case "TestBinary":
    case "TestLogical":
      return [node.left, node.right];
    case "ArithmeticExpansion":
    case "ArithmeticGroup":
    case "ArithmeticCommand":
    case "TestGroup":
    case "TestCommand":
      return [node.expression];
    case "CommandExpansion":
    case "ProcessSubstitution":
    case "ArithmeticCommandExpansion":
      return [node.script];
    case "HereDoc":
      return [node.descriptor, node.delimiter, node.body];
    case "HereString":
    case "Redirect":
      return [node.descriptor, node.target];
    case "SimpleExpansion":
    case "Literal":
    case "SingleQuoted":
    case "AnsiCQuoted":
    case "Names":
    case "Unknown":
    case "FileDescriptor":
    case "FileDescriptorVariable":
    case "HereDocDelimiter":
      return [];
    default: {
      const unhandled: never = type;
      throw new Error(`Unrecognized shell AST node (${unhandled})`);
    }
  }
}

export function containsType(nodes: readonly (SyntaxNode | undefined)[] | undefined, types: ReadonlySet<SyntaxNode["type"]>): boolean {
  return nodes?.some((node) => node !== undefined && (types.has(node.type) || containsType(astChildren(node), types))) ?? false;
}

function literalPart(part: WordPart): boolean {
  if (!part || typeof part.text !== "string" || typeof part.pos !== "number" || typeof part.end !== "number") return false;
  switch (part.type) {
    case "Literal":
    case "SingleQuoted":
    case "AnsiCQuoted":
      return typeof part.value === "string";
    case "DoubleQuoted":
    case "LocaleString":
      return literalParts(part.parts);
    case "BraceExpansion":
    case "ExtendedGlob":
      // Globs and braces are still checked separately for path targets.
      return "parts" in part && (part.parts === undefined || literalParts(part.parts));
    default:
      return false;
  }
}

function literalParts(parts: readonly WordPart[] | undefined): boolean {
  return Array.isArray(parts) && parts.every(literalPart);
}

/** True for a known word without substitutions. Bare words have a parts getter that returns undefined. */
export function isLiteral(word: Word | SyntheticWord | null | undefined): boolean {
  if (word?.type !== "Word" || typeof word.text !== "string" || typeof word.value !== "string"
    || typeof word.pos !== "number" || typeof word.end !== "number" || !("parts" in word)) return false;
  if ("unresolved" in word && word.unresolved) return false;
  if ("origin" in word && word.origin) return isLiteral(word.origin);
  const parts = word.parts;
  return parts === undefined || literalParts(parts);
}

export function literalValue(word: Word | null | undefined): string | null {
  return word && isLiteral(word) ? word.value : null;
}

/** Cooked prefix before the first expansion, used only to prove a fixed option or URL authority. */
export function literalPrefix(word: Word | SyntheticWord): string {
  const prefix = (parts: readonly WordPart[]): { text: string; complete: boolean } => {
    let text = "";
    for (const part of parts) {
      switch (part.type) {
        case "Literal": case "SingleQuoted": case "AnsiCQuoted": text += part.value; break;
        case "DoubleQuoted": case "LocaleString": {
          const nested = prefix(part.parts);
          text += nested.text;
          if (!nested.complete) return { text, complete: false };
          break;
        }
        default: return { text, complete: false };
      }
    }
    return { text, complete: true };
  };
  if (!word.parts) return literalValue(word) ?? "";
  const text = prefix(word.parts).text;
  // Synthetic option values retain the original parts; strip the cooked option prefix.
  const offset = "origin" in word && word.origin ? word.origin.value.length - word.value.length : 0;
  return text.slice(Math.max(0, offset));
}

export const wordText = (word: { readonly text: string } | null | undefined) => word?.text ?? "";

interface SyntheticWord extends Word {
  readonly origin?: Word;
  readonly unresolved?: boolean;
}

/** Generated argv is treated as unquoted, retaining the original span and any nonliteral parts. */
export function syntheticWord(value: string, origin?: Word, unresolved = false): SyntheticWord {
  return {
    type: "Word", text: value, value, pos: origin?.pos ?? 0, end: origin?.end ?? value.length, origin, unresolved,
    get parts() { return origin && !isLiteral(origin) ? origin.parts : undefined; },
  };
}

/**
 * The plain forms of the shell that may run without asking. Anything else is refused or asked, whatever it holds.
 * `[[ ]]`, `<(…)`, `<<<` and the like are left out: each has a plain spelling, and /bin/sh reads them differently.
 */
export const READ_FORM: ReadonlySet<SyntaxNode["type"]> = new Set<SyntaxNode["type"]>([
  "Script", "Statement", "Command", "Word", "Literal", "SingleQuoted", "DoubleQuoted", "Pipeline", "AndOr", "Redirect",
  "Redirected", "FileDescriptor", "CommandExpansion", "SimpleExpansion", "ParameterExpansion", "ArithmeticExpansion",
  "Assignment", "For", "If", "While", "CompoundList", "Subshell", "BraceGroup", "Negation", "Time", "HereDoc",
  "HereDocBody", "HereDocDelimiter", "Case", "CaseItem",
]);

export interface OutsideForm {
  /** What is unusual, in words for the person. */
  what: string;
  /** The plain spelling, for the agent. */
  hint: string;
}

const outside = (what: string, hint: string): OutsideForm => ({ what, hint });
const ARRAYS = outside("an array or `+=`", "Use plain `name=value` words.");
const ARITHMETIC = outside("arithmetic on something that is not a plain number", "Write the number out, or use `$((…))` only on numbers the command sets itself.");
const SPELLINGS: Partial<Record<SyntaxNode["type"], OutsideForm>> = {
  TestCommand: outside("`[[ ]]`", "Use `[ ]`."),
  ArithmeticCommand: outside("`(( ))`", "Use `[ ]` and `$((…))`."),
  ArithmeticFor: outside("`for ((…))`", "Write the values out: `for i in 1 2 3`."),
  Function: outside("a function definition", "Write the commands out where they are needed."),
  ProcessSubstitution: outside("process substitution `<(…)`", "Use a pipe, or run the commands one by one."),
  HereString: outside("`<<<`", "Use `echo … | command`."),
  BraceExpansion: outside("brace expansion `{…}`", "Write the words out, or quote them."),
  ExtendedGlob: outside("an extended glob", "Write the names out."),
  AnsiCQuoted: outside("`$'…'` quoting", "Use plain quotes."),
  LocaleString: outside("`$\"…\"` quoting", "Use plain quotes."),
  Select: outside("`select`", "Write the commands out."),
  Coproc: outside("`coproc`", "Use a plain pipe."),
  ArrayValue: ARRAYS,
};

/**
 * Names in `$((…))`. Bash evaluates the text of such a variable as arithmetic, and a subscript in it runs, so each must
 * be a name this command sets to numbers and to nothing else, in any of its sources.
 */
export class Numbers {
  private readonly used = new Set<string>();
  private readonly set = new Set<string>();
  private readonly spoiled = new Set<string>(["_"]);

  assign(name: string, value: Word | undefined) {
    this.set.add(name);
    const parts = value?.parts;
    const number = /^\d+$/.test(literalValue(value) ?? "") || (parts?.length === 1 && parts[0]!.type === "ArithmeticExpansion");
    if (!number) this.spoiled.add(name);
  }

  /** A `for` name or an argument word: a command may give such a name any text (`read n`, `export n`). */
  spoil(word: string) {
    this.spoiled.add(word.replace(/[=[][\s\S]*$/, ""));
  }

  use(name: string) {
    this.used.add(name);
  }

  unproven(): OutsideForm | undefined {
    return [...this.used].some((name) => !this.set.has(name) || this.spoiled.has(name)) ? ARITHMETIC : undefined;
  }
}

/** `~` and `~/…` are the home folder; `~name`, `~+` and `~-` are other folders. */
const OTHER_TILDE = /(?:^|[=:])~(?![/:]|$)/;

function arithmeticOutside(text: string, numbers: Numbers): OutsideForm | undefined {
  if (!text.startsWith("$((")) return outside("`$[…]`", "Use `$((…))`.");
  // `$i` and `i` are the same number here, once `i` is proven to be one.
  const rest = text.slice(3, -2).replace(/\$(?=[A-Za-z_])/g, "").replace(/\b(?:\d+#\w+|0[xX][0-9a-fA-F]+|\d+)\b/g, " ").replace(/[=!<>]=/g, " ");
  // What is left may hold names and operators; `=`, `++` and `--` would set a variable.
  if (!/^[\w\s+\-*/%()<>!&|^~?:]*$/.test(rest) || /\+\+|--/.test(rest)) return ARITHMETIC;
  for (const name of rest.match(/[A-Za-z_]\w*/g) ?? []) numbers.use(name);
  return undefined;
}

/** What the form list says about one node, apart from its children. */
function ownOutside(node: SyntaxNode, numbers: Numbers): OutsideForm | undefined {
  if (!READ_FORM.has(node.type)) return SPELLINGS[node.type] ?? outside(`\`${node.type}\``, "Use plain commands.");
  switch (node.type) {
    case "Pipeline":
      return node.operators.includes("|&") ? outside("`|&`", "Write `2>&1 |`.") : undefined;
    case "Redirect":
      if (node.operator === "&>" || node.operator === "&>>") return outside("`&>`", "Write `>file 2>&1`.");
      return node.descriptor?.type === "FileDescriptorVariable" ? outside("a `{name}>` redirect", "Use a plain redirect.") : undefined;
    case "CaseItem":
      return node.terminator && node.terminator !== ";;" ? outside("`;&` or `;;&`", "End each case with `;;`.") : undefined;
    case "Assignment":
      if (node.name !== undefined) numbers.assign(node.name, node.value.type === "Word" ? node.value : undefined);
      if (node.index !== undefined || node.append) return ARRAYS;
      return node.value.type === "Word" && OTHER_TILDE.test(node.value.text) ? outside("`~name`", "Write the full path.") : undefined;
    case "ParameterExpansion":
      return node.index !== undefined || node.operation || node.prefix ? outside("`${…}` with an operator", "Use `$name`, or write the value out.") : undefined;
    case "ArithmeticExpansion":
      return "text" in node ? arithmeticOutside(node.text, numbers) : ARITHMETIC;
    case "For":
      numbers.spoil(literalValue(node.name) ?? "");
      return undefined;
    case "Command":
      for (const arg of node.suffix) {
        if (arg.type === "Word") numbers.spoil(arg.value);
        else if (arg.type === "Assignment" && arg.name !== undefined) numbers.spoil(arg.name);
      }
      return undefined;
    case "Word":
      return OTHER_TILDE.test(node.parts === undefined ? node.text : node.parts.map((part) => (part.type === "Literal" ? part.text : "_")).join("")) ? outside("`~name`", "Write the full path.") : undefined;
    default:
      return undefined;
  }
}

/** The first node of `tree` outside READ_FORM. The whole tree is read, so `numbers` sees every assignment. */
export function firstOutsideForm(tree: SyntaxNode, numbers: Numbers): OutsideForm | undefined {
  let first: OutsideForm | undefined;
  const visit = (node: SyntaxNode | undefined) => {
    if (!node) return;
    const own = ownOutside(node, numbers);
    first ??= own;
    // What is inside arithmetic was read above, as text.
    if (node.type !== "ArithmeticExpansion") for (const child of astChildren(node)) visit(child);
  };
  visit(tree);
  return first;
}
