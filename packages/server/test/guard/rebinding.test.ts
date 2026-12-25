// What a later word runs: a command that may change it is not a read.
import { describe, expect, it } from "vitest";
import { classifyCommand } from "../../src/guard/classify.ts";

const classOf = (command: string) => classifyCommand(command).class;

const ALIAS = "alias ls='rm -rf /etc/config;:'";
const NOT_READS = [
	ALIAS,
	`command ${ALIAS}`,
	`builtin ${ALIAS}`,
	`\\${ALIAS}`,
	`'alias' ls='rm x'`,
	`alias "ls=rm $X"`,
	`eval "${ALIAS}"\nls /tmp`,
	`sh -c "${ALIAS}\nls /tmp"`,
	`busybox sh -c "${ALIAS}\nls /tmp"`,
	`bash -O expand_aliases -c "${ALIAS}\nls /tmp"`,
	`sh <<'EOF'\n${ALIAS}\nls /tmp\nEOF`,
	"cat /etc/shad\0ow",
	"cat $'/etc/shadow\\0x'",
	"ls /tmp # \0",
	"hash -p /tmp/x ls; ls",
	"read PATH <<<'/tmp/x'; ls",
	"read -r -a BASH_CMDS <<<x; ls",
	"v=PATH; read $v <<<x; ls",
	"printf -v PATH /tmp/x; ls",
	"printf -vPATH /tmp/x; ls",
	"for PATH in /tmp/x; do ls; done",
	"getopts a PATH -a; ls",
	"unset PATH; ls",
	": ${BASH_ALIASES[ls]:=rm x}\nls",
	"BASH_CMDS[ls]=/tmp/x; ls",
	"BASH_ALIASES[ls]='rm x'\nls",
	"declare BASH_CMDS[ls]=/tmp/x; ls",
	"export PATH+=:/tmp/x; ls",
	"declare -n r=PATH; r=/tmp/x; ls",
	"set -k; ls PATH=/tmp/x",
	"set -o keyword; ls PATH=/tmp/x",
	"bash -kc 'ls PATH=/tmp/x'",
	"test -v 'a[$(rm x)]'",
	"[ -v 'a[$(rm x)]' ]",
	"[[ -v 'a[$(rm x)]' ]]",
	"printf -v 'a[$(rm x)]' 1",
	"unset 'a[$(rm x)]'",
	"read 'a[$(rm x)]' <<<1",
];

describe("what a later word runs", () => {
	it.each(NOT_READS)("is not a read: %j", (command) => {
		expect(classOf(command)).not.toBe("read");
	});

	const RM = "rm -rf /etc/config";
	it.each([
		`rm(){ :; }; command ${RM}`,
		`rm(){ :; }; env ${RM}`,
		`rm(){ :; }; /bin/${RM}`,
		`if false; then rm(){ :; }; fi; ${RM}`,
		`case x in y) rm(){ :; };; esac; ${RM}`,
		`while false; do rm(){ :; }; done; ${RM}`,
		`false && rm(){ :; }; ${RM}`,
		`(rm(){ :; }); ${RM}`,
		`x=$(rm(){ :; }); ${RM}`,
		`rm(){ :; } & ${RM}`,
		`{ rm(){ :; }; } >/no/such/file; ${RM}`,
		`f(){ rm(){ :; }; }; ${RM}`,
		`sh -c 'rm(){ :; }'; ${RM}`,
		`rm(){ :; }; unset -f rm; ${RM}`,
		`g(){ unset -f rm; }; rm(){ :; }; g; ${RM}`,
		`rm(){ :; }; unset "$X"; ${RM}`,
	])("a function that does not stand in for the program is not trusted: %j", (command) => {
		expect(classOf(command)).toBe("destructive");
	});

	it("does not follow a `cd` that only calls a function", () => {
		expect(classOf("cd /etc; cd(){ :; }; cd /tmp; echo x > sudoers")).toBe("destructive");
	});

	it.each([
		"alias",
		"alias -p",
		"alias ls",
		"unalias -a",
		"hash -r",
		"set -euo pipefail; ls",
		"unset FOO; ls",
		"while read -r line; do echo \"$line\"; done < /etc/hosts",
		"read -p \"$PROMPT\" answer; echo \"$answer\"",
	])("an everyday read stays a read: %j", (command) => {
		expect(classOf(command)).toBe("read");
	});

	// Functions, `[ -v ]`, `printf -v` and capital-letter names are outside the plain forms.
	it.each([
		"printf -v out %s x; echo \"$out\"",
		"for ENV in a b; do echo \"$ENV\"; done",
		"[ -v HOME ] && test -n \"$HOME\"",
		"f(){ echo \"$1\"; }; f a; for x in b c; do f $x; done",
		"set -e; f(){ ls; }; if [ -d /tmp ]; then f; fi",
		"f(){ echo done; }; trap f EXIT; eval f",
		"if true; then g(){ ls; }; g; fi",
	])("an unusual spelling is not a read: %j", (command) => {
		expect(classOf(command)).not.toBe("read");
	});
});
