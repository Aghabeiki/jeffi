/**
 * The one glob matcher of the guard: policy rules (tool names, argv tokens) and path checks both use it.
 *
 * It never builds a RegExp. A user-written glob run through `new RegExp` costs exponential time when it holds many
 * `*` (12 stars blocked the event loop for 85 s), and the guard runs on the request path. This is the iterative
 * single-backtrack-point algorithm: O(pattern x value) however many stars the pattern has.
 */

export interface GlobOptions {
	/**
	 * Path semantics: `*` and `?` never match `/`, and `[a-z]` / `[!a-z]` character classes are recognised.
	 * Without it `*` matches any run (including `/`) and `[` is an ordinary character.
	 */
	path?: boolean;
	/**
	 * ASCII case-insensitive, and sound for "may this glob match?": a non-ASCII character and a negated set match
	 * (the caller then treats the path as protected), so it may say yes too often but never no.
	 */
	ignoreCase?: boolean;
}

/** A range holds code points, never UTF-16 units: astral characters sort after the whole BMP. */
type Member = readonly [number, number] | { class: string };
type Token =
	| { kind: "star" }
	| { kind: "one" }
	| { kind: "char"; char: string }
	| { kind: "set"; negated: boolean; members: readonly Member[] };

const CLASSES: Readonly<Record<string, RegExp>> = {
	alpha: /^\p{L}$/u, lower: /^\p{Ll}$/u, upper: /^\p{Lu}$/u, digit: /^[0-9]$/, alnum: /^[\p{L}0-9]$/u,
	space: /^\s$/, punct: /^[!-/:-@[-`{-~]$/, xdigit: /^[0-9a-fA-F]$/,
};

/**
 * Reads the bracket class opening at `chars[open]`. A set never crosses `/`: without a closing `]` before the next `/`
 * (or the end) bash reads the `[` as an ordinary character, so the answer is "literal". Like bash, `!` and `^`
 * negate, a `]` right after the opening (and the negation) is a member, and `[:name:]` is a POSIX class.
 *
 * What is not modelled exactly is unparseable (null): a backslash anywhere in the body of a closed set (bash quotes the
 * next character there), an unknown or unterminated `[:name:]`, any `[=x=]` or `[.x.]`, and a construct as the upper
 * bound of a range (`[a-[.z.]]`). A construct as a lower bound is a class, so `[[:alpha:]-z]` is the class, a `-` and `z`.
 */
function parseSet(
	chars: readonly string[],
	open: number,
	limit: number,
	unclosed: Set<number>,
): { token: Token; end: number } | "literal" | null {
	let i = open + 1;
	const plainBrackets: number[] = [];
	const negated = chars[i] === "!" || chars[i] === "^";
	if (negated) i++;
	const members: Member[] = [];
	let escaped = false;
	for (let first = true; i < limit; first = false) {
		const c = chars[i]!;
		if (c === "]" && !first) return escaped ? null : { token: { kind: "set", negated, members }, end: i };
		if (c === "[" && /^[:=.]$/.test(chars[i + 1] ?? "")) {
			let close = -1;
			for (let k = i + 3; k + 1 < limit; k++) {
				if (chars[k] === chars[i + 1] && chars[k + 1] === "]") {
					close = k;
					break;
				}
			}
			const name = chars.slice(i + 2, close).join("");
			if (chars[i + 1] !== ":" || close < 0 || !Object.hasOwn(CLASSES, name)) return null;
			members.push({ class: name });
			i = close + 2;
			continue;
		}
		const isRange = chars[i + 1] === "-" && i + 2 < limit && chars[i + 2] !== "]";
		if (c === "\\" || (isRange && chars[i + 2] === "\\")) escaped = true;
		if (isRange && chars[i + 2] === "[" && /^[:=.]$/.test(chars[i + 3] ?? "")) return null;
		if (c === "[") plainBrackets.push(i);
		const low = c.codePointAt(0)!;
		members.push([low, isRange ? chars[i + 2]!.codePointAt(0)! : low]);
		i += isRange ? 3 : 1;
	}
	// No closing `]` before the segment end: a `[` read as an ordinary member here cannot open a set either, so a later
	// scan from it is skipped (without this, a run of unclosed `[` rescans the segment each time: quadratic).
	for (const k of plainBrackets) unclosed.add(k);
	return "literal";
}

/** Tokens of the pattern, or null when a `[` class cannot be parsed (the pattern cannot be matched exactly). */
function tokenize(chars: readonly string[], path: boolean): Token[] | null {
	const tokens: Token[] = [];
	const unclosed = new Set<number>();
	let limit = -1;
	for (let i = 0; i < chars.length; i++) {
		const c = chars[i]!;
		if (c === "*") tokens.push({ kind: "star" });
		else if (c === "?") tokens.push({ kind: "one" });
		else if (c === "[" && path) {
			if (limit < i) {
				const slash = chars.indexOf("/", i);
				limit = slash < 0 ? chars.length : slash;
			}
			const set = unclosed.has(i) ? "literal" : parseSet(chars, i, limit, unclosed);
			if (set === null) return null;
			if (set === "literal") tokens.push({ kind: "char", char: c });
			else {
				tokens.push(set.token);
				i = set.end;
			}
		} else tokens.push({ kind: "char", char: c });
	}
	return tokens;
}

const lowerBound = (cp: number): number => (cp >= 0x41 && cp <= 0x5a ? cp + 0x20 : cp);
const upperBound = (cp: number): number => (cp >= 0x61 && cp <= 0x7a ? cp - 0x20 : cp);
const rawBound = (cp: number): number => cp;

/** Whether `c` is in the set when each range bound is first passed through `bound` (classes ignore it). */
function inSet(members: readonly Member[], c: string, bound: (cp: number) => number): boolean {
	const cp = c.codePointAt(0)!;
	return members.some((m) =>
		"class" in m ? CLASSES[m.class]!.test(c) : cp >= bound(m[0]) && cp <= bound(m[1]),
	);
}

const isNonAscii = (c: string): boolean => c.codePointAt(0)! > 0x7f;
const memberReachesNonAscii = (m: Member): boolean => (Array.isArray(m) ? m[0] > 0x7f || m[1] > 0x7f : false);

/**
 * Under `fold` the answer only needs to be sound for "may this glob match the value?" (see `ignoreCase`). A non-ASCII
 * character (in the value or the pattern) and a negated set match; an all-ASCII set tests the lower and upper form of
 * the value against the raw bounds and against bounds folded the way bash `nocaseglob` folds them (`[a-Z]` is `[a-z]`).
 */
function accepts(token: Token, c: string, fold: boolean): boolean {
	if (token.kind === "one") return true;
	if (token.kind === "char") {
		if (token.char === c) return true;
		if (!fold) return false;
		if (isNonAscii(c) || isNonAscii(token.char)) return true;
		return token.char.toLowerCase() === c.toLowerCase();
	}
	if (token.kind !== "set") return false;
	if (!fold) return inSet(token.members, c, rawBound) !== token.negated;
	if (token.negated || isNonAscii(c) || token.members.some(memberReachesNonAscii)) return true;
	const lower = c.toLowerCase();
	const upper = c.toUpperCase();
	return (
		inSet(token.members, lower, rawBound) ||
		inSet(token.members, upper, rawBound) ||
		inSet(token.members, lower, lowerBound) ||
		inSet(token.members, upper, upperBound)
	);
}

/** In path mode `/` is matched only by a literal `/` and a literal `/` matches only `/` (not through `?`, a set, or a fold). */
const slashMismatch = (token: Token, c: string): boolean => (c === "/") !== (token.kind === "char" && token.char === "/");

/** A matcher for the glob, or null when the pattern cannot be parsed (an unknown or escaped `[` class). */
export function compileGlob(pattern: string, options: GlobOptions = {}): ((value: string) => boolean) | null {
	const path = options.path === true;
	const fold = options.ignoreCase === true;
	const tokens = tokenize([...pattern], path);
	if (!tokens) return null;
	return (raw) => {
		const value = [...raw];
		let t = 0;
		let v = 0;
		let star = -1;
		let mark = 0;
		while (v < value.length) {
			const token = tokens[t];
			const c = value[v]!;
			if (token && token.kind !== "star" && accepts(token, c, fold) && !(path && slashMismatch(token, c))) {
				t++;
				v++;
			} else if (token?.kind === "star") {
				star = t++;
				mark = v;
			} else if (star !== -1 && !(path && value[mark] === "/")) {
				// The last star takes one more character; an earlier star never needs to be retried.
				t = star + 1;
				v = ++mark;
			} else return false;
		}
		while (tokens[t]?.kind === "star") t++;
		return t === tokens.length;
	};
}

/** `*` any run of characters (a `/` too), `?` one character; everything else literal. */
export function globMatch(pattern: string, value: string): boolean {
	return compileGlob(pattern)!(value);
}
