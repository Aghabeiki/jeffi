import { describe, expect, it } from "vitest";
import { createGuard } from "../../src/guard/index.ts";
import { globMayReachSecret, globReachesProtected } from "../../src/guard/paths.ts";
import { compileGlob, globMatch } from "../../src/guard/glob.ts";

const exact = (pattern: string, value: string) => compileGlob(pattern, { path: true })!(value);
const fold = (pattern: string, value: string) => compileGlob(pattern, { path: true, ignoreCase: true })!(value);

describe("glob matcher", () => {
	it("finishes a many-star glob in linear time (it used to freeze the event loop for 85 s)", () => {
		const hostile = `${"*a".repeat(30)}b`;
		const compiled = compileGlob(hostile, { path: true })!;
		const value = "a".repeat(200);
		const start = performance.now();
		expect(compiled(value)).toBe(false);
		expect(globMatch(hostile, value)).toBe(false);
		expect(performance.now() - start).toBeLessThan(50);
	});

	it("tokenizes a run of unclosed brackets in linear time", () => {
		const start = performance.now();
		expect(compileGlob("[[:alpha:]".repeat(1000), { path: true })).not.toBeNull();
		expect(compileGlob("[".repeat(5000), { path: true })).not.toBeNull();
		expect(performance.now() - start).toBeLessThan(50);
	});

	it("answers a many-star glob over protected paths at once", () => {
		const start = performance.now();
		expect(globMayReachSecret(`${"*".repeat(30)}x`, { agentPaths: [] })).toBeNull();
		expect(performance.now() - start).toBeLessThan(50);
	});

	it("keeps path stars inside one segment and understands classes", () => {
		expect(exact("id_*", "id_rsa")).toBe(true);
		expect(exact("*", "a/b")).toBe(false);
		expect(exact("a?c", "a/c")).toBe(false);
		expect(exact("[a-c]x", "bx")).toBe(true);
		expect(exact("[!a-c]x", "bx")).toBe(false);
		expect(exact("*.key", "x.key")).toBe(true);
		expect(compileGlob("ID_*", { path: true, ignoreCase: true })!("id_rsa")).toBe(true);
		expect(globMatch("a*c", "a/b/c")).toBe(true);
	});

	it("agrees with a reference regex on every short string over a small alphabet", () => {
		const alphabet = ["a", "b", "/"];
		const words = (n: number): string[] => (n === 0 ? [""] : words(n - 1).flatMap((w) => [w, ...alphabet.map((c) => w + c)]));
		const patterns = new Set(words(4).flatMap((w) => [w, w.replace(/a/g, "*"), w.replace(/b/g, "?"), w.replace(/\//g, "*")]));
		const toRegex = (p: string) => new RegExp(`^${[...p].map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : c)).join("")}$`);
		const values = [...new Set(words(5))];
		for (const pattern of patterns) {
			const re = toRegex(pattern);
			const matches = compileGlob(pattern, { path: true })!;
			for (const value of values) if (matches(value) !== re.test(value)) throw new Error(`${pattern} vs ${value}`);
		}
	});

	it("agrees with a reference regex on bracket classes: ^ and ! negate, ] first is literal, POSIX classes", () => {
		const alphabet = ["a", "b", "A", "1", "]", "^", "!", "-", " ", "."];
		const words = (n: number): string[] => (n === 0 ? [""] : words(n - 1).flatMap((w) => [w, ...alphabet.map((c) => w + c)]));
		const values = words(2);
		const table: Array<[string, string]> = [
			["[^a]", "[^a]"], ["[!a]", "[^a]"], ["[]]", "[\\]]"], ["[!]]", "[^\\]]"], ["[^]]", "[^\\]]"], ["[]a]", "[\\]a]"],
			["[^]a]", "[^\\]a]"], ["[a-b]", "[a-b]"], ["[!a-b]", "[^a-b]"], ["[^a-b1]", "[^a-b1]"], ["[a-]", "[a\\-]"],
			["[[:lower:]]", "[a-z]"], ["[[:upper:]]", "[A-Z]"], ["[[:alpha:]]", "[A-Za-z]"], ["[[:digit:]]", "[0-9]"],
			["[[:alnum:]]", "[A-Za-z0-9]"], ["[[:space:]]", "[ ]"], ["[[:punct:]]", "[!-/:-@\\[-`{-~]"], ["[[:xdigit:]]", "[0-9a-fA-F]"],
			["[^[:lower:]]", "[^a-z]"], ["[![:digit:]a]", "[^0-9a]"], ["[[:lower:]1]", "[a-z1]"],
		];
		for (const [glob, re] of table) {
			const reference = new RegExp(`^${re}$`);
			const matches = compileGlob(glob, { path: true })!;
			expect(matches, glob).not.toBeNull();
			for (const value of values) expect(matches(value), `${glob} vs ${JSON.stringify(value)}`).toBe(reference.test(value));
		}
	});

	it("matches every ASCII range like a reference regex over all ASCII pairs (brute force)", () => {
		const printable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).filter((c) => !"/[]\\-!^".includes(c));
		for (const lo of printable) {
			for (const hi of printable) {
				const matches = compileGlob(`[${lo}-${hi}]`, { path: true })!;
				for (const c of printable) if (matches(c) !== (c >= lo && c <= hi)) throw new Error(`[${lo}-${hi}] vs ${c}`);
			}
		}
	});

	it("reads astral characters as one character", () => {
		expect(exact("?", "\u{1F600}")).toBe(true);
		expect(exact("[^a]", "\u{1F600}")).toBe(true);
		expect(exact("[!Ā-Ａ]", "\u{1F600}")).toBe(true);
		expect(exact("[a-\u{1F600}]", "Ａ")).toBe(true);
	});

	it("reads an unclosed [ as an ordinary character, like bash", () => {
		expect(exact("[a", "[a")).toBe(true);
		expect(exact("[]", "[]")).toBe(true);
		expect(exact("[!]", "[!]")).toBe(true);
		expect(exact("/tmp/[draft/*.log", "/tmp/[draft/x.log")).toBe(true);
		expect(exact("[a/b]", "[a/b]")).toBe(true);
	});

	it("returns null for a class it cannot parse", () => {
		for (const bad of ["[[:nope:]]", "[[=a=]]", "[[.a.]]", "[a-[.z.]]", "[a-[:alpha:]]", "[a-[=z=]]", "[[.a.]-[.z.]]", "[\\]]", "[a\\]s]", "[a\\-z]", "[!a\\-z]", "[A-\\]]"]) {
			expect(compileGlob(bad, { path: true }), bad).toBeNull();
		}
	});

	it("keeps a set inside one path segment", () => {
		for (const glob of ["[]a/b]", "[!]a/b]"]) expect(exact(glob, glob), glob).toBe(true);
		for (const glob of ["[]a/b]", "[!]a/b]", "[[:alpha:]/b]"]) expect(exact(glob, "a/b]"), glob).toBe(false);
		expect(globMayReachSecret("/e[]a/b]tc/shadow", { agentPaths: [] })).toBeNull();
	});

	it("keeps the fail-safe: a glob it cannot parse may reach a secret", () => {
		for (const bad of ["/tmp/[[:ascii:]]", "/etc/[[:ascii:]]hadow", "/etc/[a-[.z.]]hadow", "/etc/[!a\\-z]hadow", "[[:nope:]]hadow"]) {
			expect(globMayReachSecret(bad, { agentPaths: [] }), bad).toBe("maybe");
		}
		expect(globMayReachSecret("/[^x]tc/shadow", { agentPaths: [] })).toBe("certain");
		expect(globMayReachSecret("/etc/[[:lower:]]hadow", { agentPaths: [] })).toBe("certain");
		expect(globMayReachSecret("/etc/[!]]hadow", { agentPaths: [] })).toBe("certain");
		expect(globMayReachSecret("~/.ssh/[^x]d_rsa", { agentPaths: [] })).toBe("certain");
	});

	it("agrees with a reference reader on randomly built sets (seeded)", () => {
		const tokens = ["a", "z", "A", "Z", "0", "_", "-", "]", "!", "^", "\\", "/", "[:", ":]", "[.", ".]", "[=", "=]", "[:alpha:]", "[:upper:]"];
		const values = ["a", "z", "A", "Z", "0", "_", "-", "m", "M", "5"];
		let seed = 20260101;
		const next = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 16) % n;
		const opens = (body: string, at: number) => body[at] === "[" && ":=.".includes(body[at + 1] ?? "x");
		const reference = (body: string): ((c: string) => boolean) | null => {
			const members: ((c: string) => boolean)[] = [];
			for (let i = 0; i < body.length; ) {
				const named = /^\[:(alpha|upper):\]/.exec(body.slice(i));
				if (named) {
					const test = named[1] === "alpha" ? /^[A-Za-z]$/ : /^[A-Z]$/;
					members.push((c) => test.test(c));
					i += named[0].length;
				} else if (opens(body, i) || body[i] === "\\" || body[i] === "/") return null;
				else if (body[i + 1] === "-" && i + 2 < body.length) {
					if (opens(body, i + 2) || body[i + 2] === "\\" || body[i + 2] === "/") return null;
					const [lo, hi] = [body.charCodeAt(i), body.charCodeAt(i + 2)];
					members.push((c) => c.charCodeAt(0) >= lo && c.charCodeAt(0) <= hi);
					i += 3;
				} else {
					const one = body[i]!;
					members.push((c) => c === one);
					i++;
				}
			}
			return (c) => members.some((m) => m(c));
		};
		let cases = 0;
		for (let round = 0; round < 2000; round++) {
			const inner = (next(4) === 0 ? "!" : "") + Array.from({ length: 1 + next(5) }, () => tokens[next(tokens.length)]!).join("");
			const negated = inner[0] === "!" || inner[0] === "^";
			const body = negated ? inner.slice(1) : inner;
			// A stray `]` (neither first nor part of a class) ends the set early; bash reads that shape.
			if (body.replace(/\[:(alpha|upper):\]/g, "xx").slice(1).includes("]")) continue;
			if (!body || body.includes("/")) continue;
			const pattern = `[${inner}]`;
			const matches = compileGlob(pattern, { path: true });
			const read = reference(body);
			cases++;
			if (!read) {
				expect(matches, pattern).toBeNull();
				continue;
			}
			for (const value of values) expect(matches!(value), `${pattern} vs ${value}`).toBe(read(value) !== negated);
		}
		expect(cases).toBeGreaterThan(300);
	});

	describe("ignoreCase is ASCII-insensitive and over-matches the rest", () => {
		it("folds ASCII letters in literals and ranges", () => {
			expect(fold("ID_[A-Z]", "id_x")).toBe(true);
			expect(exact("ID_[A-Z]", "id_x")).toBe(false);
			expect(fold("[a-c]", "B")).toBe(true);
			expect(fold("[a-c]", "d")).toBe(false);
			expect(fold("Shadow", "SHADOW")).toBe(true);
		});

		it("matches any non-ASCII character and any negated set", () => {
			expect(fold("[a-c]", "é")).toBe(true);
			expect(fold("aéb", "aXb")).toBe(true);
			expect(fold("[!A-Z]", "İ")).toBe(true);
			expect(fold("[!a]", "a")).toBe(true);
			expect(fold("[a-ÿ]", "b")).toBe(true);
		});

		it("keeps / apart from everything else, so a non-ASCII character never stands in for it", () => {
			expect(fold("*/*a", "é/ba")).toBe(true);
			expect(fold("é", "/")).toBe(false);
			expect(fold("a/b", "aéb")).toBe(false);
			expect(fold("a?b", "a/b")).toBe(false);
		});

		it("never under-matches: fold mode accepts everything exact mode accepts (values with / and non-ASCII)", () => {
			const alphabet = ["a", "é", "/", "*", "?"];
			const words = (n: number): string[] => (n === 0 ? [""] : words(n - 1).flatMap((w) => [w, ...alphabet.map((c) => w + c)]));
			const patterns = words(4);
			const values = words(4).filter((w) => !/[*?]/.test(w));
			for (const pattern of patterns) {
				const strict = compileGlob(pattern, { path: true })!;
				const folded = compileGlob(pattern, { path: true, ignoreCase: true })!;
				for (const value of values) if (strict(value) && !folded(value)) throw new Error(`${pattern} vs ${value}`);
			}
		});
	});

	it("reads a protected-path segment it cannot parse as *", () => {
		const rules = { agentPaths: [{ path: "/home/agent/data/secret", readForbidden: true }] };
		for (const glob of ["/home/agent/data/[a-[.z.]]ecret/x", "/home/agent/data/[[:nope:]]ecret", "/home/agent/data/s*/x"]) {
			expect(globReachesProtected(glob, rules)?.reach, glob).toBe("inside");
		}
		expect(globReachesProtected("/home/agent/data/[x]ecret", rules)).toBeNull();
		const guard = createGuard({ auditDir: "/nonexistent/audit", policy: {}, protectedPaths: rules.agentPaths });
		const verdict = guard.evaluate({ tool: "bash", arguments: { command: "cat /home/agent/data/[a-[.z.]]ecret/x" }, host: { name: "self", tier: "lab", tags: [] }, origin: "interactive", conversationId: "1", callId: "c" });
		expect(verdict.action).toBe("ask");
	});
});
