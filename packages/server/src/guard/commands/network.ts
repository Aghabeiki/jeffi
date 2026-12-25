import { wordText } from "../parse/ast.ts";
import { literalArg, optionTable, parseOptions } from "../parse/argv.ts";
import { parseNetworkArgs } from "../parse/networkArgs.ts";
import { classifyPath, type Finding } from "../paths.ts";
import type { Handler } from "./spec.ts";
import { DEFAULT_DYN, F, HINT, findSub, hasExact, isListed } from "./spec.ts";
import { READ_VERBS } from "./tables.ts";

export const iptables: Handler = (c) => {
	const { lits, name } = c;
	const A = (re: RegExp) => lits.some((v) => v !== null && re.test(v));
	if (A(/^(?:-F|--flush|-X|--delete-chain)$/) || A(/^-[A-Za-z]*F[A-Za-z]*$/)) return F("destructive", "cmd.iptables.flush", `\`${name} -F/-X\` removes firewall rules wholesale.`, "Delete one exact rule with -D, after `iptables -S` shows it.");
	if (A(/^(?:-P|--policy)$/)) return F("destructive", "cmd.iptables.policy", `\`${name} -P\` changes a chain's default policy, which can lock out SSH.`, "Add an explicit ACCEPT for SSH first and ask the owner.");
	if (A(/^(?:-[AIDRNEZ]|--(?:append|insert|delete|replace|new-chain|rename-chain|zero))$/)) return F("write", "cmd.iptables.rule", `\`${name}\` adds, changes or deletes a firewall rule.`);
	if (A(/^(?:-L|--list|-S|--list-rules|-C|--check|-V|--version|-h|--help)$/) || A(/^-[nvxL]*L[nvx]*$/)) return F("read", "cmd.iptables.list", `\`${name} -L/-S\` only lists rules.`);
	return F("unknown", "cmd.iptables", `This \`${name}\` invocation is not one the guard knows.`, HINT.unknown);
};
export const nft: Handler = (c) => {
	const ops = c.lits.filter((v) => v === null || !v.startsWith("-"));
	// nft joins its arguments, so one word can hold a second command.
	if (c.lits.some((v) => v !== null && /[;\n]/.test(v))) return F("dynamic", "cmd.nft.joined", "A `;` or a new line joins several nft commands in one.", "Run one `nft list …` command at a time.");
	// An error in an included file is printed with the line, whatever the file is.
	if (c.lits.some((v) => v !== null && /\binclude\b/.test(v))) return F("unknown", "cmd.nft.include", "`include` makes nft read another file and print lines of it.", "Show the file with cat first.");
	if (hasExact(c.lits, "-c", "--check")) return F("read", "cmd.nft.check", "`nft -c` only checks syntax.");
	if (hasExact(c.lits, "-f", "--file")) return F("destructive", "cmd.nft.file", "`nft -f` loads a ruleset file, usually replacing the firewall.", "Check it with `nft -c -f <file>` first and ask the owner.");
	const verb = ops[0];
	if (isListed(READ_VERBS.nft, ops) && (verb !== undefined || hasExact(c.lits, "-v", "--version", "-h", "--help"))) return F("read", "cmd.nft.list", "`nft list` only lists rules.");
	if (verb === "flush" || verb === "delete" && (ops[1] === "table" || ops[1] === "chain")) return F("destructive", "cmd.nft.flush", `\`nft ${verb} ${ops[1] ?? ""}\` removes firewall rules wholesale.`, "Delete one exact rule by handle.");
	if (verb && /^(?:add|insert|replace|create|delete|destroy|reset|rename)$/.test(verb)) return F("write", "cmd.nft.rule", `\`nft ${verb}\` changes the firewall.`);
	return F("unknown", "cmd.nft", "This nft invocation is not one the guard knows.", HINT.unknown);
};
export const ufw: Handler = (c) => {
	const ops = c.lits.filter((v) => v === null || !v.startsWith("-"));
	const verb = ops[0];
	// `--dry-run reset`, `enable` and `disable` still rewrite files.
	if (hasExact(c.lits, "--dry-run") && /^(?:allow|deny|delete)$/.test(verb ?? "")) return F("read", "cmd.ufw.dry-run", "`ufw --dry-run` changes nothing.");
	if (isListed(READ_VERBS.ufw, ops)) return F("read", "cmd.ufw.status", "`ufw status` only reads.");
	if (verb === "enable" || verb === "disable" || verb === "reset" || verb === "default") return F("destructive", `cmd.ufw.${verb}`, `\`ufw ${verb}\` changes the whole firewall at once (and can lock out SSH).`, "Change one exact rule, and make sure SSH stays allowed.");
	return F("write", `cmd.ufw.${verb ?? "rule"}`, `\`ufw ${verb ?? ""}\` changes a firewall rule.`);
};
export const firewallCmd: Handler = (c) => {
	const opts = c.lits.filter((v): v is string => v !== null && v.startsWith("--"));
	if (opts.some((v) => /^--panic-on$|^--complete-reload$/.test(v))) return F("destructive", "cmd.firewall-cmd.panic", "This firewall-cmd option drops all traffic or resets connections.", HINT.destructive);
	if (opts.length && opts.every((v) => /^--(?:state|list-.*|get-.*|query-.*|info-.*|zone=.*|permanent|version|help|check-config)$/.test(v)) && opts.some((v) => !/^--(?:zone=.*|permanent)$/.test(v))) return F("read", "cmd.firewall-cmd.query", "This firewall-cmd call only queries.");
	return F("write", "cmd.firewall-cmd", "This firewall-cmd call changes the firewall.", HINT.write);
};

export const ip: Handler = (c) => {
	const found = findSub(c.lits, 0, { valued: "-n -netns -b -batch -rc -rcvbuf -l -loops -f -family", flags: "-4 -6 -B -0 -M -br -brief -s -stats -statistics -d -details -o -oneline -r -resolve -a -all -c -color -j -json -p -pretty -t -timestamp -ts -h -human -human-readable -V -Version -iec -N -Numeric" });
	if (found.problem) return found.problem;
	if (hasExact(c.lits, "-b", "-batch", "-n", "-netns")) return F("unknown", "cmd.ip.batch", "`ip -batch/-netns` runs commands the guard cannot see in full.", "Run each ip command directly.");
	const obj = found.sub;
	const rest = c.lits.slice(found.i + 1);
	if (!obj) return F("read", "cmd.ip.help", "`ip` without an object prints help.");
	if (obj === "netns" && rest[0] === "exec") {
		if (rest.slice(1).some((v) => v === null)) return F("dynamic", "bash.dynamic-args", "`ip netns exec` arguments are expanded.", "Write them literally.");
		c.inner(c.words.slice(found.i + 3));
		return F("read", "cmd.ip.netns-exec", "`ip netns exec` runs a command in a namespace; that command is classified separately.");
	}
	const verb = rest[0] ?? "show";
	if (verb === null) return F("dynamic", "bash.dynamic-subcommand", "The ip verb is expanded.", "Write it literally.");
	if (/^x(?:f(?:rm?)?)?$/.test(obj) && !/^p/.test(rest[0] ?? "")) return F("unknown", "cmd.ip.xfrm", "`ip xfrm state` and `monitor` print the IPsec keys.", "Use `ip xfrm policy`.");
	// `s` is `show` for an address or a route and `set` for a link.
	if (isListed(READ_VERBS.ip, [obj, ...rest])) return F("read", `cmd.ip.${obj}.show`, `\`ip ${obj} ${verb}\` only shows state.`);
	if (verb === "flush" || verb === "f" || ((obj === "link" || obj === "l") && rest.includes("down"))) return F("destructive", `cmd.ip.${obj}.${verb}`, `\`ip ${obj} ${verb}\` can drop the host's addresses, routes or links and cut off access.`, "Change one exact address or route, and keep the management interface up.");
	return F("write", `cmd.ip.${obj}.${verb}`, `\`ip ${obj} ${verb}\` changes network configuration.`, HINT.write);
};

/** `http(s)://`, `ftp(s)://`, or a host without a scheme that curl does not take for another protocol by its name. */
const WEB_URL = /^(?:(?:https?|ftps?):\/\/|(?!(?:dict|ldap|imap|smtp|pop3)\.)(?:[\w.-]+|\[[0-9a-f:.]+\])(?::\d+)?(?:[/?#]|$))/i;
export const curl: Handler = (c) => {
	const net = parseNetworkArgs("curl", c.words);
	const { parsed, args, urls } = net;
	if (parsed.kind === "uncertain") return F("unknown", "bash.unknown-option", `Cannot read the curl options at \`${wordText(parsed.word)}\`.`, "Use standard curl options.");
	const out: Finding[] = [];
	if (args.flags.has("config") || args.flags.has("K")) return F("dynamic", "cmd.curl.config", "`curl -K` reads its options from a file.", "Pass options literally.");
	if (urls.some((u) => literalArg(u) === null)) out.push(F("dynamic", "cmd.curl.dynamic-url", "The URL is expanded at run time.", "Write the URL literally."));
	// `@file` sends the file's lines as headers; a cookie without `=` is a file that is read and sent.
	const fromFile = [...(args.values.get("header") ?? []), ...(args.values.get("H") ?? [])].some((w) => literalArg(w)?.startsWith("@")) || [...(args.values.get("cookie") ?? []), ...(args.values.get("b") ?? [])].some((w) => literalArg(w)?.includes("=") === false);
	if (fromFile) out.push(F("unknown", "cmd.curl.send-file", "curl sends what is in a file (`-H @file`, or `-b` with a file name).", "Write the header or cookie out literally."));
	const method = (literalArg(args.values.get("request")?.at(-1)) ?? "").toUpperCase();
	const body = ["data", "data-ascii", "data-binary", "data-raw", "data-urlencode", "form", "form-string", "json", "upload-file", "T", "d", "F"].some((f) => args.flags.has(f));
	for (const w of [...(args.values.get("output") ?? []), ...(args.values.get("dump-header") ?? []), ...(args.values.get("cookie-jar") ?? []), ...(args.values.get("trace") ?? []), ...(args.values.get("trace-ascii") ?? [])]) {
		const p = literalArg(w);
		if (p === null) out.push(F("dynamic", "bash.dynamic-target", "curl writes to a path that is not exact.", "Write the output path literally."));
		else if (p !== "-" && p !== "/dev/null") out.push(classifyPath(p, "write", c.rules) ?? F("write", "cmd.curl.output", `curl saves the response to \`${p}\`.`));
	}
	if (args.flags.has("remote-name") || args.flags.has("remote-name-all") || args.flags.has("O")) out.push(F("write", "cmd.curl.output", "curl saves the response to a file."));
	if (method === "DELETE") out.push(F("destructive", "cmd.curl.delete", "curl sends an HTTP DELETE.", "Ask the owner before deleting remote resources."));
	else if (method && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") out.push(F("write", "cmd.curl.method", `curl sends an HTTP ${method}.`));
	else if (body) out.push(F("write", "cmd.curl.body", "curl sends a request body (POST/PUT/upload)."));
	const format = args.values.get("write-out")?.at(-1);
	// `%output{file}` writes a file, `@file` takes the format from one.
	if (format && !/^(?!@)(?:(?!%output).)*$/s.test(literalArg(format) ?? "@")) out.push(F("write", "cmd.curl.write-out", "`curl -w` can write a file (`%output`) or read one (`@`).", "Write the format literally, without them."));
	// Only web addresses and plainly written local files: curl speaks many protocols, and reads and sends through them.
	for (const u of urls) {
		const v = literalArg(u);
		if (v === null || WEB_URL.test(v)) continue;
		const file = /^file:\/\/(?:localhost)?(\/[^[\]{}?#]*)$/i.exec(v);
		if (file) out.push(classifyPath(decodeURIComponent(file[1]!), "read", c.rules) ?? F("read", "cmd.curl.file", `curl reads the local file \`${file[1]}\`.`));
		else out.push(F("unknown", "cmd.curl.url", `\`${v}\` is not a plain web address, so what curl does with it is not known.`, "Use an `http://` or `https://` address, or `file:///path`."));
	}
	if (!out.length) out.push(F("read", "cmd.curl.get", "curl fetches a URL with GET and prints it."));
	return out;
};
export const wget: Handler = (c) => {
	const { parsed, args, urls } = parseNetworkArgs("wget", c.words);
	if (parsed.kind === "uncertain") return F("unknown", "bash.unknown-option", `Cannot read the wget options at \`${wordText(parsed.word)}\`.`, "Use standard wget options.");
	const out: Finding[] = [];
	if (urls.some((u) => literalArg(u) === null)) out.push(F("dynamic", "cmd.wget.dynamic-url", "The URL is expanded at run time.", "Write the URL literally."));
	if (["post-data", "post-file", "body-data", "body-file", "method"].some((f) => args.flags.has(f))) out.push(F("write", "cmd.wget.post", "wget sends a request body or method."));
	if (args.flags.has("execute") || args.flags.has("e") || args.flags.has("config") || args.flags.has("input-file") || args.flags.has("i")) out.push(F("dynamic", "cmd.wget.config", "wget reads commands or URLs from elsewhere.", "Pass options and URLs literally."));
	const doc = literalArg(args.values.get("output-document")?.at(-1) ?? args.values.get("O")?.at(-1));
	if (!args.flags.has("spider") && doc !== "-" && doc !== "/dev/null") {
		out.push(doc ? classifyPath(doc, "write", c.rules) ?? F("write", "cmd.wget.download", `wget saves the download to \`${doc}\`.`) : F("write", "cmd.wget.download", "wget saves the download to a file."));
	}
	if (!out.length) out.push(F("read", "cmd.wget.stdout", "wget prints the response without saving it."));
	return out;
};

export const ssh: Handler = (c) => {
	const parsed = parseOptions(c.words, SSH_OPTIONS, { leading: true, singleValues: true });
	if (parsed.kind === "uncertain") return F("unknown", "bash.unknown-option", `Cannot read the ssh options at \`${wordText(parsed.word)}\`.`, "Use standard ssh options.");
	if (parsed.flags.has("V")) return F("read", "cmd.ssh.version", "`ssh -V` prints the version.");
	if (parsed.flags.has("G")) return F("read", "cmd.ssh.config", "`ssh -G` prints the resolved config.");
	if (parsed.flags.has("O")) return F("write", "cmd.ssh.control", "`ssh -O` controls a master connection.");
	const [host, ...cmd] = parsed.operands;
	if (!host) return F("unknown", "cmd.ssh", "`ssh` without a host.", "Name the host.");
	const hop = F("unknown", "cmd.ssh.hop", `\`ssh ${wordText(host)}\` runs on another host whose tier the guard does not know.`, "Use the host tools with that inventory host instead of hopping over ssh.");
	if (!cmd.length) return parsed.flags.has("N") || parsed.flags.has("L") || parsed.flags.has("R") || parsed.flags.has("D") ? [hop, F("write", "cmd.ssh.tunnel", "ssh opens a tunnel.")] : [hop, F("unknown", "cmd.ssh.interactive", "`ssh` without a command starts an interactive session.", "Pass the exact command.")];
	if (!cmd.every((w) => literalArg(w) !== null)) return [hop, F("dynamic", "cmd.ssh.dynamic", "The remote command is expanded locally first.", DEFAULT_DYN)];
	c.nested(cmd.map((w) => literalArg(w)).join(" "), "remote ssh command");
	return hop;
};
const SSH_OPTIONS = optionTable({
	short: "46AaCfGgKkMNnqsTtVvXxYy",
	valued: ["B", "b", "c", "D", "E", "e", "F", "I", "i", "J", "L", "l", "m", "O", "o", "P", "p", "Q", "R", "S", "W", "w"],
});

