import type { FormattedShell, ShellToken } from "@jeffi/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { onToggle, TOGGLE_ATTR } from "../lib/focus.ts";
import { multiLine, RowCommand, ShellCommand } from "./ShellCommand.tsx";

const line = (...t: Array<[ShellToken["kind"], string]>): ShellToken[] => t.map(([kind, text]) => ({ kind, text }));
const render = (command: string, formatted?: FormattedShell) => renderToStaticMarkup(createElement(ShellCommand, { command, formatted }));
const fmt = (n: number): FormattedShell => ({ lines: Array.from({ length: n }, (_, i) => (i === 0 ? line(["program", "cat"], ["plain", " "], ["path", "/etc/hosts"]) : line(["operator", "|"], ["plain", " "], ["program", "wc"]))) });

describe("ShellCommand", () => {
	it("renders a one-line command exactly as before, with no spans and no toggle", () => {
		const html = render("ls -la /srv", fmt(1));
		expect(html).toBe('<pre class="approval-cmd"><code>ls -la /srv</code></pre>');
		expect(render("ls -la /srv")).toBe(html);
		expect(multiLine(fmt(1))).toBeUndefined();
	});

	it("shows up to three lines in full, without a toggle", () => {
		const html = render("x", fmt(3));
		expect(html.match(/class="sh-line"/g)).toHaveLength(3);
		expect(html).not.toContain("sh-toggle");
		expect(html).toContain('<span class="sh-program">cat</span>');
		expect(html).toContain('<span class="sh-path">/etc/hosts</span>');
	});

	it("collapses more than three lines to three and offers a keyboard-reachable toggle", () => {
		const html = render("x", fmt(7));
		expect(html.match(/class="sh-line"/g)).toHaveLength(3);
		expect(html).toContain("Show all 7 lines");
		expect(html).toContain('aria-expanded="false"');
		expect(html).toContain(`${TOGGLE_ATTR}=""`);
		expect(html).toContain('type="button"');
	});
});

describe("RowCommand", () => {
	it("renders every formatted line in a box with the id the row toggle points at", () => {
		const html = renderToStaticMarkup(createElement(RowCommand, { formatted: fmt(5), id: "t-cmd-1" }));
		expect(html).toContain('id="t-cmd-1"');
		expect(html.match(/class="sh-line"/g)).toHaveLength(5);
		expect(html).not.toContain("sh-toggle");
	});
});

describe("onToggle", () => {
	const el = (inside: boolean) => ({ closest: (sel: string) => (inside && sel === `[${TOGGLE_ATTR}]` ? {} : null) }) as unknown as EventTarget;
	it("recognises the toggle and its children only", () => {
		expect(onToggle(el(true))).toBe(true);
		expect(onToggle(el(false))).toBe(false);
		expect(onToggle(null)).toBe(false);
	});
});
