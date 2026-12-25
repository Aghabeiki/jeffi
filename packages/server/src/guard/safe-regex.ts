/**
 * The one place a regular expression that someone else wrote runs against text that someone else chose (a saved login
 * pattern against a page URL). A JS regex engine backtracks, so a
 * pattern can cost exponential time; guessing that from the pattern's shape cannot be made complete. So every match runs
 * in `node:vm` with a hard time bound: a match that is not done in `REGEX_TIMEOUT_MS` is stopped and is reported as
 * "too slow", which callers treat as no match (never as a match).
 *
 * A pattern is accepted at save time when it is not too long, uses none of the `v`, `y`, `g` flags and compiles.
 */
import vm from "node:vm";
import { reportProblem } from "../diagnostics/problem.ts";

export const MAX_REGEX_LENGTH = 200;
/** Only this much of the text a pattern is tested on is looked at. */
export const MAX_REGEX_INPUT = 64_000;
/** The longest one match may run. */
export const REGEX_TIMEOUT_MS = 50;

const REFUSED_FLAGS = /[vyg]/;

export type RegexOutcome<T> = { outcome: "done"; value: T } | { outcome: "too-slow" };

/** The one reusable context a pattern runs in; it holds only the pattern, its flags and the text. */
const context = vm.createContext({ pattern: "", flags: "", text: "" });
const script = new vm.Script("(() => { const m = new RegExp(pattern, flags).exec(text); return m === null ? null : Array.from(m, (x) => x); })()");

/** Why a pattern is refused (too long, a refused flag, does not compile), or undefined when it is accepted. */
export function regexProblem(pattern: string, flags = ""): string | undefined {
	if (pattern.length > MAX_REGEX_LENGTH) return `longer than ${MAX_REGEX_LENGTH} characters`;
	if (REFUSED_FLAGS.test(flags)) return "uses a flag that is not allowed";
	try {
		new RegExp(pattern, flags);
	} catch (error) {
		return error instanceof Error ? error.message : "does not compile";
	}
	return undefined;
}

const reported = new Set<string>();

/** One log line per slow pattern, however often it runs. */
function reportSlow(pattern: string): void {
	if (reported.has(pattern) || reported.size >= 100) return;
	reported.add(pattern);
	reportProblem("error", "regex_timeout", {}, `regular expression /${pattern.slice(0, 80)}/ was stopped after ${REGEX_TIMEOUT_MS} ms (too slow)`);
}

/**
 * `new RegExp(pattern, flags).exec(text)` as an array of the match and its groups (null for no match), stopped after
 * `REGEX_TIMEOUT_MS`. The pattern must have passed `regexProblem` (an invalid one throws here).
 */
export function execRegex(pattern: string, flags: string, text: string): RegexOutcome<Array<string | undefined> | null> {
	context.pattern = pattern;
	context.flags = flags;
	context.text = regexSubject(text);
	try {
		return { outcome: "done", value: script.runInContext(context, { timeout: REGEX_TIMEOUT_MS }) as Array<string | undefined> | null };
	} catch (error) {
		if ((error as { code?: string }).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
		reportSlow(pattern);
		return { outcome: "too-slow" };
	} finally {
		context.text = "";
	}
}

/** Does `pattern` match `text`? A pattern that is too slow, or refused, does not match; `onSlow` hears of the slow one. */
export function testRegex(pattern: string, flags: string, text: string, onSlow?: () => void): boolean {
	if (regexProblem(pattern, flags) !== undefined) return false;
	const result = execRegex(pattern, flags, text);
	if (result.outcome === "too-slow") {
		onSlow?.();
		return false;
	}
	return result.value !== null;
}

/** `input` cut to what a pattern may be tested on. */
export function regexSubject(input: string): string {
	return input.length > MAX_REGEX_INPUT ? input.slice(0, MAX_REGEX_INPUT) : input;
}
