/**
 * What `ha_config get` shows of one part of an item. `seen` is given only when the model really reads that part unchanged:
 * nothing cut, and the text after every redaction and the fence still says what the part says. A part too long to show is
 * not cut in the middle: it is listed as an outline of its children.
 */
import { getAt, hasContents, pointerOf, seenOf, shownAt, shownDocument } from "./document.ts";
import { fence, TEXT_MAX } from "./tool-support.ts";
import { isObject } from "./undo.ts";
import { oneLine } from "./view.ts";

/** Under the harness's own limit of 2000 lines for a tool's output, with room for the lines around the part. */
const LINES_MAX = 1900;
const OUTLINE_CHILDREN = 100;
const OUTLINE_CHARS = TEXT_MAX - 2000;

const json = (value: unknown): string => JSON.stringify(value, null, 2) ?? "null";
const fits = (text: string): boolean => text.length <= TEXT_MAX && text.split("\n").length <= LINES_MAX;

const shape = (value: unknown): string => {
	if (Array.isArray(value)) return `list of ${value.length}`;
	if (isObject(value)) return `object of ${Object.keys(value).length}`;
	return typeof value === "string" ? "text" : String(value);
};

/** The outline of a part, as it may be shown. */
function outline(shown: unknown, tokens: readonly string[]): string {
	if (!Array.isArray(shown) && !isObject(shown)) return `This ${shape(shown)} of ${json(shown).length} characters is too long to show.`;
	const lines: string[] = [];
	let length = 0;
	const children = Object.entries(shown);
	for (const [key, child] of children) {
		const label = isObject(child) ? [child.type, child.title, child.alias].filter((v) => typeof v === "string").map((v) => oneLine(v, 60)).join(" · ") : "";
		const line = `${pointerOf([...tokens, key])} | ${shape(child)}${label === "" ? "" : ` | ${label}`} | ${json(child).length} characters`;
		if (lines.length === OUTLINE_CHILDREN || length + line.length > OUTLINE_CHARS) break;
		lines.push(line);
		length += line.length + 1;
	}
	const more = children.length - lines.length;
	return `${lines.join("\n")}${more > 0 ? `\nand ${more} more, at the next positions or keys` : ""}`;
}

export interface PartView {
	/** `automation hallway`: what is read. */
	title: string;
	revision: string;
	tokens: readonly string[];
	/** The whole item: what is hidden is decided from all of it. It has something at `tokens`. */
	item: unknown;
	/** The redaction the result goes through on its way to the model. */
	redact: (text: string) => string;
	/** The install's key for `seen`. */
	key: string;
}

export function viewPart({ title, revision, tokens, item, redact, key }: PartView): string {
	const part = getAt(item, tokens)!.value;
	const visible = shownAt(shownDocument(item, redact), tokens);
	const path = pointerOf(tokens);
	const head = `${title}${path === "" ? "" : `, path \`${path}\``}\nrevision: ${revision}`;
	const body = json(part);
	if (!fits(body)) return `${head}\nToo long to show whole (no seen). Read one of these paths:\n${fence("config", outline(visible, tokens))}`;
	const shown = fence("config", json(visible));
	const full = `${head}\nseen: ${seenOf(key, path, part)}\n${shown}`;
	// Redacted as it will be: by the tool's result, then again by the gate after the tool.
	if (redact(redact(full)).includes(`>\n${body}\n</`)) return full;
	const short = typeof part !== "object" && !hasContents(part);
	const advice = short ? "To set a new value on purpose, give the edit `replace_hidden: true`." : typeof part === "string" ? "This text cannot be replaced or removed here." : "Change its smaller parts with edit.";
	return `${head}\nNo seen: part of this is hidden from you. ${advice}\n${shown}`;
}
