/**
 * The card judges the states between two edits without redacting each of them whole. The reference here is the slow way:
 * no change shows a string that the whole item, redacted as it is at that state, hides. And the whole item is redacted a
 * fixed number of times, however many edits a call has.
 */
import { describe, expect, it } from "vitest";
import { redactText } from "../src/guard/redact.ts";
import { applyEdits, cardChanges, type Edit, getAt, hasContents, pointerOf, pointerTokens, seenOf, shownDocument } from "../src/ha/document.ts";
import { TEST_KEY } from "./ha-tools-rig.ts";

const VAULT = "tulip-orchard-9";
const redact = (text: string) => redactText(text).replaceAll(VAULT, "***");
const SECRET = /zq\d+s|tulip-orchard-9/g;

let random = 0;
/** A fixed sequence (mulberry32), so that a failure comes back. */
function below(n: number): number {
	random = (random + 0x6d2b79f5) | 0;
	let t = Math.imul(random ^ (random >>> 15), 1 | random);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return (((t ^ (t >>> 14)) >>> 0) % n);
}

let made = 0;
const secret = () => `zq${made++}s`;

type Kind = () => Record<string, unknown>;
/** Secrets that names and their own line give away. */
const PLAIN: readonly Kind[] = [
	() => ({ password: secret() }),
	() => ({ api_key: secret(), name: "x" }),
	() => ({ headers: { Authorization: `Bearer ${secret()}` } }),
	() => ({ secrets: [secret(), [secret()]] }),
	() => ({ passwords: [secret()] }),
	() => ({ credentials: secret() }),
	() => ({ credentials: { user: "a", password: secret() } }),
	() => ({ name: "DB_PASSWORD", value: secret() }),
	() => ({ value: secret(), name: "api_token" }),
	() => ({ name: "plain", value: secret() }),
	() => ({ Name: "SMTP_PASS", Value: { now: secret() } }),
	() => ({ token: { inner: secret() } }),
	() => ({ note: `password: ${secret()} and more` }),
	() => ({ url: `https://u:${secret()}@h/x` }),
	() => ({ v: VAULT }),
	() => ({ content: `line\napi_key=${secret()}\nend` }),
	() => ({ "x curl ": `x -u a:${secret()}` }),
	() => ({ tokens: [secret(), 12] }),
	() => ({ type: "tile", title: secret() }),
];
/** Texts that make the redaction of the whole go on past their own line. */
const REACHING: readonly Kind[] = [
	() => ({ a: "-----BEGIN PRIVATE KEY-----" }),
	() => ({ a: "set password=" }),
	() => ({ a: "password: '" }),
	() => ({ a: "password=[" }),
	() => ({ a: "token: Bearer " }),
	() => ({ a: "<password>" }),
	() => ({ a: "define('DB_PASSWORD', " }),
	() => ({ "api_key=": 1 }),
	() => ({ secrets: [{ kept: secret() }, "x"] }),
];

/** What ends them: nothing by itself. */
const CLOSING: readonly Kind[] = [() => ({ z: "-----END PRIVATE KEY-----" }), () => ({ z: "</password>" })];

const item = (kinds: readonly Kind[], depth: number): Record<string, unknown> => ({
	...kinds[below(kinds.length)]!(),
	...(depth > 0 ? { cards: Array.from({ length: 1 + below(3) }, () => item(kinds, depth - 1)) } : {}),
});

function pointers(value: unknown, tokens: string[] = []): string[][] {
	const children = value !== null && typeof value === "object" ? Object.entries(value) : [];
	return [tokens, ...children.flatMap(([key, child]) => pointers(child, [...tokens, key]))];
}

/** One edit that the item as it is now accepts; often one that depends on the item's names and positions. */
function edit(doc: unknown, kinds: readonly Kind[]): Edit {
	const all = pointers(doc).slice(1);
	if (all.length === 0) return { op: "add", path: "/views", value: [item(kinds, 1)] };
	const tokens = all[below(all.length)]!;
	const path = pointerOf(tokens);
	const existing = getAt(doc, tokens)!.value;
	const proof = hasContents(existing) ? { seen: seenOf(TEST_KEY, path, existing) } : { replace_hidden: true };
	const holder = getAt(doc, tokens.slice(0, -1))!.value;
	const value = [() => item(kinds, below(2)), () => secret(), () => "DB_PASSWORD", () => "plain"][below(4)]!();
	const op = below(6);
	if (op === 0) return { op: "remove", path, ...proof };
	if (op === 1 && Array.isArray(holder)) return { op: "add", path, value };
	if (op === 2) {
		const at = pointers(doc).filter((p) => Array.isArray(getAt(doc, p)!.value));
		if (at.length > 0) return { op: "add", path: `${pointerOf(at[below(at.length)]!)}/-`, value };
	}
	if (op === 3 && !Array.isArray(holder)) return { op: "add", path: pointerOf([...tokens.slice(0, -1), ["name", "value", "password", "other"][below(4)]!]), value: secret(), replace_hidden: true };
	return { op: "replace", path, value, ...proof };
}

/** Some edits, each made for the item as the ones before it leave it. */
function edits(start: unknown, kinds: readonly Kind[], count: number): Edit[] {
	const made: Edit[] = [];
	let doc = start;
	for (let tries = 0; made.length < count && tries < count * 4; tries++) {
		const next = edit(doc, kinds);
		const tokens = pointerTokens(next.path);
		if (next.op === "add" && tokens.at(-1) !== "-" && getAt(doc, tokens) !== undefined && !Array.isArray(getAt(doc, tokens.slice(0, -1))!.value)) continue;
		try {
			doc = applyEdits(doc, [next], redact, TEST_KEY).item;
		} catch {
			continue;
		}
		made.push(next);
	}
	return made;
}

const found = (text: string | undefined) => text?.match(SECRET) ?? [];

/** Compares every change of the card with the whole item at its state; returns how many values it compared. */
function compare(kinds: readonly Kind[], seed: number): { compared: number; shown: number } {
	random = seed;
	const start = { title: "Home", views: Array.from({ length: 1 + below(3) }, () => item(kinds, below(3))) };
	const planned = edits(start, kinds, 2 + below(7));
	const kept = structuredClone(start);
	const { changes, views } = applyEdits(start, planned, redact, TEST_KEY);
	expect(start).toEqual(kept);
	let compared = 0;
	let shown = 0;
	cardChanges(changes, redact, views).forEach((card, i) => {
		const change = changes[i]!;
		// The place is named as it was, when something was there.
		const named = shownDocument(change.items["before" in change ? "before" : "after"], redact);
		expect(found(card.where).filter((s) => !JSON.stringify(named).includes(s)), `seed ${seed}, change ${i} ${card.where}`).toEqual([]);
		for (const side of ["before", "after"] as const) {
			const text = card[side];
			if (text === undefined) continue;
			const whole = new Set(found(JSON.stringify(shownDocument(change.items[side], redact))));
			const extra = found(text).filter((s) => !whole.has(s));
			expect(extra, `seed ${seed}, change ${i} ${side} ${card.where}: ${JSON.stringify(planned)}`).toEqual([]);
			compared++;
			shown += found(text).length;
		}
	});
	return { compared, shown };
}

describe("the card of many edits shows no more than the whole item at each state", () => {
	it.each([0, 1, 2, 3])("with secrets that names give away (part %i)", (part) => {
		let compared = 0;
		let shown = 0;
		for (let seed = part * 100; seed < part * 100 + 60; seed++) {
			const result = compare(PLAIN, seed);
			compared += result.compared;
			shown += result.shown;
		}
		// Not by hiding everything.
		expect(compared).toBeGreaterThan(200);
		expect(shown).toBeGreaterThan(20);
	});

	it.each([0, 1, 2, 3])("with texts that reach past their line (part %i)", (part) => {
		for (let seed = 1000 + part * 100; seed < 1000 + part * 100 + 50; seed++) compare([...PLAIN, ...REACHING, ...CLOSING], seed);
	});

	it.each(REACHING.map((kind, i) => [i, kind] as const))("hides between the edits when a written text reaches (%i)", (_i, kind) => {
		const start = { a: "x", list: ["zq1s", "zq2s"], z: "x" };
		const written = Object.entries(kind())[0]!;
		const planned: Edit[] = [{ op: "add", path: `/${written[0]}`, value: written[1], replace_hidden: true }, { op: "replace", path: "/list/0", value: "zq3s", replace_hidden: true }, { op: "remove", path: `/${written[0]}`, seen: seenOf(TEST_KEY, `/${written[0]}`, written[1]), replace_hidden: true }];
		const { changes, views } = applyEdits(start, planned, redact, TEST_KEY);
		expect(cardChanges(changes, redact, views)[1]!.after).toBe("[REDACTED]");
	});
});

describe("a text that another line's key hides", () => {
	// Alone `x -u a:zq1s` is readable; after the key `x curl ` the whole hides it, and with it the same text anywhere.
	const text = "x -u a:zq1s";
	const second = (start: unknown, planned: Edit[]) => {
		const { changes, views } = applyEdits(start, planned, redact, TEST_KEY);
		return cardChanges(changes, redact, views)[1]!.after;
	};
	const add = (path: string, value: string): Edit => ({ op: "add", path, value });
	const remove = (path: string): Edit => ({ op: "remove", path, replace_hidden: true });

	it("is not shown between the edits when the item holds it", () => {
		expect(second({ "x curl ": text }, [add("/a", "x"), add("/b", text), remove("/x curl ")])).toBe("[REDACTED]");
	});

	it("is not shown between the edits when an edit wrote it", () => {
		expect(second({}, [add("/x curl ", text), add("/b", text), remove("/x curl ")])).toBe("[REDACTED]");
	});
});

describe("an object under `credentials`", () => {
	it("is shown by its own names, and a text or list there is not", () => {
		expect(shownDocument({ credentials: { user: "kept", password: "zq1s" }, list: { credentials: ["zq2s"] } }, redact))
			.toEqual({ credentials: { user: "kept", password: "[REDACTED]" }, list: { credentials: ["[REDACTED]"] } });
	});
});

describe("the cost of many edits", () => {
	const board = () => ({ views: [{ title: "A", cards: Array.from({ length: 200 }, (_, i) => ({ type: "tile", name: `Lamp ${i}` })) }] });

	/** How often the redaction is given a text as long as most of the item. */
	function wholes(count: number): number {
		const size = JSON.stringify(board()).length / 2;
		let seen = 0;
		const counting = (text: string) => {
			if (text.length > size) seen++;
			return redactText(text);
		};
		const planned = Array.from({ length: count }, (_, i): Edit => ({ op: "replace", path: `/views/0/cards/${i}/name`, value: `New ${i}` }));
		const { changes, views } = applyEdits(board(), planned, counting, TEST_KEY);
		expect(cardChanges(changes, counting, views).at(-1)).toMatchObject({ before: `Lamp ${count - 1}`, after: `New ${count - 1}` });
		return seen;
	}

	it("redacts the whole item as often for 50 edits as for 1", () => {
		const one = wholes(1);
		expect(one).toBeGreaterThan(0);
		expect(wholes(50)).toBe(one);
	});
});
