import type { CommandArgument, Word } from "../vendor/unbash/types.js";
import { isLiteral, literalPrefix, literalValue, syntheticWord } from "./ast.ts";

export const COREUTILS_INFO = "help version";

interface Option {
  short?: string;
  long?: string;
  valued?: "required" | "attached";
}

/** Each valued entry names a short, long, or aliased option (e.g. "n max-args"). */
export function optionTable({ short = "", long = "", valued = [], attached = [] }: {
  short?: string;
  long?: string;
  valued?: readonly string[];
  attached?: readonly string[];
}): Option[] {
  const names = /\S+/g;
  const valuedOption = (entry: string, arity: Option["valued"]): Option => {
    const [first = "", second] = entry.split(" ");
    return first.length === 1 ? { short: first, long: second, valued: arity } : { long: first, valued: arity };
  };
  return [
    ...Array.from(short, (s) => ({ short: s })),
    ...(long.match(names) ?? []).map((l) => ({ long: l })),
    ...valued.map((entry) => valuedOption(entry, "required")),
    ...attached.map((entry) => valuedOption(entry, "attached")),
  ];
}

/** GNU-style prefixes must resolve to one option; a full spelling always wins. */
export function longOption(name: string, options: readonly Option[], prefixes: boolean): Option | undefined {
  const exact = options.find((opt) => opt.long === name);
  if (exact || !prefixes || !name) return exact;
  const matches = options.filter((opt) => opt.long?.startsWith(name));
  return matches.length === 1 ? matches[0] : undefined;
}

export function globChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "*" || text[i] === "?" || (text[i] === "[" && text.indexOf("]", i + 2) >= 0)) return true;
  }
  return false;
}

export function hasUnquotedGlob(word: Word): boolean {
  if (!word.parts) return globChars(word.text);
  return word.parts.some((p) => p.type === "BraceExpansion" || p.type === "ExtendedGlob" || (p.type === "Literal" && globChars(p.text)));
}

/** A dispatch value may expand, but must not disappear or split into several argv entries. */
export function isSingleArg(word: Word): boolean {
  if (hasUnquotedGlob(word)) return false;
  if (!word.parts) return literalValue(word) !== null;
  return word.parts.every((part) => part.type === "Literal" || part.type === "SingleQuoted" || part.type === "AnsiCQuoted" ||
    ((part.type === "DoubleQuoted" || part.type === "LocaleString") && part.parts.every((child) => {
      switch (child.type) {
        case "SimpleExpansion": return child.text !== "$@";
        case "ParameterExpansion": return child.parameter !== "@" && !child.index && !child.operation && !child.prefix;
        default: return true;
      }
    })));
}

export function literalArg(word: Word | undefined): string | null {
  return word && !hasUnquotedGlob(word) ? literalValue(word) : null;
}

/** A suffix Assignment is still passed as an argv word outside assignment builtins. */
export function argvWords(args: readonly CommandArgument[]): Word[] {
  return args.map((arg) => {
    if (arg.type === "Word") return arg;
    if (arg.value.type !== "Word" || arg.index || arg.append) return syntheticWord(arg.text, undefined, true);
    const value = syntheticWord(`${arg.name}=${arg.value.value}`, arg.value);
    return { ...value, text: arg.text, pos: arg.pos, end: arg.end };
  });
}

export type ParsedArgs = {
  kind: "parsed";
  flags: Set<string>;
  values: Map<string, Word[]>;
  operands: Word[];
  /** Nonliteral words seen before an explicit end of options. */
  dynamic: Word[];
  options: { name: string; value?: Word }[];
  separator?: number;
  operandsBeforeSeparator?: number;
};

type ArgumentParse = ParsedArgs | { kind: "uncertain"; word: Word; prefix: ParsedArgs };

export function parseOptions(words: readonly Word[], options: readonly Option[], {
  leading = false, prefixes = false, dynamicOperands = false, dynamicAttached = false, plus = false, singleValues = false, endOptionsAt, literalOperand,
}: {
  leading?: boolean;
  prefixes?: boolean;
  dynamicOperands?: boolean;
  dynamicAttached?: boolean;
  plus?: boolean;
  singleValues?: boolean;
  endOptionsAt?: (word: Word) => boolean;
  literalOperand?: (text: string) => boolean;
} = {}): ArgumentParse {
  const flags = new Set<string>();
  const values = new Map<string, Word[]>();
  const operands: Word[] = [];
  const dynamic: Word[] = [];
  const matched: ParsedArgs["options"] = [];
  const add = (name: string, value: Word) => {
    values.set(name, [...(values.get(name) ?? []), value]);
    matched[matched.length - 1]!.value = value;
  };
  const parsed = (separator?: number, operandsBeforeSeparator?: number): ParsedArgs => ({
    kind: "parsed", flags, values, operands, dynamic, options: matched, separator, operandsBeforeSeparator,
  });
  const flag = (name: string) => { flags.add(name); matched.push({ name }); };
  const uncertain = (word: Word) => ({ kind: "uncertain" as const, word, prefix: parsed() });
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (endOptionsAt?.(word)) {
      operands.push(...words.slice(i));
      return parsed();
    }
    const literal = literalArg(word);
    // Recognize a literal option prefix even if its attached value is expanded.
    const fixed = literal === null && isSingleArg(word) ? literalPrefix(word) : "";
    const longAttached = /^--[\w-]+=/.test(fixed);
    const shortAttached = dynamicAttached && /^-[^-]/.test(fixed) && [...fixed.slice(1)].some((char) => options.some((opt) => opt.short === char && opt.valued));
    const text = literal ?? (longAttached || shortAttached ? word.value : null);
    if (text === null) {
      if (!dynamicOperands) return uncertain(word);
      dynamic.push(word);
      operands.push(word);
      continue;
    }
    if (text === "--") {
      const count = operands.length;
      operands.push(...words.slice(i + 1));
      return parsed(i, count);
    }
    if (literalOperand?.(text)) {
      operands.push(word);
      continue;
    }
    if (text.startsWith("--")) {
      const equals = text.indexOf("=");
      const opt = longOption(text.slice(2, equals < 0 ? undefined : equals), options, prefixes);
      if (!opt?.long || (equals >= 0 && !opt.valued)) return uncertain(word);
      flag(opt.long);
      if (equals >= 0) add(opt.long, syntheticWord(text.slice(equals + 1), word));
      else if (opt.valued === "required") {
        const value = words[++i];
        if (!value || (singleValues && !isSingleArg(value))) return uncertain(word);
        add(opt.long, value);
      }
      continue;
    }
    if (text.length > 1 && (text.startsWith("-") || (plus && text.startsWith("+")))) {
      for (let j = 1; j < text.length; j++) {
        const opt = options.find((entry) => entry.short === text[j]);
        if (!opt || (text[0] === "+" && text[j] === "c")) return uncertain(word);
        const name = (text[0] === "+" ? "+" : "") + (opt.long ?? opt.short);
        flag(name);
        if (!opt.valued) continue;
        const rest = text.slice(j + 1);
        if (rest) add(name, syntheticWord(rest, word));
        else if (opt.valued === "required") {
          const value = words[++i];
          if (!value || (singleValues && !isSingleArg(value))) return uncertain(word);
          add(name, value);
        }
        break;
      }
      continue;
    }
    if (leading) {
      operands.push(...words.slice(i));
      return parsed();
    }
    operands.push(word);
  }
  return parsed();
}

interface ArgSpec {
  /** short options that take a value (`-t DIR` or `-tDIR`) */
  short?: string;
  /** long options that take a value as the next word (`--target-directory DIR`); `--x=v` always works */
  long?: string[];
}

/** Collect flags and operands without requiring a complete option table. */
export function parseArgs(words: readonly Word[], spec: ArgSpec = {}): Pick<ParsedArgs, "flags" | "values" | "operands"> {
  const flags = new Set<string>();
  const values = new Map<string, Word[]>();
  const operands: Word[] = [];
  const add = (k: string, w: Word) => values.set(k, [...(values.get(k) ?? []), w]);
  let i = 0;
  for (; i < words.length; i++) {
    const w = words[i]!;
    const t = isLiteral(w) ? String(w.value) : "";
    if (t === "--") {
      i++;
      break;
    }
    if (t.startsWith("--") && t.length > 2) {
      const eq = t.indexOf("=");
      const name = eq >= 0 ? t.slice(2, eq) : t.slice(2);
      flags.add(name);
      if (eq >= 0) add(name, syntheticWord(t.slice(eq + 1), w));
      else if (spec.long?.includes(name) && i + 1 < words.length) add(name, words[++i]!);
      continue;
    }
    if (t.startsWith("-") && t.length > 1) {
      for (let j = 1; j < t.length; j++) {
        const c = t[j]!;
        flags.add(c);
        if (spec.short?.includes(c)) {
          const rest = t.slice(j + 1);
          if (rest) add(c, syntheticWord(rest, w));
          else if (i + 1 < words.length) add(c, words[++i]!);
          break;
        }
      }
      continue;
    }
    operands.push(w);
  }
  for (; i < words.length; i++) operands.push(words[i]!);
  return { flags, values, operands };
}
