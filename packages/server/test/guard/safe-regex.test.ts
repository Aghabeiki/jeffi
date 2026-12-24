import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_REGEX_INPUT, MAX_REGEX_LENGTH, REGEX_TIMEOUT_MS, regexProblem, regexSubject, testRegex } from "../../src/guard/safe-regex.ts";
import { matchesLoginUri } from "../../src/vault/logins.ts";

/** Catastrophic patterns, each with a text that makes it run for seconds (or longer) without a bound. */
const SLOW: Array<[string, string]> = [
	["^([a]+)+$", `${"a".repeat(30)}!`],
	["^([()]+)+$", `${"(".repeat(30)}!`],
	["^([a]?[a]?)+$", `${"a".repeat(36)}!`],
	["^([a]{1,2})+$", `${"a".repeat(34)}!`],
	["^(a+){00000000000000000000002,}$", `${"a".repeat(30)}!`],
	[`^${"(a|a)".repeat(39)}$`, `${"a".repeat(39)}!`],
	[".{1,50000}!", "x".repeat(65_536)],
	["(a?a?)+$", `${"a".repeat(36)}!`],
	["^((a)+)+$", `${"a".repeat(30)}!`],
];
/** Generous: a slow case stops at the bound; this only has to tell it from seconds. */
const STOPPED_BY_MS = REGEX_TIMEOUT_MS + 150;

afterEach(() => vi.restoreAllMocks());

describe("matching under a time bound", () => {
	it("stops every catastrophic pattern at the bound and reports it as no match, once", () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		for (const [pattern, text] of SLOW) {
			const slow = vi.fn();
			const started = performance.now();
			expect([pattern.slice(0, 20), testRegex(pattern, "", text, slow)]).toEqual([pattern.slice(0, 20), false]);
			expect(performance.now() - started, pattern.slice(0, 20)).toBeLessThan(STOPPED_BY_MS);
			expect(slow).toHaveBeenCalledTimes(1);
		}
		expect(log).toHaveBeenCalledTimes(SLOW.length);
		testRegex(SLOW[0]![0], "", SLOW[0]![1]);
		expect(log).toHaveBeenCalledTimes(SLOW.length); // the same pattern is not logged again
	});

	it("still matches ordinary patterns, quickly, and ignores the rest of a long text", () => {
		expect(testRegex("^https://[a-z]+\\.example\\.com/(login|signin)$", "i", "https://X.example.com/login")).toBe(true);
		expect(testRegex("^load: [0-9.]+", "", "load: 0.5")).toBe(true);
		expect(testRegex("^load", "", "idle")).toBe(false);
		expect(testRegex("end$", "", `${"x".repeat(MAX_REGEX_INPUT + 10)}end`)).toBe(false);
	});

	it("refuses a pattern that is too long, does not compile, or asks for the v, y or g flag", () => {
		for (const bad of ["[", "a)", "(a", "a".repeat(MAX_REGEX_LENGTH + 1)]) expect([bad.slice(0, 10), regexProblem(bad)]).not.toEqual([bad.slice(0, 10), undefined]);
		for (const flags of ["v", "y", "g", "iy"]) expect(regexProblem("a", flags)).toMatch(/flag/);
		expect(regexProblem("a(b)+", "im")).toBeUndefined();
		expect(testRegex("a", "g", "a")).toBe(false);
	});

	it("cuts the tested text to the input cap", () => {
		expect(regexSubject("x".repeat(MAX_REGEX_INPUT + 5))).toHaveLength(MAX_REGEX_INPUT);
		expect(regexSubject("short")).toBe("short");
	});
});

describe("the two callers", () => {
	it("a saved login pattern (match: 4) that is too slow does not match its page; a normal one does", () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const [pattern, text] = SLOW[0]!;
		const started = performance.now();
		expect(matchesLoginUri({ uri: pattern, match: 4 }, `${text}`)).toBe(false);
		expect(performance.now() - started).toBeLessThan(STOPPED_BY_MS);
		expect(matchesLoginUri({ uri: "^https://x\\.test/(login|signin)$", match: 4 }, "https://x.test/login")).toBe(true);
	});

	it("save-time validation checks only that a pattern compiles and its length", () => {
		for (const ok of ["^load: [0-9.]+", "(?:ok|fine)$", "(\\d+)% used", "(a+)+$"]) expect([ok, regexProblem(ok) === undefined]).toEqual([ok, true]);
		for (const bad of ["[", "a)", "a".repeat(MAX_REGEX_LENGTH + 1)]) expect([bad.slice(0, 10), regexProblem(bad) === undefined]).toEqual([bad.slice(0, 10), false]);
	});
});
