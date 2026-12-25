/** What a collapsed output keeps, and what a copied table looks like. */
import { describe, expect, it } from "vitest";
import { type AnsiLine, clipLines, parseAnsi } from "./ansi.ts";
import { markdownTable } from "./format.ts";

const text = (lines: AnsiLine[]) => lines.map((l) => l.map((s) => s.text).join(""));

describe("clipLines", () => {
	it("leaves a short output alone, one line over included", () => {
		const lines = parseAnsi("1\n2\n3\n4\n5");
		expect(clipLines(lines, 4, false)).toBe(lines);
	});

	it("keeps the first lines, or with tail the last ones, in their order", () => {
		const lines = parseAnsi("1\n2\n3\n4\n5\n6");
		expect(text(clipLines(lines, 4, false))).toEqual(["1", "2", "3", "4"]);
		expect(text(clipLines(lines, 4, true))).toEqual(["3", "4", "5", "6"]);
	});

	it("cuts one huge line, at the end that is not shown, and keeps its colours", () => {
		const lines = parseAnsi(`start \u001b[31m${"x".repeat(1_000_000)}\u001b[0m end`);
		const head = clipLines(lines, 4, false);
		expect(text(head)[0]).toMatch(/^start x+$/);
		expect(text(head)[0]).toHaveLength(1600);
		expect(head[0]![1]!.style).toEqual({ fg: "var(--ansi-red)" });
		const tail = text(clipLines(lines, 4, true));
		expect(tail[0]).toMatch(/^x+ end$/);
		expect(tail[0]).toHaveLength(1600);
	});
});

describe("markdownTable", () => {
	it("writes a head, a rule and rows; a cell stays on one line and keeps its pipes", () => {
		expect(markdownTable([["Check", "Result"], ["a | b", " two\n lines "]])).toBe("| Check | Result |\n| --- | --- |\n| a \\| b | two lines |");
	});
});
