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
