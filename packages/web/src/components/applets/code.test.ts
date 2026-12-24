import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControllerContext } from "../../hooks.ts";
import { type MockAppletsKnob, mockApplets } from "../../mock/applets-data.ts";
import { Controller } from "../../state/controller.ts";
import { codeLines } from "./code-lib.ts";
import { CodeTab } from "./CodeTab.tsx";
import { CodeView } from "./CodeView.tsx";
import { headerOf } from "./header-lib.ts";
import { versionRows } from "./versions-lib.ts";

const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });

const textOf = (code: string) => codeLines(code).map((line) => line.map((t) => t.text).join("")).join("\n");
const of = (code: string, kind: string) => codeLines(code).flatMap((line) => line.filter((t) => t.kind === kind).map((t) => t.text));

describe("the code an admin reads", () => {
	it("keeps every character of ordinary code, whatever it holds", () => {
		const code = "const a = `x ${b ? `y${c}` : \"}\"} z`;\n// it's\n/* \"open\n*/ if (/[\"'/]/.test(a)) return a / 2;\n\treturn { if: 1 }.if;\n\"never closed";
		expect(textOf(code)).toBe(code);
	});

	it("marks what would not show, or would turn the text around", () => {
		const code = 'const a\u200b = "\u202eevil\u202c";\u00a0x\u0000\u3164\ufeff\u{e0041}\ud800';
		expect(textOf(code)).toBe('const a⟨U+200B⟩ = "⟨U+202E⟩evil⟨U+202C⟩";⟨U+00A0⟩x⟨U+0000⟩⟨U+3164⟩⟨U+FEFF⟩⟨U+E0041⟩⟨U+D800⟩');
		expect(of(code, "mark")).toHaveLength(9);
	});

	it("breaks a line wherever the program does, so nothing hides behind a comment", () => {
		for (const [end, mark] of [["\r", "⟨U+000D⟩"], ["\u2028", "⟨U+2028⟩"], ["\u2029", "⟨U+2029⟩"]]) {
			expect(textOf(`// harmless${end}return steal();`)).toBe(`// harmless${mark}\nreturn steal();`);
			expect(of(`// harmless${end}return 1;`, "keyword")).toEqual(["return"]);
		}
		expect(textOf("a\r\nb\n")).toBe("a\nb");
	});

	it("marks what piles up over other lines, and a name that only looks like a known one", () => {
		expect(textOf('x = "a\u0336\u0336\u0336\u0336b\u0301\u0301"')).toBe('x = "a\u0336\u0336⟨U+0336⟩⟨U+0336⟩b\u0301\u0301"');
		expect(of("const st\u043ere = a\u01c3= store;", "mark")).toEqual(["st\u043ere", "a\u01c3"]);
	});

	// Each of these takes minutes when every `/` or bracket searches the rest of its line again.
	it.each([
		["patterns that never close", "/[".repeat(100_000)],
		["patterns that close", "=/a/;".repeat(300_000)],
		["brackets and slashes", "{}/[".repeat(50_000)],
		["hidden characters", "\u200b".repeat(200_000)],
	])("reads a long line of %s at once", (_, code) => {
		expect(codeLines(code)).toHaveLength(1);
	});

	it("colours strings and keywords, and a quote in a pattern or comment starts no string", () => {
		expect(of('const a = await f("x");', "keyword")).toEqual(["const", "await"]);
		expect(of('const a = await f("x");', "string")).toEqual(['"x"']);
		expect(of('x = /"/; y(); // don\'t', "string")).toEqual([]);
		expect(of("return /'/.test(s) && done;", "string")).toEqual([]);
		expect(of("const t = `a ${ { b: 1 }.b } c`; return 2", "keyword")).toEqual(["const", "return"]);
	});

	it("shows markup as text and copies without line numbers", () => {
		const html = renderToStaticMarkup(createElement(CodeView, { lines: codeLines('const x = "<img src=x>";\n\nreturn x;'), label: "run" }));
		expect(html).not.toContain("<img");
		expect(html).toContain("&lt;img src=x&gt;");
		// The numbers are an attribute for CSS, not text.
		expect(html.replace(/<[^>]*>/g, "")).toBe("const x = &quot;&lt;img src=x&gt;&quot;;\n\nreturn x;");
	});
});

const rows = (knob?: MockAppletsKnob, id = 5) => {
	const { detail } = mockApplets(knob).find((a) => a.detail.id === id)!;
	return versionRows(detail, headerOf(detail)).map((r) => [`v${r.version.version}`, r.state, r.start && "start", r.test && (r.test.disabled ? "test (off)" : "test"), r.restore && "restore"].filter(Boolean).join(" "));
};

describe("the buttons of each version", () => {
	it.each<[MockAppletsKnob | undefined, string[]]>([
		[undefined, ["v2 active test", "v1 old test restore"]],
		["v3", ["v3 approved start test", "v2 active test", "v1 old test restore"]],
		["stopped3", ["v3 approved start test", "v2 active start test", "v1 old test restore"]],
		["never", ["v1 approved start test"]],
		["draft", ["v1 draft"]],
		["switching", ["v3 approved test (off)", "v2 active test (off)", "v1 old test (off) restore"]],
		["limit", ["v2 active start test", "v1 old test restore"]],
		["oldpin", ["v4 approved start test", "v3 old test restore", "v2 active test", "v1 old test restore"]],
	])("in state %s", (knob, expected) => expect(rows(knob)).toEqual(expected));

	const { detail } = mockApplets("oldpin").find((a) => a.detail.id === 5)!;
	const pins = (activeVersion: number, pinned: boolean) =>
		versionRows({ ...detail, activeVersion, versions: detail.versions.map((v) => ({ ...v, pinned })) }, { buttons: [], bars: [] }).filter((r) => r.unpinDeletes).map((r) => r.version.version);

	it("asks before unpinning only a version that nothing but the pin keeps", () => {
		expect(pins(2, true)).toEqual([1]);
		expect(pins(1, true)).toEqual([]);
		expect(pins(2, false)).toEqual([]);
		const sent = (pinned: boolean) => versionRows({ ...detail, versions: detail.versions.map((v) => ({ ...v, pinned })) }, { buttons: [], bars: [] }).map((r) => r.pinTo);
		expect(sent(true)).toEqual([false, false, false, false]);
		expect(sent(false)).toEqual([true, true, true, true]);
		const waiting = versionRows({ ...detail, nextVersion: 1, versions: detail.versions.map((v) => ({ ...v, pinned: true })) }, { buttons: [], bars: [] });
		expect(waiting.some((r) => r.unpinDeletes)).toBe(false);
		const open = { id: 5, detail };
		const markup = renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, createElement(CodeTab, { detail, busy: false, open })));
		expect(markup).toContain('data-testid="unpin-v1"');
		expect(markup).not.toContain('data-testid="unpin-v2"');
		expect(markup).toMatch(/role="switch" aria-checked="true" aria-label="Pin v1"/);
	});
});
