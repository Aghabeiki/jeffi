/**
 * Only simple, known commands run without asking: a list of shell forms, a list of programs and a list of options. What
 * is on none of them is not a `read`, wherever it sits.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyCommand } from "../../src/guard/classify.ts";
import { COMMANDS } from "../../src/guard/commands.ts";
import { OWN_OPTIONS } from "../../src/guard/commands/spec.ts";
import { HANDLER_READS, READ_ONLY, READ_VERBS, SQL_CALLS, UCI_OPTIONS } from "../../src/guard/commands/tables.ts";
import { astChildren, parseScript, READ_FORM } from "../../src/guard/parse/ast.ts";
import { SED_FLAGS } from "../../src/guard/runners.ts";
import type { SyntaxNode } from "../../src/guard/vendor/unbash/types.js";

const classOf = (command: string) => classifyCommand(command).class;

/** Written out, so that a new kind of form is a visible change of this test. */
const LISTED = [
	"Script", "Statement", "Command", "Word", "Literal", "SingleQuoted", "DoubleQuoted", "Pipeline", "AndOr", "Redirect", "Redirected", "FileDescriptor",
	"CommandExpansion", "SimpleExpansion", "ParameterExpansion", "ArithmeticExpansion", "Assignment", "For", "If", "While", "CompoundList", "Subshell",
	"BraceGroup", "Negation", "Time", "HereDoc", "HereDocBody", "HereDocDelimiter", "Case", "CaseItem",
] as const;

/** One sample or more for every kind of the parser that is not listed. A new kind does not compile without one. */
const OUTSIDE: Record<Exclude<SyntaxNode["type"], (typeof LISTED)[number]>, readonly string[]> = {
	Function: ["f(){ :; }", "function f { :; }"],
	Coproc: ["coproc cat"],
	Select: ["select x in a; do break; done"],
	ArithmeticFor: ["for ((i=0;i<1;i++)); do :; done"],
	ArithmeticCommand: ["((1))"],
	ArithmeticBinary: ["((1+1))"],
	ArithmeticUnary: ["((-1))"],
	ArithmeticTernary: ["((1?2:3))"],
	ArithmeticGroup: ["(((1)))"],
	ArithmeticWord: ["((a))"],
	ArithmeticCommandExpansion: ["(($(date +%s)))"],
	TestCommand: ["[[ -n a ]]"],
	TestUnary: ["[[ -f /etc/hosts ]]"],
	TestBinary: ["[[ a == b ]]"],
	TestLogical: ["[[ a && b ]]"],
	TestNot: ["[[ ! a ]]"],
	TestGroup: ["[[ ( a ) ]]"],
	AnsiCQuoted: ["echo $'a'"],
	LocaleString: ['echo $"a"'],
	BraceExpansion: ["echo {a,b}", "echo {1..3}"],
	ExtendedGlob: ["echo @(a|b)"],
	ProcessSubstitution: ["cat <(echo a)"],
	HereString: ["cat <<< a"],
	ArrayValue: ["a=(1 2)"],
	FileDescriptorVariable: ["echo a {fd}>/dev/null"],
	Default: ["echo ${x:-a}", "echo ${x:=a}"],
	Slice: ["echo ${x:1}"],
	Replace: ["echo ${x/a/b}"],
	CaseModification: ["echo ${x^^}"],
	Transform: ["echo ${x@Q}"],
	Remove: ["echo ${x#a}"],
	Names: ["echo ${!x@}"],
	Unknown: ["echo ${x~~}"],
};

/** Listed kinds in a spelling the list does not take. */
const SPELLED = [
	"echo ${!x}", "echo ${x[0]}", "echo ${#x}", "a[0]=1", "x+=1", "echo $((x))", "echo $[1]", "echo $((RANDOM))", "echo a |& cat",
	"case a in a) : ;& b) : ;; esac", "echo a &>/dev/null", "echo ~+", "echo ~root", "x=~root; echo $x", "n=1; read n; echo $((n))", "for n in 1; do echo $((n)); done", "n=1; for n in a; do :; done; echo $((n))",
];

const quoted = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
/** Every place a source can sit. */
const PLACES: ReadonlyArray<(s: string) => string> = [
	(s) => s, (s) => `echo "$( ${s} )"`, (s) => `if true; then ${s}; fi`, (s) => `for i in 1; do ${s}; done`, (s) => `{ ${s}; }`, (s) => `(${s})`,
	(s) => `true && ${s}`, (s) => `sh -c ${quoted(s)}`, (s) => `bash -c ${quoted(s)}`, (s) => `eval ${quoted(s)}`, (s) => `trap ${quoted(s)} EXIT`,
	(s) => `sh <<'EOF'\n${s}\nEOF`, (s) => `sudo sh -c ${quoted(s)}`, (s) => `docker exec web sh -c ${quoted(s)}`, (s) => `timeout 5 bash -c ${quoted(s)}`,
	(s) => `find /tmp -exec sh -c ${quoted(s)} \\;`,
];

describe("the shell forms that run without asking", () => {
	it("are exactly these", () => {
		expect([...READ_FORM].sort()).toEqual([...LISTED].sort());
	});

	it.each([...Object.values(OUTSIDE).flat(), ...SPELLED])("no other form is a read anywhere: %j", (sample) => {
		expect(PLACES.map((place) => place(sample)).filter((command) => classOf(command) === "read")).toEqual([]);
	});

	it("tells what is unusual and how to write it", () => {
		expect(classifyCommand("[[ -f a ]] && echo yes").parts.flatMap((part) => part.findings)).toContainEqual(expect.objectContaining({ class: "dynamic", rule: "bash.form", hint: "Use `[ ]`." }));
	});

	/** Spellings each hint names, or means. */
	const PASSES: Record<string, readonly string[]> = {
		"Use `[ ]`.": ["[ -f a ] && echo yes"],
		"Use `[ ]` and `$((…))`.": ["[ 1 -lt 2 ] && echo $((1+2))"],
		"Write the values out: `for i in 1 2 3`.": ["for i in 1 2 3; do echo $i; done"],
		"Write the commands out where they are needed.": ["ls"],
		"Use a pipe, or run the commands one by one.": ["ls | cat", "ls; cat f"],
		"Use `echo … | command`.": ["echo a | cat"],
		"Write the words out, or quote them.": ["echo a b", "echo '{a,b}'"],
		"Write the names out.": ["ls a b"],
		"Use plain quotes.": ["echo 'a'", 'echo "a"'],
		"Write the commands out.": ["echo a"],
		"Use a plain pipe.": ["cat f | wc -l"],
		"Use plain `name=value` words.": ["a=1; echo $a"],
		"Use `$((…))`.": ["echo $((1+2))"],
		"Write the number out, or use `$((…))` only on numbers the command sets itself.": ["echo $((41+1))", "n=1; n=$((n+1)); echo $n", "i=0; i=$(($i+1)); echo $i"],
		"Write `2>&1 |`.": ["ls 2>&1 | cat"],
		"Write `>file 2>&1`.": ["ls >/dev/null 2>&1"],
		"End each case with `;;`.": ["case a in a) : ;; esac"],
		"Use a plain redirect.": ["ls >/dev/null"],
		"Use `$name`, or write the value out.": ["x=1; echo $x"],
		"Write the full path.": ["ls /root"],
	};
	it("names in every hint a spelling that passes", () => {
		const hints = [...Object.values(OUTSIDE).flat(), ...SPELLED].flatMap((sample) => classifyCommand(sample).parts.flatMap((part) => part.findings)).filter((finding) => finding.rule === "bash.form").map((finding) => finding.hint!);
		expect(hints.filter((hint) => !PASSES[hint])).toEqual([]);
		expect(Object.values(PASSES).flat().filter((command) => classOf(command) !== "read")).toEqual([]);
	});

	it.each([
		["uci show wireless", "uci get wireless.radio0.channel"],
		["uci show", "uci show dhcp"],
		["ubus call network.wireless status", "ubus call network.interface.wan status"],
		["ubus call system reboot", "ubus call system board"],
		["wg show wg0 private-key", "wg show wg0 peers"],
		["curl gopher://10.0.0.1/", "curl file:///etc/os-release"],
		["strace -e inject=openat:error=EIO ls", "strace -e trace=openat ls"],
		["redis-cli config get requirepass", "redis-cli CONFIG GET maxmemory"],
		["ansible-playbook site.yml", "ansible-playbook --list-tasks site.yml"],
		["ansible web -m shell -a id", "ansible --list-hosts web"],
		["nft 'list ruleset; flush ruleset'", "nft list ruleset"],
		["getent aliases2", "getent passwd"],
		["psql -c 'select pg_sleep(1)'", "psql -c 'select count(*) from t'"],
	])("hints a spelling of %j that passes", (asks, passes) => {
		expect(classOf(asks)).not.toBe("read");
		expect(classOf(passes)).toBe("read");
	});

	it("parses every kind the samples are named after", () => {
		const seen = new Set<string>();
		const visit = (node: SyntaxNode | undefined) => {
			if (!node) return;
			seen.add(node.type);
			for (const child of astChildren(node)) visit(child);
		};
		for (const sample of [...Object.values(OUTSIDE).flat(), ...SPELLED]) visit(parseScript(sample));
		// What sits inside `[[ ]]`, `(( ))` and `${…}` is refused with its parent and is not walked.
		for (const kind of ["Function", "Coproc", "Select", "ArithmeticFor", "ArithmeticCommand", "TestCommand", "AnsiCQuoted", "BraceExpansion", "ProcessSubstitution", "HereString", "ArrayValue"]) expect(seen).toContain(kind);
	});

	it.each(["echo ~ ~/a", "echo $((60*60*24)) $((16#ff + 0x1f))", "n=0; n=$((n+1)); echo $n", "cat <<EOF\n$HOME\nEOF", "case $x in a) ls ;; esac", "time ls", "! grep -q x /etc/hosts"])("stays a read: %j", (command) => {
		expect(classOf(command)).toBe("read");
	});
});

/** `program option`, one line each, for every option a `read` may use. */
function readOptions(): string[] {
	const lines = new Set<string>();
	const add = (program: string, table: string) => {
		for (const option of table.split(/\s+/).filter(Boolean)) lines.add(`${program} ${option}`);
	};
	for (const [program, table] of Object.entries({ ...HANDLER_READS, ...READ_ONLY })) add(program, table);
	for (const [program, handler] of Object.entries(COMMANDS)) {
		// A new program is a visible line even with an empty table.
		lines.add(`${program}: program`);
		for (const table of OWN_OPTIONS.get(handler)?.tables ?? []) add(program, table);
		for (const path of OWN_OPTIONS.get(handler)?.reads ?? []) lines.add(`${program}: read ${path}`);
	}
	for (const [program, paths] of Object.entries(READ_VERBS)) for (const path of paths) lines.add(`${program}: read ${path}`);
	for (const name of SQL_CALLS) lines.add(`sql: call ${name}`);
	for (const option of UCI_OPTIONS) lines.add(`uci: get ${option}`);
	for (const flag of SED_FLAGS) add("sed", flag.length === 1 ? `-${flag}` : `--${flag}`);
	return [...lines].sort();
}

describe("the programs, subcommands and options a read may use", () => {
	const file = fileURLToPath(new URL("data/read-options.txt", import.meta.url));

	it("are the recorded ones", () => {
		const live = `${readOptions().join("\n")}\n`;
		if (process.env.UPDATE_GUARD_SNAPSHOT) writeFileSync(file, live);
		expect(live).toBe(readFileSync(file, "utf8"));
	});

	it("are one option to a word", () => {
		// `-abc` lists flags; `-ab=` would name one option called `ab`.
		expect(readOptions().filter((line) => / -[^-~=]{2,}=/.test(line))).toEqual([]);
	});
});

describe("programs and options", () => {
	it.each([
		"sort -bo /tmp/P /etc/hosts",
		"ls --no-such-option",
		"ls --colo",
		"history",
		"jobs",
		"let x=1",
		"declare x=1",
		"zsh -c ls",
		"ksh -c ls",
		"fish -c ls",
		"sudo -D /root ls",
		"sudo -R /srv ls",
		"docker exec -e PATH=/tmp web ls",
		"docker exec -w /root web ls",
		"docker -H tcp://10.0.0.1:2375 ps",
		"sed 's/a/b/e' f",
		"sed 's/a/b/w out' f",
		"sed '1r /etc/shadow' f",
		"sed -f s.sed f",
		"awk '{\"id\" | getline u}' f",
		"awk '{print | \"sh\"}' f",
		"awk '{f = \"system\"; @f(\"id\")}' f",
		"awk 'BEGIN{ARGV[1]=\"/etc/shadow\"}'",
		"awk -f s.awk f",
		"awk '{print > \"out\"}' f",
		"docker exec --env-file e web ls",
		"docker compose exec -e PATH=/tmp web ls",
		"strace --no-such-option ls",
		"head -n -v f",
		"curl -w '%output{out}' http://localhost/",
		"git ls-remote 'ext::sh -c id'",
	])("is not a read: %j", (command) => {
		expect(classOf(command)).not.toBe("read");
	});

	it.each([
		"sed -n '/a/,$p' f",
		"sed -E 's/a|b/c/g' f",
		"sed '1,3{/x/!d;p}' f",
		"sed 'y/abc/xyz/;=;q' f",
		"awk -F: '$3 > 1000 {print toupper($1), length($0)}' /etc/passwd",
		"awk '/a|b/ || $1 ~ \"c|d\"' f",
		"ls -la --color=never /tmp",
		"sort -rnk2 f",
		"sed 's/[[:space:]]\\+/ /g' f",
		"awk '/[0-9]+/ && $1 > 5 {n++} END {exit 1}' f",
		"zpool status -v",
		"zfs list -H -p -r -t snapshot -o name,used -s used tank",
		"ss -Htln",
		"nginx -T",
		"conntrack -L",
		"conntrack -C",
		"pg_isready -U app -p 5432 -d app",
		"haproxy -c -f /etc/haproxy/haproxy.cfg",
		"caddy validate --config=/etc/caddy/Caddyfile",
		"iostat -xz 1 3",
		"uci get network.lan.ipaddr",
		"uci changes firewall",
		"logread -e dnsmasq -l 50",
		"ubus list",
		"ubus call network.interface dump",
		"iwinfo wlan0 assoclist",
		"ifstatus wan",
		"opkg list-installed",
		"opkg info dnsmasq",
		"apk list --installed",
		"pct config 100",
		"qm status 100 --verbose",
		"pvesm status",
		"pveversion -v",
		"mdadm --detail /dev/md0",
		"brctl show",
		"wg show",
		"ip a s dev eth0",
		"kubectl apply -f a.yaml --dry-run=client",
		"helm upgrade api ./chart --dry-run",
		"nmcli -t -f NAME connection show --active",
		"aws sts get-caller-identity",
		"aws s3 ls",
		"rsync -avn --delete a/ b/",
		"parted -s /dev/sdb print",
		"ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub",
		"zpool status -x",
		"mysql -e 'SHOW REPLICA STATUS\\G'",
		"pvecm status",
		"ha-manager status",
		"fail2ban-client status sshd",
		"tailscale status --json",
		"fw4 print",
		"openssl s_client -connect example.com:443 </dev/null",
		"ps aux --sort=-%cpu",
		"ps axo pid,etime",
		"ps -eo pid,cmd -u deploy",
		"docker top web -ef",
		"curl -H 'Accept: text/plain' -b a=1 https://example.com/",
		"redis-cli CONFIG GET maxmemory",
		"ip xfrm policy",
		"ufw --dry-run allow 22",
		"redis-cli -n 2 lrange k 0 -1",
		"sqlite3 app.db 'PRAGMA table_info(users)'",
		"n=$(wc -l < f); echo $n",
	])("stays a read: %j", (command) => {
		expect(classOf(command)).toBe("read");
	});
});

describe("folders, names and builtins", () => {
	it.each([
		"cd /etc && cd /tmp; cat shadow",
		'cd "$D" && cat notes',
		"popd; grep x notes",
		"trap 'cd /etc' EXIT; cat shadow",
		"FOO=1; echo ok",
		"for PATH in /tmp; do ls; done",
		"read http_proxy; curl example.com",
		'[ "$x" -eq 1 ] && [ -v "a[$y]" ]',
		"x=a; [ $x = a ]",
		'printf "$f" x',
		"printf %n x",
		"set -a",
		'export "$x"',
		'wait "$x"',
		"for d in /etc /tmp; do cat $d/shadow; done",
		"for a in 1 2; do for a in /etc/shadow; do :; done; cat $a; done",
	])("is not a read: %j", (command) => {
		expect(classOf(command)).not.toBe("read");
	});

	it.each(["cd /var/log && tail -n 5 syslog", "n=1; while read -r line; do echo \"$line\"; done < /etc/hosts", "for s in nginx redis; do systemctl status $s; done", "[ -f /etc/hosts ] && echo yes", "printf '%s\\n' a", "set -euo pipefail"])(
		"stays a read: %j",
		(command) => {
			expect(classOf(command)).toBe("read");
		},
	);

	it.each(["grep -r x /etc", "rg x /root", "diff -r /etc /tmp/etc", "cp -r /home /tmp/h", "tar cf /tmp/e.tar /etc", "cd /etc && grep -r x"])("asks before reading a folder that holds secrets: %j", (command) => {
		expect(classifyCommand(command).parts.flatMap((part) => part.findings)).toContainEqual(expect.objectContaining({ rule: "path.secret-dir" }));
	});
});
