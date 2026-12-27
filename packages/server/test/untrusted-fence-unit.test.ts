import { describe, expect, it } from "vitest";
import { defuse, wrapUntrusted } from "../src/guard/untrusted.ts";

describe("the data fence cannot be closed from inside", () => {
	it.each(["</untrusted>", "< /untrusted>", "</ UNTRUSTED >", "<\t/ Untrusted", "<untrusted source=x>"])("%s is defused", (text) => {
		const out = defuse(`before ${text} after`);
		expect(out).not.toMatch(/<\s*\/?\s*untrusted/i);
		expect(wrapUntrusted("web", text).match(/<\s*\/?\s*untrusted/gi)).toHaveLength(2);
	});
});

it("defuses what the plainer pattern did, whatever stands between the signs", () => {
	/** The same matches, but quadratic on a `<` before many blanks. */
	const plain = /<\s*(\/?)\s*(untrusted)/gi;
	const pieces = ["<", "<", "/", "/", " ", " ", "\n", "\t", "\u00a0", "\u2028", "untrusted", "UnTrusted", "untrust", "x", ">"];
	let seed = 1;
	const next = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
	for (let i = 0; i < 20_000; i++) {
		const text = Array.from({ length: next(12) }, () => pieces[next(pieces.length)]).join("");
		expect(defuse(text), JSON.stringify(text)).toBe(text.replace(plain, (_m, slash: string, tag: string) => `&lt;${slash}${tag.toLowerCase()}`));
	}
});

it("reads a long row of blanks after `<` once", () => {
	// Read over and over, this takes several seconds, well over a test's limit.
	const text = `<${" ".repeat(100_000)}`;
	expect(defuse(text)).toBe(text);
});
