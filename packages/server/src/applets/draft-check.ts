/**
 * What is made of a draft before it is saved: the parts `applet_edit` changes, and what is refused. A key or password in
 * it, and mistakes that compile and then go wrong silently: text copied from a redacted answer, a helper's promise taken
 * as its value, a personal field nobody declared. That last check is a small one on the text, not a parser: whatever it
 * cannot read for sure passes, and stored versions never go through it.
 */
import { holdsKey, REDACTED } from "../guard/redact.ts";
import { MASK, SecretMask } from "../vault/mask.ts";
import type { AppletContent } from "./model.ts";

/** The helpers whose promise is of no use as a value. */
const VALUE_HELPERS: ReadonlySet<string> = new Set(["store.get", "store.has", "secrets.get", "tools.http", "tools.ha.read", "tools.ha.call", "tools.time.local", "ai.text", "ai.json", "ai.choose", "later.cancel"]);
/** A call right after one of these takes the promise itself. */
const TAKES_VALUE: ReadonlySet<string> = new Set(["!", "=", "+=", "-=", "*=", "/=", "%=", "**=", "==", "===", "!=", "!==", "<", ">", "<=", ">=", "+", "-", "*", "/", "%", "**", "${"]);
/** After these the promise can still be handed on (`return a ?? store.get(…)`): see `consumed`. */
const CHOOSES: ReadonlySet<string> = new Set(["&&", "||", "??", "?", ":"]);

interface Token {
	kind: "word" | "string" | "punct";
	text: string;
	start: number;
	end: number;
	/** A line break stands before it. */
	newLine: boolean;
}

const PUNCT = [">>>=", "===", "!==", "**=", "<<=", ">>=", ">>>", "...", "&&=", "||=", "??=", "=>", "?.", "??", "&&", "||", "==", "!=", "<=", ">=", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>"];
const SPACE_OR_COMMENT = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\//y;
const WORD = /[\p{ID_Continue}$\u200c\u200d]+/uy;
const STRING = /"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'/y;
const REGEX = /\/(?![*/])(?:[^\\/[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;
const TEMPLATE_PART = /(?:[^`\\$]|\\[\s\S]|\$(?!\{))*(`|\$\{)/y;
/** After these a `/` starts a regular expression, not a division. */
const BEFORE_REGEX = /^(?:return|typeof|case|do|else|in|of|new|delete|void|throw|instanceof|yield|await)$/;

function match(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
	pattern.lastIndex = at;
	return pattern.exec(text);
}

/** The tokens of a body, template text left out, or undefined when it cannot be read for sure. */
function tokenize(body: string): Token[] | undefined {
	const tokens: Token[] = [];
	/** The open `{` and `${`, so that a `}` knows whether template text follows. */
	const braces: string[] = [];
	let newLine = false;
	const push = (kind: Token["kind"], start: number, end: number) => {
		tokens.push({ kind, text: body.slice(start, end), start, end, newLine });
		newLine = false;
	};
	for (let at = 0; at < body.length; ) {
		const skipped = match(SPACE_OR_COMMENT, body, at)?.[0];
		if (skipped !== undefined) {
			newLine ||= skipped.includes("\n");
			at += skipped.length;
			continue;
		}
		const char = body[at]!;
		if (char === "`" || (char === "}" && braces.at(-1) === "${")) {
			if (char === "}") {
				braces.pop();
				push("punct", at, at + 1);
			}
			const part = match(TEMPLATE_PART, body, at + 1);
			if (part === null) return undefined;
			at += 1 + part[0].length;
			if (part[1] === "${") {
				braces.push("${");
				push("punct", at - 2, at);
			} else push("string", at - 1, at);
			continue;
		}
		const previous = tokens.at(-1);
		const regex = char === "/" && (previous === undefined || (previous.kind === "punct" && !/^[)\]}]$/.test(previous.text)) || BEFORE_REGEX.test(previous.text));
		const quoted = char === '"' || char === "'";
		const found = match(quoted ? STRING : regex ? REGEX : WORD, body, at);
		if (found !== null) {
			push(quoted || regex ? "string" : "word", at, at + found[0].length);
			at += found[0].length;
			continue;
		}
		if (quoted || regex) return undefined;
		const punct = PUNCT.find((p) => body.startsWith(p, at)) ?? char;
		if (punct === "{") braces.push("{");
		else if (punct === "}") braces.pop();
		push("punct", at, at + punct.length);
		at += punct.length;
	}
	return tokens;
}

const isDot = (token: Token | undefined) => token?.text === "." || token?.text === "?.";
const isOpen = (text: string) => text === "(" || text === "[" || text === "{" || text === "${";
const isClose = (text: string) => text === ")" || text === "]" || text === "}";

/** The index of the bracket that closes the one at `open`, or undefined. */
function closing(tokens: Token[], open: number): number | undefined {
	for (let i = open, depth = 0; i < tokens.length; i++) {
		if (isOpen(tokens[i]!.text)) depth++;
		else if (isClose(tokens[i]!.text) && --depth === 0) return i;
	}
	return undefined;
}

/** Whether the `(` at `open` holds the condition of an `if` or a `while`. */
const isCondition = (tokens: Token[], open: number) => tokens[open]?.text === "(" && /^(?:if|while)$/.test(tokens[open - 1]?.text ?? "") && !isDot(tokens[open - 2]);

/**
 * Whether what follows the `&&`, `||`, `??`, `?` or `:` at `operator` is used up where it stands: walk back to where the
 * expression starts. It is when it is assigned or is a condition; returned, awaited or passed on, it is not.
 */
function consumed(tokens: Token[], operator: number): boolean {
	/** A `:` counts only as the other half of a `?`: an object's value passes. */
	let needsQuestion = tokens[operator]!.text === ":";
	for (let i = operator - 1, depth = 0; i >= 0; i--) {
		const { text, newLine } = tokens[i]!;
		if (isClose(text)) depth++;
		else if (isOpen(text)) {
			if (depth === 0) return !needsQuestion && (text === "${" || isCondition(tokens, i));
			depth--;
		} else if (depth === 0) {
			if (text === "?") needsQuestion = false;
			else if (/^(?:=|\+=|&&=|\|\|=|\?\?=)$/.test(text)) return !needsQuestion;
			else if (text === "," || text === ";" || text === "=>" || text === "return") return false;
		}
		// Without semicolons a new line may start a new statement: two words or values in a row across it.
		if (depth === 0 && newLine && i > 0 && tokens[i]!.kind !== "punct" && (tokens[i - 1]!.kind !== "punct" || isClose(tokens[i - 1]!.text))) return false;
	}
	return false;
}

/** The dotted name called at `at` (`tools.ha.read`) and the index of its `(`. */
function calledAt(tokens: Token[], at: number): { name: string; paren: number } | undefined {
	if (isDot(tokens[at - 1])) return undefined;
	let name = tokens[at]!.text;
	let i = at + 1;
	for (; isDot(tokens[i]) && tokens[i + 1]?.kind === "word"; i += 2) name += `.${tokens[i + 1]!.text}`;
	if (tokens[i]?.text === "?.") i++;
	return tokens[i]?.text === "(" && VALUE_HELPERS.has(name) ? { name, paren: i } : undefined;
}

/** Whether the body has a `name` of its own somewhere (an inner variable or an arrow's parameter): then it may not be the helper. */
const redeclared = (tokens: Token[], name: string) =>
	tokens.some((t, i) => t.text === name && (/^(?:const|let|var)$/.test(tokens[i - 1]?.text ?? "") || tokens[i + 1]?.text === "=>" || (tokens[i + 1]?.text === ")" && tokens[i + 2]?.text === "=>")));

const lineAt = (body: string, at: number) => body.slice(0, at).split("\n").length;

/** Whether the call at `at` is a property's value in an object literal written inside a call that sends or keeps it. */
function handedOver(tokens: Token[], at: number): boolean {
	if (tokens[at - 1]?.text !== ":" || !/^(?:word|string)$/.test(tokens[at - 2]?.kind ?? "") || !/^[{,]$/.test(tokens[at - 3]?.text ?? "")) return false;
	for (let i = at - 3, depth = 0; i >= 0; i--) {
		const { text } = tokens[i]!;
		if (isClose(text)) depth++;
		else if (!isOpen(text)) continue;
		else if (depth > 0) depth--;
		else if (text === "(") {
			let callee = tokens[i - 1]?.text ?? "";
			for (let j = i - 2; isDot(tokens[j]); j -= 2) callee = `${tokens[j - 1]?.text}.${callee}`;
			return /^(?:tools\.[\w.]+|store\.set|expose\.\w+|later)$/.test(callee);
		} else if (text !== "{") return false;
	}
	return false;
}

function unawaited(label: string, body: string, tokens: Token[]): string | undefined {
	for (let i = 0; i < tokens.length; i++) {
		const call = calledAt(tokens, i);
		if (call === undefined || redeclared(tokens, tokens[i]!.text)) continue;
		const before = tokens[i - 1];
		if (before === undefined) continue;
		if (!(TAKES_VALUE.has(before.text) || isCondition(tokens, i - 1) || (CHOOSES.has(before.text) && consumed(tokens, i - 1)) || handedOver(tokens, i))) continue;
		const end = closing(tokens, call.paren);
		if (end === undefined) continue;
		if (isDot(tokens[end + 1]) && /^(?:then|catch|finally)$/.test(tokens[end + 2]?.text ?? "")) continue;
		// Only a plain text as first argument is quoted: more could look like a credential to the redaction of this answer.
		const first = tokens[call.paren + 1];
		const shown = `${call.name}(${call.paren + 1 === end ? "" : /^["']/.test(first?.text ?? "") && call.paren + 2 === end ? first!.text : "…"})`;
		return `${label}, line ${lineAt(body, tokens[i]!.start)}: "${before.text}" takes the promise of ${shown}, not its value. Write "await ${shown}" there.`;
	}
	return undefined;
}

/** `const { a, b = [], c: d } = …`: the names taken, from the `{` to the `}`. */
function patternKeys(tokens: Token[], open: number, close: number): Token[] {
	const keys: Token[] = [];
	for (let i = open + 1, depth = 0, first = true; i < close; i++) {
		const { kind, text } = tokens[i]!;
		if (first && depth === 0 && kind !== "punct") keys.push(tokens[i]!);
		first = depth === 0 && text === ",";
		if (isOpen(text)) depth++;
		else if (isClose(text)) depth--;
	}
	return keys;
}

/** The field names the body reads from `person.fields` as written names; computed ones cannot be known. */
function fieldsRead(tokens: Token[]): { name: string; at: number }[] {
	const read: { name: string; at: number }[] = [];
	const unquoted = (token: Token) => (token.kind === "string" ? token.text.slice(1, -1) : token.text);
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i]!.text !== "person" || isDot(tokens[i - 1]) || !isDot(tokens[i + 1]) || tokens[i + 2]?.text !== "fields") continue;
		let next = i + 3;
		if (isDot(tokens[next])) next++;
		const token = tokens[next];
		if (token?.text === "[") {
			const key = tokens[next + 1];
			if (key?.kind === "string" && tokens[next + 2]?.text === "]") read.push({ name: unquoted(key), at: key.start });
		} else if (isDot(tokens[i + 3])) {
			if (token?.kind === "word" && tokens[next + 1]?.text !== "(") read.push({ name: token.text, at: token.start });
		} else if (tokens[i - 1]?.text === "=" && tokens[i - 2]?.text === "}") {
			let open = i - 2;
			for (let depth = 0; open >= 0; open--) {
				if (isClose(tokens[open]!.text)) depth++;
				else if (isOpen(tokens[open]!.text) && --depth === 0) break;
			}
			if (!/^(?:const|let|var)$/.test(tokens[open - 1]?.text ?? "")) continue;
			read.push(...patternKeys(tokens, open, i - 2).map((key) => ({ name: unquoted(key), at: key.start })));
		}
	}
	return read;
}

function undeclared(body: string, tokens: Token[], fields: unknown): string | undefined {
	if (redeclared(tokens, "person")) return undefined;
	const declared = Array.isArray(fields) ? fields.map((f) => String((f as { key?: unknown } | null)?.key)) : [];
	const wrong = fieldsRead(tokens).find(({ name }) => !declared.includes(name) && !(name in {}));
	if (wrong === undefined) return undefined;
	const known = declared.length === 0 ? "declares none" : `declares: ${declared.join(", ")}`;
	return `forPerson, line ${lineAt(body, wrong.at)}: person.fields has no "${wrong.name}" (personalFields ${known}). Use a declared name, or add the field to personalFields.`;
}

const redactedCopy = (where: string) => `${where}: it holds ${REDACTED}, which is how hidden text looks and not code. Write the real value there.`;

/** Throws for a draft that holds one of these mistakes; the message says what to write. */
export function checkDraft({ settings, run, forPerson }: { settings: unknown; run: string; forPerson?: string }): void {
	if (JSON.stringify(settings).includes(REDACTED)) throw new Error(redactedCopy("settings"));
	for (const [label, body] of [["run", run], ["forPerson", forPerson]] as const) {
		if (body === undefined) continue;
		const hidden = body.indexOf(REDACTED);
		if (hidden >= 0) throw new Error(redactedCopy(`${label}, line ${lineAt(body, hidden)}`));
		const tokens = tokenize(body);
		if (tokens === undefined) continue;
		const fields = (settings as { personalFields?: unknown }).personalFields;
		const mistake = unawaited(label, body, tokens) ?? (label === "forPerson" ? undeclared(body, tokens, fields) : undefined);
		if (mistake !== undefined) throw new Error(mistake);
	}
}

/** Refuses a draft that holds a key or password, or the value of one of these applet secrets. */
export function checkKeys({ settings, run, forPerson }: AppletContent, secrets: readonly string[]): void {
	const mask = new SecretMask();
	// Short values are left out: a PIN such as 1000 is in every draft.
	mask.setKnown(secrets);
	if ([JSON.stringify(settings), run, forPerson ?? ""].some((text) => holdsKey(text) || mask.apply(text) !== text)) {
		throw new Error("The draft holds what looks like a key or password. Declare a secret in the settings, ask the admin to fill it in under Settings, and read it with secrets.get.");
	}
}

export interface BodyEdit {
	body: "run" | "forPerson";
	oldText: string;
	newText: string;
}

export interface Change {
	/** What the new version changes, in one line. */
	change: string;
	/** Whole top-level settings that take the place of the base's; `limits` is merged. */
	settings?: Record<string, unknown>;
	edits?: readonly BodyEdit[];
}

const hidden = (text: string) => text.includes(MASK) || text.includes(REDACTED);

/** `text` with the edits of one body made. Each is looked for in `text` as it is, not in what another edit wrote. */
function edited(body: BodyEdit["body"], text: string, edits: readonly BodyEdit[]): string {
	const found = edits.flatMap((edit, i) => {
		if (edit.body !== body) return [];
		const refuse = (why: string): never => {
			throw new Error(`edit ${i + 1}: ${why}`);
		};
		if (hidden(edit.oldText)) refuse(`oldText holds ${MASK} or ${REDACTED}, which is how hidden text looks and is not in the code. Choose a part without it.`);
		if (hidden(edit.newText)) refuse(`newText holds ${MASK} or ${REDACTED}, which is how hidden text looks and not code.`);
		let times = 0;
		for (let at = text.indexOf(edit.oldText); at >= 0; at = text.indexOf(edit.oldText, at + 1)) times++;
		if (times === 0) refuse(`oldText is not found in ${body}. Read the version again and copy it exactly.`);
		if (times > 1) refuse(`oldText stands ${times} times in ${body}. Give more of the text around it.`);
		const start = text.indexOf(edit.oldText);
		return [{ number: i + 1, start, end: start + edit.oldText.length, newText: edit.newText }];
	});
	found.sort((a, b) => a.start - b.start);
	let out = "";
	let done = 0;
	for (const [i, { number, start, end, newText }] of found.entries()) {
		if (start < done) throw new Error(`edits ${found[i - 1]!.number} and ${number} overlap. Make them one edit.`);
		out += text.slice(done, start) + newText;
		done = end;
	}
	return out + text.slice(done);
}

/** The draft that `base` becomes with this change. It is checked like any draft afterwards. */
export function editedContent(base: AppletContent, { change, settings, edits = [] }: Change): { settings: Record<string, unknown>; run: string; forPerson?: string } {
	if (settings === undefined && edits.length === 0) throw new Error("Give settings, edits or both.");
	if (settings !== undefined && "change" in settings) throw new Error('"change" is its own parameter: leave it out of settings.');
	const without = base.forPerson === undefined ? edits.findIndex((edit) => edit.body === "forPerson") : -1;
	if (without >= 0) throw new Error(`edit ${without + 1}: this version has no forPerson. An edit cannot add one: use applet_draft.`);
	const { limits } = settings ?? {};
	const merged = limits !== null && typeof limits === "object" && !Array.isArray(limits) ? { limits: { ...base.settings.limits, ...limits } } : {};
	return {
		settings: { ...base.settings, ...settings, ...merged, change },
		run: edited("run", base.run, edits),
		...(base.forPerson === undefined ? {} : { forPerson: edited("forPerson", base.forPerson, edits) }),
	};
}
