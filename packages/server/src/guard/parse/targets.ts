import type { Word } from "../vendor/unbash/types.js";
import { isLiteral, syntheticWord } from "./ast.ts";
import { COREUTILS_INFO, hasUnquotedGlob, literalArg, optionTable, parseArgs, parseOptions, type ParsedArgs } from "./argv.ts";

const COPY_DESTINATION_OPTIONS = optionTable({ valued: ["t target-directory", "S suffix"], attached: ["backup"] })
  .concat([{ short: "T", long: "no-target-directory" }]);
const COPY_OPTIONS = {
  cp: COPY_DESTINATION_OPTIONS.concat(optionTable({
    short: "abdflHiLnpPRrsuvxZ", long: `${COREUTILS_INFO} archive attributes-only copy-contents debug dereference force interactive link no-clobber no-dereference one-file-system recursive remove-destination strip-trailing-slashes symbolic-link verbose`,
    valued: ["sparse", "no-preserve"], attached: ["context", "preserve", "reflink", "update"],
  })),
  mv: COPY_DESTINATION_OPTIONS.concat(optionTable({
    short: "bfinuvZ", long: `${COREUTILS_INFO} debug exchange force interactive no-clobber no-copy strip-trailing-slashes verbose`,
    attached: ["context", "update"],
  })),
  install: COPY_DESTINATION_OPTIONS.concat(optionTable({
    short: "bCcDdpsvZ", long: `${COREUTILS_INFO} compare debug directory preserve-timestamps preserve-context strip verbose`,
    valued: ["m mode", "o owner", "g group"], attached: ["context"],
  })),
  ln: COPY_DESTINATION_OPTIONS.concat(optionTable({
    short: "bdfiLnPrsv", long: `${COREUTILS_INFO} directory force interactive logical no-dereference physical relative symbolic verbose`,
  })),
};
const RSYNC_DELETE = "del delete delete-before delete-during delete-delay delete-after delete-excluded delete-missing-args";
const RSYNC_OPTIONS = optionTable({
  short: "0468aAbcCDdEFgHhIiJkKlLmnNOopPqRrSstUvWwxXyz",
  long: `${COREUTILS_INFO} ${RSYNC_DELETE} archive recursive dirs relative no-relative no-implied-dirs inplace append append-verify backup checksum dry-run existing ignore-existing ignore-missing-args force ignore-errors remove-source-files delay-updates partial progress no-inc-recursive inc-recursive links copy-links copy-dirlinks safe-links keep-dirlinks perms executability acls xattrs owner group devices specials times omit-dir-times omit-link-times hard-links numeric-ids one-file-system update ignore-times size-only sparse compress whole-file no-whole-file no-motd stats itemize-changes human-readable verbose quiet protect-args secluded-args old-args prune-empty-dirs from0 list-only`,
  valued: ["e rsh", "f filter", "B block-size", "exclude", "exclude-from", "include", "include-from", "timeout", "contimeout", "bwlimit", "max-size", "min-size", "max-delete", "suffix", "chmod", "chown", "usermap", "groupmap", "info", "debug", "out-format", "compress-level", "compress-choice", "checksum-choice", "skip-compress", "password-file", "port", "address"],
});
const SED_OPTIONS = optionTable({
  short: "nErsuz", long: `${COREUTILS_INFO} quiet silent debug follow-symlinks posix regexp-extended separate unbuffered zero-terminated sandbox`,
  valued: ["e expression", "f file", "l line-length"], attached: ["i in-place"],
});
const PERMISSION_OPTIONS = {
  chmod: optionTable({ short: "cfRv", long: `${COREUTILS_INFO} changes quiet silent recursive verbose preserve-root no-preserve-root`, valued: ["reference"] }),
  chown: optionTable({ short: "cfhHLPRv", long: `${COREUTILS_INFO} changes dereference no-dereference quiet silent recursive verbose preserve-root no-preserve-root`, valued: ["reference", "from"] }),
  chgrp: optionTable({ short: "cfhHLPRv", long: `${COREUTILS_INFO} changes dereference no-dereference quiet silent recursive verbose preserve-root no-preserve-root`, valued: ["reference"] }),
};
const CHMOD_MODE = /^-[rwxXstugo]+(?:,[ugoa]*[-+=][rwxXstugo]*)*$/;

export const basename = (s: string) => s.slice(s.lastIndexOf("/") + 1);

/** Base names of copy/move sources (for "into an existing directory"), or null if one isn't literal. */
function sourceNames(sources: readonly Word[]): string[] | null {
  const names: string[] = [];
  for (const w of sources) {
    if (!isLiteral(w) || hasUnquotedGlob(w)) return null;
    const v = String(w.value).replace(/\/+$/, "");
    names.push(basename(v) || v);
  }
  return names;
}

/** The words a mutating command changes (an unparseable command yields none: the classifier judges it elsewhere). */
export function extractTargets(name: string, words: readonly Word[]): Word[] {
  function checkedOptions(options: Parameters<typeof parseOptions>[1], literalOperand?: (text: string) => boolean): ParsedArgs | null {
    const parsed = parseOptions(words, options, { prefixes: true, dynamicOperands: true, singleValues: true, literalOperand });
    return parsed.kind === "uncertain" ? null : parsed;
  }

  switch (name) {
    case "rm":
    case "rmdir":
    case "unlink":
      return parseArgs(words).operands;
    case "shred":
      return parseArgs(words, { short: "ns", long: ["iterations", "size", "random-source"] }).operands;
    case "truncate":
      return parseArgs(words, { short: "sr", long: ["size", "reference"] }).operands;
    case "mv":
    case "cp":
    case "install":
    case "ln": {
      const a = checkedOptions(COPY_OPTIONS[name]);
      if (!a) return [];
      const symbolic = name === "ln" && (a.flags.has("s") || a.flags.has("symbolic"));
      if (name === "ln" && !symbolic && !(a.flags.has("f") || a.flags.has("force"))) return [];
      if (name === "install" && (a.flags.has("d") || a.flags.has("directory"))) return a.operands;
      const tdir = a.values.get("target-directory")?.at(-1);
      const sources = tdir ? a.operands : a.operands.slice(0, -1);
      const dest = tdir ?? (a.operands.length >= 2 ? a.operands.at(-1) : undefined);
      if (dest) {
        if (symbolic && sources.length !== 1) {
          const names = a.flags.has("no-target-directory") ? undefined : sourceNames(sources);
          if (names?.length === sources.length) return names.map((n) => syntheticWord(`${dest.value}/${n}`, dest));
        }
        return name === "mv" ? [...sources, dest] : [dest];
      }
      if (name === "ln" && a.operands.length === 1 && isLiteral(a.operands[0])) {
        const link = basename(a.operands[0]!.value.replace(/\/+$/, ""));
        return [syntheticWord(link, a.operands[0])];
      }
      return [];
    }
    case "rsync": {
      const a = checkedOptions(RSYNC_OPTIONS);
      if (!a) return [];
      const dest = a.operands.at(-1);
      if (!dest || a.operands.length < 2) return [];
      const remote = (w: Word) => /^[^/]*:/.test(literalArg(w) ?? "");
      const sources = a.operands.slice(0, -1);
      const out = a.flags.has("remove-source-files") ? sources.filter((w) => !remote(w)) : [];
      if (remote(dest)) return out; // remote destinations: the judge's call
      if (RSYNC_DELETE.split(" ").some((flag) => a.flags.has(flag))) return [...out, dest];
      return [...out, dest];
    }
    case "dd": {
      const out: Word[] = [];
      for (const w of words) {
        const value = literalArg(w);
        const field = (value ?? w.text).split("=", 1)[0];
        if (field === "of" && (value ?? w.text).startsWith("of=")) out.push(syntheticWord(w.value.slice(3), w));
      }
      return out;
    }
    case "chmod":
    case "chown":
    case "chgrp": {
      const a = checkedOptions(PERMISSION_OPTIONS[name], name === "chmod" ? (text) => CHMOD_MODE.test(text) : undefined);
      if (!a) return [];
      return a.values.has("reference") ? a.operands : a.operands.slice(1);
    }
    case "tee":
      return parseArgs(words).operands;
    case "sed": {
      const a = checkedOptions(SED_OPTIONS);
      if (!a || !a.flags.has("in-place")) return [];
      const scripted = a.values.has("expression") || a.values.has("file");
      return (scripted ? a.operands : a.operands.slice(1));
    }
    case "perl": {
      const inPlace = words.some((w) => isLiteral(w) && /^-[a-zA-Z]*i/.test(String(w.value)) && !String(w.value).startsWith("--"));
      if (!inPlace) return [];
      const a = parseArgs(words, { short: "eEIMm" });
      const scripted = a.values.has("e") || a.values.has("E");
      return (scripted ? a.operands : a.operands.slice(1));
    }
  }
  return [];
}
