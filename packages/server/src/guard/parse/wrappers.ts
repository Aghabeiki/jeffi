import type { Word } from "../vendor/unbash/types.js";
import { wordText } from "./ast.ts";
import { COREUTILS_INFO, literalArg, optionTable, parseOptions } from "./argv.ts";

export const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
export const OTHER_SHELLS = new Set(["ash", "fish", "mksh"]);
/** Shells that are not parsed as bash or sh: what they are given cannot be checked. */
export const FOREIGN_SHELLS = new Set(["zsh", "ksh", "mksh", "fish"]);
export const SUDO_LIKE = new Set(["sudo", "doas", "run0", "pkexec"]);
export const SU_LIKE = new Set(["su", "runuser"]);
export const BUSYBOX_LIKE = new Set(["busybox", "toybox"]);
/** Programs the classifier hands to their own runner (they run, watch or trace another command, or evaluate text). */
export const RUNNERS = { time: "time", watch: "watch", strace: "strace", eval: "eval", xargs: "xargs" } as const;
/** Wrappers that run another command in a way the guard does not model. */
export const OPAQUE_WRAPPERS = new Set(["flock", "chrt", "taskset", "unshare", "systemd-run", "nsenter", "script", "chroot", "setsid", "setpriv", "runcon", "firejail", "bwrap", "sg", "newgrp", "parallel", "dbus-launch", "xvfb-run", "faketime", "proxychains", "proxychains4", "torsocks", "tsocks", "ltrace", "valgrind", "gdb", "catchsegv", "unbuffer", "rlwrap", "fakeroot", "nocache", "cgexec", "numactl", "prlimit", "su-exec", "gosu", "chpst", "s6-setuidgid", "start-stop-daemon", "daemonize", "ssh-agent", "dbus-run-session", "with-contenv", "tini", "dumb-init"]);
const WRAPPER_OPTIONS = {
  env: optionTable({ long: `${COREUTILS_INFO} list-signal-handling`,
    valued: ["u unset", "C chdir", "S split-string", "a argv0"],
    attached: ["block-signal", "default-signal", "ignore-signal"],
  }).concat([{ short: "i", long: "ignore-environment" }, { short: "0", long: "null" }, { short: "v", long: "debug" }]),
  timeout: optionTable({ short: "v", long: `${COREUTILS_INFO} preserve-status foreground verbose`, valued: ["s signal", "k kill-after"] }),
  nice: optionTable({ long: COREUTILS_INFO, valued: ["n adjustment"] }),
  ionice: optionTable({ short: "thV", long: "ignore help version", valued: ["c class", "n classdata", "p pid", "P pgid", "u uid"] }),
  stdbuf: optionTable({ long: COREUTILS_INFO, valued: ["i input", "o output", "e error"] }),
  xargs: optionTable({ short: "0oprtx", long: `${COREUTILS_INFO} null open-tty interactive no-run-if-empty verbose exit show-limits`,
    valued: ["I", "E", "L max-lines", "n max-args", "P max-procs", "a arg-file", "d delimiter", "s max-chars", "process-slot-var"],
    attached: ["i replace", "l", "e eof"],
  }),
  nohup: optionTable({ long: COREUTILS_INFO }),
  builtin: optionTable({}),
  exec: optionTable({ short: "cl", valued: ["a"] }),
  command: optionTable({ short: "pvV" }),
};
export const envAssignment = (word: Word) => /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=/.exec(literalArg(word) ?? wordText(word));
const SH_OPTIONS = optionTable({ short: "abcefhikmnprstuvxBCEHPTlD", valued: ["o"] });
const BASH_OPTIONS = SH_OPTIONS.concat(optionTable({ long: "debugger dump-po-strings dump-strings help login noediting noprofile norc posix restricted verbose version", valued: ["O", "init-file", "rcfile"] }));

export function parseShellOptions(name: string, words: readonly Word[]) {
  return parseOptions(words, name === "bash" ? BASH_OPTIONS : SH_OPTIONS, { leading: true, plus: true, singleValues: true });
}

export function hasWrapperOptions(name: string): name is keyof typeof WRAPPER_OPTIONS {
  return Object.hasOwn(WRAPPER_OPTIONS, name);
}

export function parseWrapperOptions(name: string, words: readonly Word[]) {
  if (!hasWrapperOptions(name) || (name === "env" && !words.length)) return null;
  return parseOptions(words, WRAPPER_OPTIONS[name], {
    leading: true, prefixes: true, singleValues: true, endOptionsAt: name === "env" ? (word) => !!envAssignment(word) : undefined,
  });
}

/** Whether the program (a path or a name) runs other commands: a shell, a privilege or applet wrapper, an option-table wrapper, an opaque one, or a runner. */
export function runsOtherCommands(program: string): boolean {
  const name = program.slice(program.lastIndexOf("/") + 1);
  return [SHELLS, OTHER_SHELLS, SUDO_LIKE, SU_LIKE, BUSYBOX_LIKE, OPAQUE_WRAPPERS, new Set(Object.values(RUNNERS))].some((set) => set.has(name)) || hasWrapperOptions(name);
}
