/**
 * One Home Assistant item as a JSON document, pure: JSON Pointers (RFC 6901), the hashes that say which version was read
 * (`revision`) and which part was shown whole (`seen`), the edits of `ha_config edit` (RFC 6902 add, replace, remove;
 * all or nothing), and the changes an approval card lists. What may be shown of an item is decided here, from the whole
 * of it (`shownDocument`, and `itemViews` for the states between edits). Nothing that was not shown may be replaced or removed, and a redaction marker is never written
 * over the value it stands for.
 */
import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ApprovalChange, Json } from "@jeffi/shared/protocol";
import { hidesValue, namesItsTextOnly, reachesPastLines, REDACTED, redactJson } from "../guard/redact.ts";
import { MASK } from "../vault/mask.ts";
import { Refusal } from "./tool-support.ts";
import { canonical, isObject } from "./undo.ts";

export const EDITS_MAX = 50;
const FORBIDDEN_PARTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const INDEX = /^(0|[1-9]\d*)$/;
const NAME_MAX = 40;
/** A text longer than this, or of more than one line, holds contents, like an object or a list. */
const SHORT_TEXT_MAX = 200;

export interface Edit {
	op: "add" | "replace" | "remove";
	path: string;
	value?: unknown;
	seen?: string | undefined;
	/** Writes over a short text or number that was shown hidden, on purpose: what was hidden in it is lost. */
	replace_hidden?: boolean | undefined;
}

/** One changed place: what was there and what comes there, and the whole item before and after, in which the path means it. */
export interface Change {
	path: string[];
	before?: unknown;
	after?: unknown;
	items: { before: unknown; after: unknown };
}

export function pointerTokens(path: string): string[] {
	if (path === "") return [];
	if (!path.startsWith("/") || /~(?![01])/.test(path)) throw new Refusal(`\`${path}\` is not a JSON Pointer: it is empty or begins with /, and writes ~ as ~0 and / as ~1`);
	const tokens = path.slice(1).split("/").map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
	const forbidden = tokens.find((t) => FORBIDDEN_PARTS.has(t));
	if (forbidden !== undefined) throw new Refusal(`\`${forbidden}\` is not allowed in a path`);
	return tokens;
}

export const pointerOf = (tokens: readonly string[]): string => tokens.map((t) => `/${t.replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");

export function getAt(doc: unknown, tokens: readonly string[]): { value: unknown } | undefined {
	let value = doc;
	for (const token of tokens) {
		if (Array.isArray(value) ? !INDEX.test(token) || Number(token) >= value.length : !isObject(value) || !Object.hasOwn(value, token)) return undefined;
		value = (value as Record<string, unknown>)[token];
	}
	return { value };
}

// Keyed with a secret of this install: a hash of the item alone would tell a short hidden value to whoever tries each.
const hash = (key: string, text: string): string => createHmac("sha256", key).update(text).digest("hex").slice(0, 24);

/** The version of a whole item. */
export const revisionOf = (key: string, item: unknown): string => hash(key, canonical(item));

/** Proof that the part at `path` was shown whole; never equal to a revision. */
export const seenOf = (key: string, path: string, part: unknown): string => hash(key, `seen\0${path}\0${canonical(part)}`);

const holdsMarker = (text: string): boolean => text.includes(REDACTED) || text.includes(MASK);

/** Refuses a written value holding a redaction marker, unless the live item has that same string at that place. */
export function refuseMarkers(written: unknown, live: unknown, path = ""): void {
	const refuse = (): never => {
		throw new Refusal(`the value at \`${path}\` holds a redaction marker (${REDACTED} or ${MASK}): it stands for a value you were not shown and would overwrite it. Leave that part as it is and change smaller parts with edit.`);
	};
	if (typeof written === "string") {
		if (holdsMarker(written) && written !== live) refuse();
	} else if (Array.isArray(written)) {
		written.forEach((v, i) => refuseMarkers(v, Array.isArray(live) ? live[i] : undefined, `${path}/${i}`));
	} else if (isObject(written)) {
		for (const [key, v] of Object.entries(written)) {
			const known = isObject(live) && Object.hasOwn(live, key);
			if (holdsMarker(key) && !known) refuse();
			refuseMarkers(v, known ? live[key] : undefined, `${path}${pointerOf([key])}`);
		}
	}
}

/** The entry of an object under a key, whatever its case, as `Name` and `name` both name a setting. */
const entryOf = (object: Record<string, unknown>, key: string) => Object.entries(object).find(([k]) => k.toLowerCase() === key);

/** `shown` with every string and number hidden that a name above it hides, in `item` as it really is. */
function hideNamed(shown: Json, item: unknown, names: readonly string[]): Json {
	if (Array.isArray(shown)) return shown.map((v, i) => hideNamed(v, (item as unknown[])[i], names));
	if (isObject(shown)) {
		// An object is not a text: what `credentials` holds in it is left to the names inside.
		const above = names.filter((name) => !namesItsTextOnly(name));
		const real = item as Record<string, unknown>;
		// Two entries that are one setting, `name` and `value`, in either order.
		const named = entryOf(real, "name")?.[1];
		return Object.fromEntries(Object.entries(shown).map(([key, v]) => {
			const under = typeof named === "string" && key.toLowerCase() === "value" ? [...above, named, key] : [...above, key];
			return [key, hideNamed(v as Json, real[key], under)];
		}));
	}
	return (typeof item === "string" || typeof item === "number") && names.some((name) => hidesValue(name, item)) ? REDACTED : shown;
}

/** A string as pretty-printed JSON writes it, on one line. */
const JSON_STRING = /"(?:[^"\\\n]|\\.)*"/g;

function stringCounts(text: string): Map<string, number> {
	const counts = new Map<string, number>();
	for (const [found] of text.matchAll(JSON_STRING)) counts.set(found, (counts.get(found) ?? 0) + 1);
	return counts;
}

const mapLeaves = (value: Json, text: (text: string) => Json, number: (number: number) => Json): Json => {
	if (typeof value === "string") return text(value);
	if (typeof value === "number") return number(value);
	if (Array.isArray(value)) return value.map((v) => mapLeaves(v, text, number));
	return isObject(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapLeaves(v as Json, text, number)])) : value;
};

/** Numbers of the same sign and kind that stand nowhere else, one after another: by them, what is taken is known by place. */
function ownNumbers(): (number: number) => number {
	let next = 7_000_000_000;
	return (number) => (number < 0 ? -1 : 1) * (next++ + (Number.isInteger(number) ? 0 : 0.5));
}

/**
 * An item as it may be shown, whole or in part: in the same shape, with what is hidden replaced. Everything any view of
 * an item shows is taken from this, so a part never shows what the whole hides. Hidden is what a credential name holds
 * anywhere above it (a list or an object under one too), the value of a `name`/`value` pair with such a name, what the
 * redaction takes out of a text, and all of a text or a number it takes out only as part of the whole item (a line of a
 * private key, a number in a list that holds a secret).
 */
export function shownDocument(item: unknown, redact: (text: string) => string): unknown {
	return shownWhole(item, redact).shown;
}

/** `reached`: the redaction of the whole took out a text or number that it does not take out alone. */
function shownWhole(item: unknown, redact: (text: string) => string): { shown: unknown; reached: boolean } {
	// By names first, the texts still as they are, so that the redaction of the whole sees what is really there.
	const named = hideNamed(redactJson(item, (text) => text), item, []);
	const numbered = ownNumbers();
	const whole = JSON.stringify(mapLeaves(named, (text) => text, numbered), null, 2) ?? "null";
	const redacted = redact(redact(whole));
	const before = stringCounts(whole);
	const after = stringCounts(redacted);
	const numbers = new Set(redacted.replace(JSON_STRING, '""').match(/-?\d+(?:\.\d+)?/g));
	const again = ownNumbers();
	let reached = false;
	const hidden = () => {
		reached = true;
		return REDACTED;
	};
	const shown = mapLeaves(named, (text) => {
		const alone = redact(text);
		const written = JSON.stringify(text);
		// The marker loses its quotes there: what it stands for is hidden already.
		if (alone !== text || text === REDACTED || (after.get(written) ?? 0) >= (before.get(written) ?? 0)) return alone;
		return hidden();
	}, (number) => {
		if (!numbers.has(String(again(number)))) return hidden();
		// A number the vault masks.
		return redact(String(number)) === String(number) ? number : REDACTED;
	});
	return { shown, reached };
}

// The entries of an object that decide what else in it is hidden (`name`, a patch operation) or say where one is.
const BESIDE: ReadonlySet<string> = new Set(["name", "title", "alias", "type", "op", "path"]);

/** The part at `path` with no more of the document around it than those entries, and its path in that. */
function alongPath(doc: unknown, path: readonly string[]): Shown {
	const [key, ...rest] = path;
	if (key === undefined) return { doc, path };
	const list = Array.isArray(doc);
	const child = alongPath((doc as Record<string, unknown>)[key], rest);
	if (list) return { doc: [child.doc], path: ["0", ...child.path] };
	const entries = Object.entries(doc as Record<string, unknown>).flatMap(([k, v]): [string, unknown][] =>
		k === key ? [[k, child.doc]] : BESIDE.has(k.toLowerCase()) && typeof v === "string" ? [[k, v]] : []);
	return { doc: Object.fromEntries(entries), path: [key, ...child.path] };
}

/** The part at `path` of a shown document. What is missing there is hidden: a value was taken whole, with what was in it. */
export function shownAt(shown: unknown, path: readonly string[]): unknown {
	const found = getAt(shown, path);
	return found === undefined ? REDACTED : found.value;
}

/** A document as it may be shown, and where in it the asked part stands. */
interface Shown {
	doc: unknown;
	path: readonly string[];
}

/**
 * What may be shown of a part in any state of an item. The item before all edits and after them is redacted whole, once
 * each. A state in between is judged by the part, the names on its path and what stands beside them; that is all the whole
 * would look at unless something in the item or in a written value reaches past its line, and then the part is not shown
 * at all (undefined). Without `edited`, every state asked for is redacted whole.
 */
function itemViews(redact: (text: string) => string, edited?: { first: unknown; written: readonly unknown[] }) {
	const wholes = new Map<unknown, ReturnType<typeof shownWhole>>();
	const whole = (item: unknown) => {
		const found = wholes.get(item) ?? shownWhole(item, redact);
		wholes.set(item, found);
		return found;
	};
	let last: unknown;
	let unsure: boolean | undefined;
	return {
		/** The item after all edits. */
		end(item: unknown): void {
			last = item;
		},
		at(state: unknown, path: readonly string[]): Shown | undefined {
			if (edited === undefined || state === edited.first || state === last) return { doc: whole(state).shown, path };
			unsure ??= reachesPastLines(edited.first) || reachesPastLines(edited.written) || whole(edited.first).reached || shownWhole(edited.written, redact).reached;
			if (unsure) return undefined;
			const part = alongPath(state, path);
			return { doc: shownDocument(part.doc, redact), path: part.path };
		},
	};
}

export type Views = ReturnType<typeof itemViews>;

/** Every value an edit writes, under the key it writes it to and by itself. */
const writtenBy = (edits: readonly Edit[]): unknown[] =>
	edits.flatMap(({ path, value }) => {
		const key = path.slice(path.lastIndexOf("/") + 1).replace(/~1/g, "/").replace(/~0/g, "~");
		return value === undefined ? [] : [{ [key]: value }, [value]];
	});

/** A copy of `doc` in which the container at `tokens` is its own, to be changed; all beside the way there is shared. */
function copyTo(doc: unknown, tokens: readonly string[]): { doc: unknown; holder: unknown } {
	const copy = (value: unknown) => (Array.isArray(value) ? [...(value as unknown[])] : { ...(value as Record<string, unknown>) });
	const root = copy(doc);
	let holder = root as Record<string, unknown>;
	for (const token of tokens) holder = holder[token] = copy(holder[token]) as Record<string, unknown>;
	return { doc: root, holder };
}

const nameOf = (value: unknown): string | undefined => {
	if (!isObject(value)) return undefined;
	const name = [value.title, value.alias, value.name, value.type].find((v) => typeof v === "string" && v !== "") as string | undefined;
	return name === undefined ? undefined : name.length > NAME_MAX ? `${name.slice(0, NAME_MAX)}…` : name;
};

/** The pointer with the names of what it passes through: `/views/0/cards/1 — Kitchen › tile`. */
function whereIs(tokens: readonly string[], shown: Shown | undefined): string {
	const names = shown === undefined ? [] : shown.path.flatMap((_, i) => nameOf(getAt(shown.doc, shown.path.slice(0, i + 1))?.value) ?? []);
	const path = tokens.length === 0 ? "(whole item)" : pointerOf(tokens);
	return names.length === 0 ? path : `${path} — ${names.join(" › ")}`;
}

const isContainer = (value: unknown): boolean => Array.isArray(value) || isObject(value);
/** What is only replaced or removed by someone who was shown all of it. */
export const hasContents = (value: unknown): boolean => isContainer(value) || (typeof value === "string" && (value.length > SHORT_TEXT_MAX || /[\r\n]/.test(value)));

/**
 * Applies the edits in order, leaving `item` as it is; paths of a later edit mean the item as the earlier ones left it.
 * Each state shares with the one before all that its edit did not touch.
 */
export function applyEdits(item: unknown, edits: readonly Edit[], redact: (text: string) => string, key: string): { item: unknown; changes: Change[]; views: Views } {
	if (edits.length === 0 || edits.length > EDITS_MAX) throw new Refusal(`give 1 to ${EDITS_MAX} edits`);
	const views = itemViews(redact, { first: item, written: writtenBy(edits) });
	let doc = item;
	const changes: Change[] = [];
	for (const [n, edit] of edits.entries()) {
		const at = `edit ${n + 1} (${edit.op} \`${edit.path}\`)`;
		const tokens = pointerTokens(edit.path);
		const { op } = edit;
		if (op !== "remove" && edit.value === undefined) throw new Refusal(`${at} needs a value`);
		const value = op === "remove" ? undefined : structuredClone(edit.value);
		const before = doc;
		const needSeen = (existing: unknown, path: readonly string[]) => {
			if (existing === undefined || edit.seen === seenOf(key, pointerOf(tokens), existing)) return;
			if (hasContents(existing)) {
				throw new Refusal(`${at} replaces or removes something with contents (an object, a list, or a long or multi-line text): pass the \`seen\` that get returns for exactly that path (none is given when it was not shown whole; then change its smaller parts, if it has any)`);
			}
			if (edit.replace_hidden === true) return;
			const shown = views.at(before, path);
			if (shown === undefined || !isDeepStrictEqual(getAt(shown.doc, shown.path)?.value, existing)) {
				throw new Refusal(`${at} replaces or removes a value that was not shown to you, or not all of it. Only to set a new one on purpose (a new password), add \`replace_hidden: true\` to this edit: the old value, with everything hidden in it, is then lost.`);
			}
		};
		const changed = (path: string[], sides: { before?: unknown; after?: unknown }) => changes.push({ path, ...sides, items: { before, after: doc } });
		if (tokens.length === 0) {
			if (op === "remove") throw new Refusal(`${at}: the whole item is not removed with edit`);
			needSeen(doc, []);
			refuseMarkers(value, doc);
			doc = value;
			changed([], { before, after: value });
			continue;
		}
		const parent = getAt(doc, tokens.slice(0, -1))?.value;
		if (!isContainer(parent)) throw new Refusal(`${at}: there is nothing to hold it at \`${pointerOf(tokens.slice(0, -1))}\``);
		let last = tokens.at(-1)!;
		let existing: unknown;
		if (Array.isArray(parent)) {
			if (op === "add" && last === "-") last = String(parent.length);
			if (!INDEX.test(last) || Number(last) > parent.length - (op === "add" ? 0 : 1)) throw new Refusal(`${at}: no such position in a list of ${parent.length}`);
			if (op !== "add") existing = parent[Number(last)];
		} else {
			const object = parent as Record<string, unknown>;
			if (Object.hasOwn(object, last)) existing = object[last];
			else if (op !== "add") throw new Refusal(`${at}: there is nothing at that path`);
		}
		const path = [...tokens.slice(0, -1), last];
		needSeen(existing, path);
		if (value !== undefined) refuseMarkers(value, existing, pointerOf(path));
		const next = copyTo(doc, tokens.slice(0, -1));
		if (Array.isArray(next.holder)) {
			if (op === "add") next.holder.splice(Number(last), 0, value);
			else if (op === "replace") next.holder[Number(last)] = value;
			else next.holder.splice(Number(last), 1);
		} else if (op === "remove") delete (next.holder as Record<string, unknown>)[last];
		else (next.holder as Record<string, unknown>)[last] = value;
		doc = next.doc;
		changed(path, { ...(existing === undefined ? {} : { before: existing }), ...(value === undefined ? {} : { after: value }) });
	}
	views.end(doc);
	return { item: doc, changes, views };
}

/** What differs between two documents, at the smallest places that differ. */
export function changesBetween(before: unknown, after: unknown): Change[] {
	const out: Change[] = [];
	const items = { before, after };
	const removed = (path: string[], value: unknown) => out.push({ path, before: value, items });
	const added = (path: string[], value: unknown) => out.push({ path, after: value, items });
	const walk = (a: unknown, b: unknown, path: string[]): void => {
		if (isDeepStrictEqual(a, b)) return;
		if (isObject(a) && isObject(b)) {
			for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
				if (!Object.hasOwn(b, key)) removed([...path, key], a[key]);
				else if (!Object.hasOwn(a, key)) added([...path, key], b[key]);
				else walk(a[key], b[key], [...path, key]);
			}
		} else if (Array.isArray(a) && Array.isArray(b)) {
			let head = 0;
			while (head < a.length && head < b.length && isDeepStrictEqual(a[head], b[head])) head++;
			let tail = 0;
			while (tail < a.length - head && tail < b.length - head && isDeepStrictEqual(a[a.length - 1 - tail], b[b.length - 1 - tail])) tail++;
			const gone = a.slice(head, a.length - tail);
			const come = b.slice(head, b.length - tail);
			if (gone.length === come.length) gone.forEach((v, i) => walk(v, come[i], [...path, String(head + i)]));
			else {
				gone.forEach((v, i) => removed([...path, String(head + i)], v));
				come.forEach((v, i) => added([...path, String(head + i)], v));
			}
		} else out.push({ path, before: a, after: b, items });
	};
	walk(before, after, []);
	return out;
}

/** The changes as an approval card shows them: text, the old taken from the item as it was and the new from what it becomes. */
export function cardChanges(changes: readonly Change[], redact: (text: string) => string, views: Views = itemViews(redact)): ApprovalChange[] {
	return changes.map(({ path, items, ...sides }) => {
		const text = (shown: Shown | undefined): string => {
			const value = shown === undefined ? REDACTED : shownAt(shown.doc, shown.path);
			return typeof value === "string" ? value : JSON.stringify(value, null, 2);
		};
		const before = "before" in sides ? views.at(items.before, path) : undefined;
		const after = "after" in sides ? views.at(items.after, path) : undefined;
		// Named as it was, when something is there already.
		const where = whereIs(path, "before" in sides ? before : after);
		return { where, ...("before" in sides ? { before: text(before) } : {}), ...("after" in sides ? { after: text(after) } : {}) };
	});
}
