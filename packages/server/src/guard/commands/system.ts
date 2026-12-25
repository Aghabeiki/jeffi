import { classifyPath } from "../paths.ts";
import type { Handler } from "./spec.ts";
import { DEFAULT_DYN, F, HINT, fed, hasExact, hasFlag, isListed, operands, operandsOf, optValue } from "./spec.ts";
import { HANDLER_READS, READ_VERBS } from "./tables.ts";

const valid = (words: readonly (string | null)[], pattern: RegExp) => words.every((v) => v !== null && pattern.test(v));
export const kill: Handler = (c) => {
	const { lits } = c;
	// `-l` lists only when it comes first and names signals: `kill -9 PID -l` kills.
	if (/^(?:-l|-L|--list|--table)$/.test(lits[0] ?? "") && valid(lits.slice(1), /^\w+$/)) return F("read", "cmd.kill.list", "`kill -l` only lists signals.");
	let i = 0;
	let probe = false;
	let signal = "TERM";
	if (lits[0] === "-s" || lits[0] === "-n" || lits[0] === "--signal") {
		signal = (lits[1] ?? "").toUpperCase().replace(/^SIG/, "");
		probe = lits[1] === "0";
		i = 2;
	} else if (lits[0] && /^-[A-Za-z0-9+]+$/.test(lits[0])) {
		signal = lits[0].slice(1).toUpperCase().replace(/^SIG/, "");
		probe = lits[0] === "-0";
		i = 1;
	}
	if (lits[i] === "--") i++;
	const targets = lits.slice(i);
	if (probe && targets.every((v) => v === null || /^(?:\d+|%\w+)$/.test(v))) return F("read", "cmd.kill.probe", "`kill -0` only checks that a process exists.");
	const gentle = /^(?:HUP|1|USR1|10|USR2|12|CONT|18|WINCH|28|ALRM|14)$/.test(signal);
	if (targets.some((v) => v === "-1") || (targets.includes("1") && !gentle)) return F("destructive", "cmd.kill.init", "Signalling PID 1 or -1 hits init or every process.", "Signal one exact service PID, or use systemctl.");
	return F("write", "cmd.kill", "`kill` signals a process.", "Prefer `systemctl restart <unit>` for services.");
};
export const power = (verb: string): Handler => (c) => (c.lits.length && valid(c.lits, /^--(?:help|version|show)$/) ? F("read", `cmd.${verb}.help`, `\`${verb} ${c.lits.join(" ")}\` only prints.`) : c.lits.some((v) => v === "-c" || v === "--cancel") ? F("write", `cmd.${verb}.cancel`, `\`${verb} -c\` cancels a scheduled shutdown.`) : c.lits.some((v) => v === "--help" || v === "--version") ? F("read", `cmd.${verb}.help`, `\`${verb} --help\` prints help.`) : F("destructive", `cmd.${verb}`, `\`${verb}\` takes the host down.`, "Ask the owner to schedule a reboot."));
export const init: Handler = (c) => (c.lits.length === 1 && /^[0156sS]$/.test(c.lits[0] ?? "") ? F("destructive", `cmd.${c.name}.runlevel`, `\`${c.name} ${c.lits[0]}\` halts, reboots or isolates the host.`, "Ask the owner.") : c.lits[0] === "q" || c.lits[0] === "Q" || c.lits[0] === "u" ? F("write", `cmd.${c.name}.reload`, `\`${c.name} ${c.lits[0]}\` reloads init.`) : F("unknown", `cmd.${c.name}`, `This \`${c.name}\` call is not one the guard knows.`, HINT.unknown));
export const getent: Handler = (c) => {
	const ops = operandsOf(c.words, HANDLER_READS.getent!);
	if (ops.includes("shadow") || ops.includes("gshadow")) return F("unknown", "path.secret-read", "`getent shadow` prints password hashes.", "Use `chage -l <user>` or `passwd -S <user>` for account status.");
	return isListed(READ_VERBS.getent, ops) ? F("read", "cmd.getent", "`getent` only reads name databases.") : F("unknown", "cmd.getent", "This `getent` database is not one the guard knows.", "Ask for one of `passwd`, `group`, `hosts` or `services`.");
};
export const passwd: Handler = (c) => {
	const names = c.lits.filter((v) => v === null || !v.startsWith("-"));
	const status = c.lits.some((v) => v !== null && /^(?:--status|-a?Sa?)$/.test(v));
	return status && names.length <= 1 && c.lits.every((v) => v === null || !v.startsWith("-") || /^(?:--status|--all|-a|-a?Sa?)$/.test(v)) ? F("read", "cmd.passwd.status", "`passwd -S` only shows account status.") : F("write", "cmd.passwd", "`passwd` changes an account's password or lock state.");
};
export const chage: Handler = (c) => (c.lits.length === 2 && (c.lits[0] === "-l" || c.lits[0] === "--list") ? F("read", "cmd.chage.list", "`chage -l` only lists password aging.") : F("write", "cmd.chage", "`chage` changes password aging."));
/** Only `-l`, with `-u <user>` or without: `-ulp FILE` installs FILE. */
const lists = (lits: readonly (string | null)[]) => /^(?:(?:-u (?!-)\S+ )?-l(?: -u (?!-)\S+)?|-lu (?!-)\S+)$/.test(lits.map((v) => v ?? "-").join(" "));
export const crontab: Handler = (c) => {
	if (c.lits.some((v) => v !== null && /^-[a-z]*r/.test(v))) return F("destructive", "cmd.crontab.remove", "`crontab -r` deletes the whole crontab.", "Show it with `crontab -l` and remove one exact line.");
	if (lists(c.lits)) return F("read", "cmd.crontab.list", "`crontab -l` only lists jobs.");
	if (c.lits.some((v) => v !== null && /^-[a-z]*e/.test(v))) return F("unknown", "cmd.crontab.edit", "`crontab -e` opens an editor.", "Write the new crontab to a file, show it, then install it with `crontab <file>`.");
	return F("write", "cmd.crontab.install", "This `crontab` call replaces the crontab.");
};


export const rm: Handler = (c) => {
	const recursive = hasFlag(c.lits, "-r", "-R", "--recursive");
	const ops = operands(c.lits).filter((v) => v !== "--");
	if (!recursive && ops.length && ops.every((v) => v !== null && /^\/(?:var\/)?tmp\/[^/]/.test(v) && !v.includes(".."))) return F("write", "cmd.rm.tmp", "`rm` deletes exact files under /tmp.");
	return F("destructive", recursive ? "cmd.rm.recursive" : "cmd.rm", `\`rm${recursive ? " -r" : ""}\` deletes files for good.`, "Move files aside (mv to a backup) or delete exact paths after listing them.");
};
const SYSTEM_TOP = /^\/(?:|etc|usr|var|bin|sbin|lib|lib32|lib64|boot|home|root|opt|srv|run|proc|sys|dev)\/?$|^\/(?:etc|usr|boot|bin|sbin|lib|lib64)\//;
export const perms: Handler = (c) => {
	const recursive = hasFlag(c.lits, "-R", "--recursive");
	const sys = operands(c.lits).find((v) => v !== null && SYSTEM_TOP.test(v.replace(/\/+$/, "/")) );
	if (recursive && sys) return F("destructive", `cmd.${c.name}.recursive-system`, `\`${c.name} -R ${sys}\` changes ownership or modes across a system tree.`, "Change the exact files that need it.");
	return F("write", `cmd.${c.name}`, `\`${c.name}\` changes file ownership or modes.`);
};
export const tee: Handler = (c) => (operands(c.lits).every((v) => v === "/dev/null" || v === "/dev/stdout" || v === "/dev/stderr") ? F("read", "cmd.tee.stdout", "`tee` without files only copies input to output.") : F("write", "cmd.tee", "`tee` writes its input to files."));
export const dd: Handler = (c) => (c.lits.some((v) => v !== null && v.startsWith("of=")) || c.lits.some((v) => v === null) ? F("write", "cmd.dd", "`dd of=` writes raw data to a file or device.") : F("read", "cmd.dd.read", "`dd` without of= only copies to stdout."));
export const tar: Handler = (c) => {
	const first = c.lits[0] ?? "";
	const mode = first.startsWith("-") || first.startsWith("--") ? null : first;
	const writes = hasFlag(c.lits, "-c", "--create", "-x", "--extract", "--get", "-r", "--append", "-u", "--update", "-A", "--delete", "--concatenate") || !!mode && /[cxruA]/.test(mode);
	// `host:file` is an archive on another machine, reached over rsh or ssh.
	if (!writes && c.lits.some((v) => /^(?:--file=|-[A-Za-z]*f)?[\w.@-]+:/.test(v ?? ""))) return F("unknown", "cmd.tar.remote", "`tar` opens an archive on another machine.", "Run `tar` on that host.");
	// Letters without a dash are options too: `tar tIf prog a.tar` runs prog.
	if (!writes && (mode === null ? hasFlag(c.lits, "-t", "--list") : /^[tzjJvf]*t[tzjJvf]*$/.test(mode))) return F("read", "cmd.tar.list", "`tar -t` only lists an archive.");
	if (writes) {
		const target = optValue(c.lits, "-C", "--directory");
		if (hasFlag(c.lits, "-x", "--extract") || (mode && mode.includes("x"))) return F("write", "cmd.tar.extract", `\`tar -x\` writes files${target ? ` under ${target}` : ""}.`);
		return F("write", "cmd.tar.create", "`tar -c` writes an archive.");
	}
	return F("unknown", "cmd.tar", "This tar mode is not one the guard knows.", HINT.unknown);
};
/** `-c` writes to the output; else only testing or listing reads, and `-d` or `-z` after it wins (`xz -t -d`). */
export const compressor: Handler = (c) => (hasFlag(c.lits, "-c", "--stdout", "--to-stdout") || (hasFlag(c.lits, "-t", "--test", "-l", "--list") && !hasFlag(c.lits, "-d", "--decompress", "-z", "--compress")) ? F("read", `cmd.${c.name}.stdout`, `\`${c.name} -c/-t/-l\` only reads.`) : F("write", `cmd.${c.name}`, `\`${c.name}\` replaces files with their (de)compressed version.`));
export const unzip: Handler = (c) => (hasFlag(c.lits, "-l", "-t", "-v", "-Z", "-p", "-z") ? F("read", "cmd.unzip.list", "This unzip mode only lists or tests.") : F("write", "cmd.unzip", "`unzip` extracts files."));
export const rsync: Handler = (c) => {
	const end = c.lits.indexOf("--");
	const before = end < 0 ? c.lits : c.lits.slice(0, end);
	if (hasFlag(before, "-n", "--dry-run") || hasExact(before, "--list-only")) return F("read", "cmd.rsync.dry-run", "`rsync --dry-run` changes nothing.");
	if (c.lits.some((v) => v !== null && /^--(?:del|delete(?:-\w+)?|remove-source-files)$/.test(v))) return F("destructive", "cmd.rsync.delete", "`rsync --delete` (or --remove-source-files) deletes files.", "Run it with --dry-run first and show the result.");
	return F("write", "cmd.rsync", "`rsync` copies files.");
};
export const sort: Handler = (c) => {
	const out = optValue(c.lits, "-o", "--output");
	if (out !== undefined) return out === null ? F("dynamic", "bash.dynamic-target", "sort writes to a path that is not exact.", DEFAULT_DYN) : classifyPath(out, "write", c.rules) ?? F("write", "cmd.sort.output", `\`sort -o\` writes \`${out}\`.`);
	if (hasExact(c.lits, "--compress-program")) return F("dynamic", "cmd.sort.compress-program", "`sort --compress-program` runs another program.", "Drop the option.");
	return F("read", "cmd.sort", "`sort` only prints sorted input.");
};
export const uniq: Handler = (c) => (operandsOf(c.words, HANDLER_READS.uniq!).length >= 2 ? F("write", "cmd.uniq.output", "`uniq IN OUT` writes its second operand.") : F("read", "cmd.uniq", "`uniq` only prints filtered input."));
export const fdisk = (name: string): Handler => (c) => {
	// To parted `-s` means "ask nothing", not "print a size".
	const lists = hasFlag(c.lits, "-l", "--list", "-V", "--version", "-h", "--help") || (name !== "parted" && hasFlag(c.lits, "-s", "--getsz"));
	let rest = operandsOf(c.words, HANDLER_READS[name]!);
	// `parted DEV [unit X] print [free|all]`: every command after the device is one of these.
	if (name === "parted" && !lists && rest.length > 1) {
		rest = rest.slice(1);
		if (rest[0] === "unit" && rest.length > 2) rest = rest.slice(2);
		if (/^print(?: (?:free|all|devices|list))?$/.test(rest.join(" "))) return F("read", "cmd.parted.list", "`parted … print` only lists partitions.");
	} else if (lists && (name !== "parted" || rest.length <= 1)) return F("read", `cmd.${name}.list`, `\`${name} -l\` only lists partitions.`);
	return F("destructive", `cmd.${name}`, `\`${name}\` rewrites partition tables.`, "Ask the owner to repartition disks.");
};
export const sysctl: Handler = (c) => (c.lits.some((v) => v !== null && (/^-[a-zA-Z]*[wp]$/.test(v) || /^--(?:write|load|system)/.test(v) || !v.startsWith("-") && v.includes("="))) ? F("write", "cmd.sysctl.set", "`sysctl -w/-p` changes kernel parameters.") : F("read", "cmd.sysctl", "`sysctl` without -w only reads kernel parameters."));
export const mount: Handler = (c) => (c.lits.every((v, i) => v !== null && (/^(?:-l|--show-labels|-h|--help|-V|--version|-t|--types|--types=.*)$/.test(v) || /^(?:-t|--types)$/.test(c.lits[i - 1] ?? ""))) ? F("read", "cmd.mount.list", "`mount` without a device only lists mounts.") : F("write", "cmd.mount", "`mount` attaches or changes a filesystem."));
export const date: Handler = (c) => (hasFlag(c.lits, "-s", "--set") || operandsOf(c.words, HANDLER_READS.date!).some((v) => v !== null && !v.startsWith("+")) ? F("write", "cmd.date.set", "`date` with `-s` or a bare number changes the system clock.") : F("read", "cmd.date", "`date` prints the time."));
export const hostname: Handler = (c) => (operandsOf(c.words, HANDLER_READS.hostname!).length || hasExact(c.lits, "-F", "--file", "-b", "--boot") ? F("write", "cmd.hostname.set", "`hostname <name>` renames the host.") : F("read", "cmd.hostname", "`hostname` prints the host name."));
export const auditctl: Handler = (c) => {
	if (hasExact(c.lits, "-D") || c.lits.some((v, i) => v === "-e" && c.lits[i + 1] === "0")) return F("destructive", "cmd.auditctl.disable", "This disables auditing or deletes every audit rule.", "Never disable the audit trail; ask the owner.");
	if (c.lits.length && c.lits.every((v) => v === "-l" || v === "-s" || v === "-v" || v === "-h" || v === "--help")) return F("read", "cmd.auditctl.list", "`auditctl -l/-s` only lists.");
	return F("write", "cmd.auditctl", "`auditctl` changes audit rules.");
};
export const setenforce: Handler = (c) => (c.lits[0] === "0" || c.lits[0]?.toLowerCase() === "permissive" ? F("destructive", "cmd.setenforce.permissive", "`setenforce 0` turns SELinux enforcement off.", "Fix the denial with a targeted policy instead.") : F("write", "cmd.setenforce", "`setenforce` changes SELinux mode."));
export const openssl: Handler = (c) => {
	const sub = c.lits[0];
	if (!sub) return F("unknown", "cmd.openssl.interactive", "`openssl` without a command is interactive.", "Name the openssl command.");
	const outFile = optValue(c.lits, "-out", "-keyout");
	if (outFile !== undefined) return outFile === null ? F("dynamic", "bash.dynamic-target", "openssl writes to a path that is not exact.", DEFAULT_DYN) : classifyPath(outFile, "write", c.rules) ?? F("write", "cmd.openssl.out", `openssl writes \`${outFile}\`.`);
	if (sub === "s_client" && fed(c.stdin)) return F("unknown", "cmd.openssl.s_client-input", "`openssl s_client` sends its input to the server.", "End the command with `</dev/null` and pipe nothing into it.");
	if (isListed(READ_VERBS.openssl, [sub]) && !(sub === "req" && hasExact(c.lits, "-new", "-x509", "-newkey"))) return F("read", `cmd.openssl.${sub}`, `\`openssl ${sub}\` only reads or prints.`);
	if (/^(?:rsa|pkey|ec|pkcs12|dsa|genrsa|genpkey|gendsa|ecparam|enc|base64|passwd|rsautl|pkeyutl|smime|cms|kdf|mac)$/.test(sub)) return F("write", `cmd.openssl.${sub}`, `\`openssl ${sub}\` handles key material.`, HINT.write);
	return F("write", `cmd.openssl.${sub}`, `\`openssl ${sub}\` may create keys or files.`, HINT.write);
};
export const sshKeygen: Handler = (c) => (c.lits.some((v) => v !== null && /^-(?:[lFBLDy]|[lFBy]+f)$/.test(v)) && !c.lits.some((v) => v === "-R" || v === "-p" || v === "-c") ? F("read", "cmd.ssh-keygen.inspect", "This ssh-keygen call only prints fingerprints or keys' public parts.") : F("write", "cmd.ssh-keygen", "`ssh-keygen` creates or changes keys or known_hosts."));
export const vault: Handler = (c) => {
	const ops = c.lits.filter((v) => v === null || !v.startsWith("-"));
	const [a, b] = ops;
	if (isListed(READ_VERBS.vault, ops)) return F("read", "cmd.vault.status", "This vault command only reads metadata.");
	if (a === "read" || a === "print" || a === "token" || (a === "kv" && b === "get") || a === "unwrap" || (a === "operator" && /^(?:generate-root|unseal|rekey)$/.test(b ?? ""))) return F("unknown", "cmd.vault.secret-read", "This vault command reveals secret values.", "Use the secret where it is needed without printing it; ask the owner.");
	if (a === "delete" || (a === "kv" && (b === "delete" || b === "destroy" || b === "metadata")) || (a === "operator" && b === "seal") || (a && /^(?:secrets|auth|audit)$/.test(a) && b === "disable")) return F("destructive", `cmd.vault.${a}`, "This vault command deletes secrets, seals the vault or disables an engine or audit device.", HINT.destructive);
	return F("write", `cmd.vault.${a ?? "unknown"}`, `\`vault ${a ?? ""}\` changes vault state.`, HINT.write);
};
export const secretManager = (show: RegExp): Handler => (c) => {
	const ops = c.lits.filter((v) => v === null || !v.startsWith("-"));
	if (ops.some((v) => v !== null && show.test(v)) || (c.name === "pass" && ops.length === 1 && !/^(?:ls|list|find|search|grep|git|init|insert|edit|generate|rm|mv|cp|help|version)$/.test(ops[0] ?? ""))) return F("unknown", `cmd.${c.name}.secret-read`, `\`${c.name}\` would print secret values.`, "Use the secret without printing it; ask the owner.");
	if (ops.every((v) => isListed(READ_VERBS[c.name], [v]))) return c.name === "bw" && ops.includes("list") ? F("unknown", "cmd.bw.list", "`bw list items` prints stored passwords.", "Ask the owner.") : F("read", `cmd.${c.name}.list`, `\`${c.name}\` only lists entry names.`);
	return F("write", `cmd.${c.name}`, `\`${c.name}\` changes the secret store.`, HINT.write);
};
const GPG_LISTS = /^(?:-k|-K|--list-keys|--list-secret-keys|--list-public-keys|--fingerprint|--list-sigs|--check-sigs|--verify)$/;
export const gpg: Handler = (c) => {
	if (hasExact(c.lits, "--export-secret-keys", "--export-secret-subkeys", "--export-ssh-key", "-d", "--decrypt", "--show-session-key")) return F("unknown", "cmd.gpg.secret", "This gpg call exports secret keys or decrypts secret material.", "Ask the owner.");
	// Without a listing option gpg acts on its operand: `gpg backup.gpg` writes `backup`.
	if (c.lits.every((v) => v !== null) && (c.lits.some((v) => GPG_LISTS.test(v!)) || c.lits.every((v) => v === "--version" || v === "--help"))) return F("read", "cmd.gpg.list", "This gpg call only lists or verifies.");
	return F("write", "cmd.gpg", "This gpg call changes keyrings or files.", HINT.write);
};
