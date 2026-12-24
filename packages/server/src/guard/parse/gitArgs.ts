import type { Word } from "../vendor/unbash/types.js";
import { literalArg, optionTable, parseOptions, type ParsedArgs } from "./argv.ts";

const GIT_GLOBAL_VALUED = ["C", "c", "git-dir", "work-tree", "namespace", "config-env", "shallow-file"];
const GIT_GLOBAL_OPTIONS = optionTable({
  short: "pvh",
  long: "bare paginate no-pager no-replace-objects no-lazy-fetch no-optional-locks no-advice literal-pathspecs glob-pathspecs noglob-pathspecs icase-pathspecs html-path man-path info-path help version",
  valued: GIT_GLOBAL_VALUED,
  attached: ["exec-path"],
}).concat([{ short: "P", long: "no-pager" }]);

export type GitInvocation = {
  kind: "parsed";
  globals: ParsedArgs;
  sub: string | null;
  args: Word[];
} | {
  kind: "uncertain";
  globals: ParsedArgs;
  word: Word;
};

export function parseGitInvocation(words: readonly Word[]): GitInvocation {
  const globals = parseOptions(words, GIT_GLOBAL_OPTIONS, { leading: true, singleValues: true });
  if (globals.kind === "uncertain") return { kind: "uncertain", globals: globals.prefix, word: globals.word };
  const [verb, ...args] = globals.operands;
  const sub = literalArg(verb);
  return verb && sub === null ? { kind: "uncertain", globals, word: verb } : { kind: "parsed", globals, sub, args };
}

const PATHSPEC_FILE = "pathspec-from-file";
const PATCH_VALUES = ["unified", "inter-hunk-context"];
const PATH_OPTIONS = `quiet pathspec-file-nul recurse-submodules no-recurse-submodules`;
const CHECKOUT_OPTIONS = `${PATH_OPTIONS} progress no-progress detach guess no-guess ignore-other-worktrees ignore-skip-worktree-bits overwrite-ignore no-overwrite-ignore merge`;

const GIT_SUB_OPTIONS = {
  reset: optionTable({ short: "pNq", long: `${PATH_OPTIONS} patch hard soft mixed merge keep intent-to-add refresh no-refresh`, valued: [PATHSPEC_FILE, ...PATCH_VALUES] }),
  clean: optionTable({ short: "dfinqxX", long: "force dry-run interactive quiet", valued: ["e exclude"] }),
  restore: optionTable({ short: "SWpq", long: `${PATH_OPTIONS} patch staged worktree progress no-progress ours theirs merge ignore-unmerged ignore-skip-worktree-bits overlay no-overlay`, valued: ["s source", "conflict", PATHSPEC_FILE, ...PATCH_VALUES] }),
  rm: optionTable({ short: "fqnr", long: "force dry-run cached ignore-unmatch sparse quiet pathspec-file-nul", valued: [PATHSPEC_FILE] }),
  checkout: optionTable({ short: "dfqlmt2p3", long: `${CHECKOUT_OPTIONS} patch force ours theirs overlay no-overlay`, valued: ["b", "B", "orphan", "conflict", PATHSPEC_FILE, ...PATCH_VALUES], attached: ["track"] }),
  switch: optionTable({ short: "dfqmt", long: `${CHECKOUT_OPTIONS} force discard-changes`, valued: ["c create", "C force-create", "orphan", "conflict"], attached: ["track"] }),
  stash: optionTable({ short: "auKkqpS", long: "all include-untracked keep-index no-keep-index patch staged quiet index stat no-stat only-untracked name-only pathspec-file-nul", valued: ["m message", PATHSPEC_FILE] }),
  push: optionTable({
    short: "fudqnv46",
    long: "all branches mirror delete prune tags follow-tags atomic no-atomic dry-run porcelain force no-force force-if-includes no-force-if-includes no-force-with-lease set-upstream progress no-progress thin no-thin verify no-verify quiet verbose ipv4 ipv6",
    valued: ["o push-option", "repo", "receive-pack", "exec", "recurse-submodules"],
    attached: ["force-with-lease", "signed"],
  }),
  pull: optionTable({
    short: "qv46nfaAtkpP", long: "quiet verbose progress no-progress no-rebase all append force keep no-tags tags prune prune-tags dry-run verify no-verify no-edit edit no-commit commit squash no-squash ff no-ff ff-only autostash no-autostash allow-unrelated-histories update-shallow unshallow set-upstream",
    valued: ["s strategy", "X strategy-option", "depth", "deepen", "shallow-since", "shallow-exclude", "upload-pack", "server-option", "jobs", "refmap", "filter", "o"],
    attached: ["r rebase", "recurse-submodules", "gpg-sign", "log"],
  }),
  commit: optionTable({
    short: "aqvens", long: "amend no-edit edit no-verify verify reset-author no-post-rewrite dry-run allow-empty allow-empty-message short long porcelain branch status no-status quiet verbose all include only interactive patch signoff no-signoff",
    valued: ["m message", "F file", "C reuse-message", "c reedit-message", "t template", "author", "date", "cleanup", "fixup", "squash", PATHSPEC_FILE],
    attached: ["S gpg-sign", "u untracked-files"],
  }),
  branch: optionTable({ short: "aDrvldfmcCMq", long: "all remotes verbose list show-current no-color delete force move copy create-reflog edit-description no-track unset-upstream ignore-case column no-column",
    valued: ["u set-upstream-to", "format", "sort", "points-at", "abbrev"],
    attached: ["color", "track", "contains", "no-contains", "merged", "no-merged"],
  }),
  config: optionTable({ short: "lz", long: "global system local worktree list null show-origin show-scope get get-all get-regexp get-urlmatch add replace-all unset unset-all rename-section remove-section includes no-includes bool int bool-or-int path expiry-date fixed-value name-only",
    valued: ["f file", "type", "blob", "default"],
  }),
  gc: optionTable({ short: "q", long: "aggressive auto quiet force keep-largest-pack no-prune", attached: ["prune"] }),
  "update-ref": optionTable({ short: "dz", long: "stdin no-deref create-reflog batch-updates", valued: ["m"] }),
};

/** Git accepts unique long prefixes in parse-options subcommands, not in global dispatch. */
export function parseGitSubOptions(sub: string | null, words: readonly Word[]) {
  if (!sub || !Object.hasOwn(GIT_SUB_OPTIONS, sub)) return null;
  return parseOptions(words, GIT_SUB_OPTIONS[sub as keyof typeof GIT_SUB_OPTIONS], { prefixes: true, dynamicOperands: true, singleValues: true });
}