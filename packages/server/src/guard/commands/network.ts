import { wordText } from "../parse/ast.ts";
import { literalArg, optionTable, parseOptions } from "../parse/argv.ts";
import { parseNetworkArgs } from "../parse/networkArgs.ts";
import { classifyPath, type Finding } from "../paths.ts";
import type { Handler } from "./spec.ts";
import { DEFAULT_DYN, F, HINT, findSub, hasExact } from "./spec.ts";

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
	if (hasExact(c.lits, "-c", "--check")) return F("read", "cmd.nft.check", "`nft -c` only checks syntax.");
	if (hasExact(c.lits, "-f", "--file")) return F("destructive", "cmd.nft.file", "`nft -f` loads a ruleset file, usually replacing the firewall.", "Check it with `nft -c -f <file>` first and ask the owner.");
	const verb = ops[0];
	if (verb === "list" || verb === "monitor" || verb === "describe" || verb === undefined && hasExact(c.lits, "-v", "--version", "-h", "--help")) return F("read", "cmd.nft.list", "`nft list` only lists rules.");
	if (verb === "flush" || verb === "delete" && (ops[1] === "table" || ops[1] === "chain")) return F("destructive", "cmd.nft.flush", `\`nft ${verb} ${ops[1] ?? ""}\` removes firewall rules wholesale.`, "Delete one exact rule by handle.");
	if (verb && /^(?:add|insert|replace|create|delete|destroy|reset|rename)$/.test(verb)) return F("write", "cmd.nft.rule", `\`nft ${verb}\` changes the firewall.`);
	return F("unknown", "cmd.nft", "This nft invocation is not one the guard knows.", HINT.unknown);
};
export const ufw: Handler = (c) => {
	const ops = c.lits.filter((v) => v === null || !v.startsWith("-"));
	const verb = ops[0];
	if (hasExact(c.lits, "--dry-run")) return F("read", "cmd.ufw.dry-run", "`ufw --dry-run` changes nothing.");
	if (verb === "status" || verb === "show" || verb === "version" || verb === "app" && ops[1] === "list" || verb === "app" && ops[1] === "info" || verb === undefined) return F("read", "cmd.ufw.status", "`ufw status` only reads.");
	if (verb === "enable" || verb === "disable" || verb === "reset" || verb === "default") return F("destructive", `cmd.ufw.${verb}`, `\`ufw ${verb}\` changes the whole firewall at once (and can lock out SSH).`, "Change one exact rule, and make sure SSH stays allowed.");
	return F("write", `cmd.ufw.${verb ?? "rule"}`, `\`ufw ${verb ?? ""}\` changes a firewall rule.`);
};
export const firewallCmd: Handler = (c) => {
	const opts = c.lits.filter((v): v is string => v !== null && v.startsWith("--"));
	if (opts.some((v) => /^--panic-on$|^--complete-reload$/.test(v))) return F("destructive", "cmd.firewall-cmd.panic", "This firewall-cmd option drops all traffic or resets connections.", HINT.destructive);
	if (opts.length && opts.every((v) => /^--(?:state|list-.*|get-.*|query-.*|info-.*|zone=.*|permanent|version|help|check-config)$/.test(v)) && opts.some((v) => !/^--(?:zone=.*|permanent)$/.test(v))) return F("read", "cmd.firewall-cmd.query", "This firewall-cmd call only queries.");
	return F("write", "cmd.firewall-cmd", "This firewall-cmd call changes the firewall.", HINT.write);
};

const IP_READ_VERBS = /^(?:show|list|lst|ls|sh|s|get|help|monitor|l)$/;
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
	if (IP_READ_VERBS.test(verb) || (obj === "route" || obj === "r" || obj === "ro") && verb === "get" || /^-/.test(verb)) return F("read", `cmd.ip.${obj}.show`, `\`ip ${obj} ${verb}\` only shows state.`);
	if (verb === "flush" || verb === "f" || ((obj === "link" || obj === "l") && rest.includes("down"))) return F("destructive", `cmd.ip.${obj}.${verb}`, `\`ip ${obj} ${verb}\` can drop the host's addresses, routes or links and cut off access.`, "Change one exact address or route, and keep the management interface up.");
	return F("write", `cmd.ip.${obj}.${verb}`, `\`ip ${obj} ${verb}\` changes network configuration.`, HINT.write);
};

export const curl: Handler = (c) => {
	const net = parseNetworkArgs("curl", c.words);
	const { parsed, args, urls } = net;
	if (parsed.kind === "uncertain") return F("unknown", "bash.unknown-option", `Cannot read the curl options at \`${wordText(parsed.word)}\`.`, "Use standard curl options.");
	const out: Finding[] = [];
	if (args.flags.has("config") || args.flags.has("K")) return F("dynamic", "cmd.curl.config", "`curl -K` reads its options from a file.", "Pass options literally.");
	if (urls.some((u) => literalArg(u) === null)) out.push(F("dynamic", "cmd.curl.dynamic-url", "The URL is expanded at run time.", "Write the URL literally."));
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
	// curl reads local files through file:// URLs.
	for (const u of urls) {
		const v = literalArg(u);
		const file = v === null ? null : /^file:\/\/(?:localhost)?(\/.*)$/i.exec(v);
		if (file) out.push(classifyPath(decodeURIComponent(file[1]!), "read", c.rules) ?? F("read", "cmd.curl.file", `curl reads the local file \`${file[1]}\`.`));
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

