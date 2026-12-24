// The shell layout of the approval card (src/guard/parse/format.ts): one simple command per line, operators opening the
// continuation lines, nothing rewritten, and never weaker than the redacted summary.
import { describe, expect, it } from "vitest";
import { formatRedacted, formatShell } from "../../src/guard/parse/format.ts";
import { redactText } from "../../src/guard/redact.ts";
import { loadJsonl } from "./helpers.ts";

const text = (command: string): string[] => formatShell(command).lines.map((line) => line.map((t) => t.text).join(""));
const kinds = (command: string): string[][] => formatShell(command).lines.map((line) => line.map((t) => t.kind));
const squash = (value: string): string => value.replace(/\s+/g, "");

describe("formatShell", () => {
	it("keeps a one-line command on one line", () => {
		expect(text("ls -la /tmp")).toEqual(["ls -la /tmp"]);
		expect(kinds("ls -la /tmp")).toEqual([["program", "option", "path"]]);
	});

	it("opens each pipeline stage with | on its own line, indented", () => {
		expect(text("cat /var/log/syslog | grep -i error | sort | uniq -c | head -20")).toEqual([
			"cat /var/log/syslog",
			"  | grep -i error",
			"  | sort",
			"  | uniq -c",
			"  | head -20",
		]);
	});

	it("opens && and || and ; the same way", () => {
		expect(text("cd /srv && git pull || echo failed; systemctl restart app")).toEqual(["cd /srv", "  && git pull", "  || echo failed", "  ; systemctl restart app"]);
	});

	it("puts a newline-separated command on its own line without an operator, and drops comments", () => {
		expect(text("echo hi # greeting\nls -l")).toEqual(["echo hi", "ls -l"]);
	});

	it("colours options, strings, paths, expansions and operators", () => {
		expect(kinds(`FOO=$BAR curl -fsSL "https://x.test/a b" -o /tmp/out >/dev/null`)).toEqual([["expansion", "program", "option", "string", "option", "path", "operator", "path"]]);
		expect(kinds("echo $HOME")).toEqual([["program", "expansion"]]);
		expect(text("foo >out 2>&1 &")).toEqual(["foo >out 2>&1 &"]);
	});

	it("wraps a long option list before an option, four spaces in", () => {
		const lines = text(`docker run --rm -it --name web -v /srv/a:/data -v /srv/b:/etc/b -e FOO=bar -e BAZ="qux quux" -p 8080:80 --network host nginx:latest`);
		expect(lines.length).toBeGreaterThan(1);
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(90);
		expect(lines.slice(1).every((line) => line.startsWith("    -"))).toBe(true);
		expect(squash(lines.join(""))).toBe(squash(`docker run --rm -it --name web -v /srv/a:/data -v /srv/b:/etc/b -e FOO=bar -e BAZ="qux quux" -p 8080:80 --network host nginx:latest`));
	});

	it("leaves a compound command, a heredoc and an unparseable command as their own lines", () => {
		expect(text("for f in *; do echo $f; done")).toEqual(["for f in *; do echo $f; done"]);
		expect(text("cat <<EOF\nx\nEOF")).toEqual(["cat <<EOF", "x", "EOF"]);
		expect(text("echo 'unterminated")).toEqual(["echo 'unterminated"]);
		expect(kinds("echo 'unterminated")).toEqual([["plain"]]);
		expect(text("")).toEqual([""]);
	});

	it("is the command with the whitespace removed, for every command of the corpora without a comment", () => {
		const corpora = ["ops-commands.jsonl", "everyday-commands.jsonl", "adversarial-commands.jsonl", "labelled-commands.jsonl"];
		let checked = 0;
		for (const name of corpora) {
			for (const row of loadJsonl<{ command: string }>(name)) {
				if (row.command.includes("#")) continue;
				expect({ command: row.command, shown: squash(text(row.command).join("")) }).toEqual({ command: row.command, shown: squash(row.command) });
				checked++;
			}
		}
		expect(checked).toBeGreaterThan(400);
	});
});

describe("multi-line tokens", () => {
	it("a quoted argument with line breaks becomes one line per break, keeping its kind", () => {
		const command = 'python3 -c "import os\nprint(1)\nprint(2)\nprint(3)\nprint(4)"';
		const { lines } = formatShell(command);
		expect(lines).toHaveLength(5);
		expect(lines[0]!.map((t) => t.text).join("")).toBe('python3 -c "import os');
		expect(lines[4]![0]).toEqual({ text: 'print(4)"', kind: "string" });
		expect(lines.map((l) => l.map((t) => t.text).join("")).join("\n")).toBe(command);
	});
});

describe("formatRedacted", () => {
	const shown = (command: string) => formatRedacted(command, redactText).lines.map((line) => line.map((t) => t.text).join(""));

	it("redacts every token", () => {
		expect(shown("curl -H 'Authorization: Bearer abc.def.ghi' https://x | jq .")).toEqual(["curl -H 'Authorization: Bearer [REDACTED]' https://x", "  | jq ."]);
		expect(shown("GH_TOKEN=abc123 gh pr list && echo done")).toEqual(["GH_TOKEN=[REDACTED] gh pr list", "  && echo done"]);
	});

	it("catches a secret that spans two words, and never shows what the redacted summary hides", () => {
		const command = "mysql -u root --password hunter2 db | head";
		const lines = shown(command);
		expect(lines.join("\n")).not.toContain("hunter2");
		expect(squash(lines.join(""))).toBe(squash(redactText(command)));
	});

	it("falls back to the redacted command as plain lines when the parts and the whole disagree", () => {
		const command = "echo --password   hunter2 | cat";
		const lines = formatRedacted(command, redactText).lines;
		expect(lines.map((line) => line.map((t) => t.text).join("")).join("\n")).not.toContain("hunter2");
		expect(squash(lines.map((line) => line.map((t) => t.text).join("")).join(""))).toBe(squash(redactText(command)));
	});

	it("matches the redactor on the cases of the redactor's own test", () => {
		for (const command of ["export OPENAI_API_KEY='sk x y'; bun test", "git clone https://alex:s3cret@github.com/x/y.git", "mysql -u root --password=hunter2 db"]) {
			expect(squash(shown(command).join(""))).toBe(squash(redactText(command)));
		}
	});
});
