/**
 * An applet's code as lines of tokens, for the view an admin approves from. Nothing is left out: a character that would
 * not show (control, zero-width, direction, odd space, odd line end) becomes a mark with its number. Strings and
 * keywords are told apart for colour only; comments stay plain, so a wrong guess never dims code that runs.
 */

export interface CodeToken {
	text: string;
	kind: "plain" | "string" | "keyword" | "mark";
}

const KEYWORDS = new Set(
	"async await break case catch class const continue debugger default delete do else export extends false finally for function if import in instanceof let new null of return super switch this throw true try typeof undefined var void while with yield".split(" "),
);
/** After these a `/` divides; after every other keyword it begins a pattern. */
const VALUE_WORDS = new Set(["false", "null", "super", "this", "true", "undefined"]);

const WORD = /[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*/uy;
const NUMBER = /\d[\w.]*/y;
const LINE_END = /[\n\r\u2028\u2029]/g;

function match(pattern: RegExp, code: string, at: number): string | undefined {
	pattern.lastIndex = at;
	return pattern.exec(code)?.[0];
}

function lineEnd(code: string, from: number): number {
	LINE_END.lastIndex = from;
	return LINE_END.exec(code)?.index ?? code.length;
}

/** Where the quoted text that opens at `at` ends: after its quote, or where the line breaks off. */
function quotedEnd(code: string, at: number): number {
	for (let i = at + 1; i < code.length; i++) {
		if (code[i] === "\\") i += code[i + 1] === "\r" && code[i + 2] === "\n" ? 2 : 1;
		else if (code[i] === code[at]) return i + 1;
		else if (code[i] === "\n" || code[i] === "\r") return i;
	}
	return code.length;
}

/** The text of a template from `from`: up to and with its closing quote, or the `${` that opens code again. */
function templatePart(code: string, from: number): { end: number; opens: boolean } {
	for (let i = from; i < code.length; i++) {
		if (code[i] === "\\") i++;
		else if (code[i] === "`") return { end: i + 1, opens: false };
		else if (code[i] === "$" && code[i + 1] === "{") return { end: i + 2, opens: true };
	}
	return { end: code.length, opens: false };
}

/** Where the pattern that opens at `at` ends; undefined: that `/` was not one. `end`: where its line ends. */
function patternEnd(code: string, at: number, end: number): number | undefined {
	let inClass = false;
	for (let i = at + 1; i < end; i++) {
		if (code[i] === "\\") i++;
		else if (code[i] === "[") inClass = true;
		else if (code[i] === "]") inClass = false;
		else if (code[i] === "/" && !inClass) return i + 1;
	}
	return undefined;
}

function scan(code: string): CodeToken[] {
	const tokens: CodeToken[] = [];
	const push = (end: number, kind: CodeToken["kind"]) => {
		const text = code.slice(at, end);
		const last = tokens.at(-1);
		if (last?.kind === kind) last.text += text;
		else tokens.push({ text, kind });
		at = end;
	};
	/** The open `{` inside each `${` of a template. */
	const open: number[] = [];
	/** Whether a `/` here would divide. */
	let value = false;
	/*
	 * Where the line of the last search ends, found once for a line, and how far nothing is searched again: after one `/`
	 * had no closing one. Without both, a long line takes the square of its length.
	 */
	let ends = 0;
	let searched = 0;
	let at = 0;
	const pattern = () => {
		if (at < searched) return undefined;
		if (at >= ends) ends = lineEnd(code, at);
		const end = patternEnd(code, at, ends);
		if (end === undefined) searched = ends;
		return end;
	};
	const template = (from: number) => {
		const part = templatePart(code, from);
		if (part.opens) open.push(0);
		value = !part.opens;
		push(part.end, "string");
	};
	while (at < code.length) {
		const c = code[at]!;
		const next = code[at + 1];
		const patternTo = c === "/" && !value && next !== "/" && next !== "*" ? pattern() : undefined;
		if (c === "/" && next === "/") push(lineEnd(code, at), "plain");
		else if (c === "/" && next === "*") {
			const end = code.indexOf("*/", at + 2);
			push(end < 0 ? code.length : end + 2, "plain");
		} else if (c === '"' || c === "'") {
			push(quotedEnd(code, at), "string");
			value = true;
		} else if (c === "`") template(at + 1);
		else if (c === "}" && open.at(-1) === 0) {
			open.pop();
			template(at + 1);
		} else if (patternTo !== undefined) {
			push(patternTo, "plain");
			value = true;
		} else {
			const word = match(WORD, code, at);
			const number = word === undefined ? match(NUMBER, code, at) : undefined;
			if (word !== undefined) {
				// `a.delete` and `{ if: 1 }` are names.
				const keyword = KEYWORDS.has(word) && code[at - 1] !== "." && code[at + word.length] !== ":";
				value = !keyword || VALUE_WORDS.has(word);
				// A name with other letters in it may only look like a known one.
				push(at + word.length, keyword ? "keyword" : /[^\0-\x7f]/.test(word) ? "mark" : "plain");
			} else if (number !== undefined) {
				value = true;
				push(at + number.length, "plain");
			} else {
				if (open.length && c === "{") open[open.length - 1]!++;
				if (open.length && c === "}") open[open.length - 1]!--;
				if ((c === "+" || c === "-") && next === c) push(at + 2, "plain");
				else {
					if (!/\s/.test(c)) value = c === ")" || c === "]";
					push(at + 1, "plain");
				}
			}
		}
	}
	return tokens;
}

/**
 * Characters that draw nothing, look like a plain space, turn the text around, or pile up over other lines (a third
 * combining mark in a row). A tab and a space are as they look.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zs}\p{Default_Ignorable_Code_Point}\u2800]|(?<=\p{M}{2})\p{M}/gu;

const markOf = (char: string): CodeToken => ({ kind: "mark", text: `⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩` });

export function marked({ text, kind }: CodeToken): CodeToken[] {
	const tokens: CodeToken[] = [];
	let done = 0;
	for (const found of text.matchAll(HIDDEN)) {
		const char = found[0];
		if (char === " " || char === "\t") continue;
		if (found.index > done) tokens.push({ kind, text: text.slice(done, found.index) });
		tokens.push(markOf(char));
		done = found.index + char.length;
	}
	if (done < text.length) tokens.push({ kind, text: text.slice(done) });
	return tokens;
}

export function codeLines(code: string): CodeToken[][] {
	const lines: CodeToken[][] = [[]];
	for (const token of scan(code)) {
		// The odd ends break a line for the program too, so they break it here, and say what they are.
		const parts = token.text.split(/(\r\n|[\n\r\u2028\u2029])/);
		parts.forEach((part, i) => {
			// One by one: a line of very many marks is more than one call takes as arguments.
			if (i % 2 === 0) for (const piece of marked({ text: part, kind: token.kind })) lines.at(-1)!.push(piece);
			else {
				if (part !== "\n" && part !== "\r\n") lines.at(-1)!.push(markOf(part));
				lines.push([]);
			}
		});
	}
	// A last line end does not make one more line.
	if (lines.length > 1 && lines.at(-1)!.length === 0) lines.pop();
	return lines;
}
