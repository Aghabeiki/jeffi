import type { ApprovalRequest } from "@jeffi/shared/protocol";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControllerContext } from "../hooks.ts";
import { Controller } from "../state/controller.ts";
import { ApprovalBatchPrompt } from "./ApprovalBatchPrompt.tsx";
import { ApprovalChanges, observed } from "./ApprovalChanges.tsx";
import { ApprovalPrompt } from "./ApprovalPrompt.tsx";
import { approvalScopeKey } from "../lib/transcript.ts";
import { toolLabel, toolSummary } from "../lib/tools.ts";

const card: ApprovalRequest = {
	id: "a1", conversationId: "c1", callId: "k1", tool: "ha_config", summary: "ha_config", arguments: { action: "edit" }, createdAt: 0, expiresAt: Date.now() + 60_000,
	verdict: { action: "ask", class: "write", rule: "r", reason: "r" },
	home: { line: "Change the default dashboard (changes below)" },
	changes: [{ where: "/views/0/title — Kitchen", before: "Kitchen", after: "Cooking" }],
};

const render = (element: React.ReactNode) => {
	const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
	return renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, element));
};

describe("changes on an approval card", () => {
	it("shows where, what goes and what comes, and folds the whole call away", () => {
		const html = render(createElement(ApprovalPrompt, { approval: card, active: false }));
		expect(html).toContain("/views/0/title — Kitchen");
		expect(html).toContain('<div class="diff-line diff-del">');
		expect(html).toMatch(/diff-add.*Cooking/s);
		expect(html).toMatch(/<details class="approval-call"><summary[^>]*>Whole call<\/summary>/);
		expect(html).not.toContain("Shortened");
	});

	it("says when something was shortened, and shows a change between two hidden values", () => {
		const html = render(createElement(ApprovalChanges, { changes: [{ where: "/password", before: "[REDACTED]", after: "[REDACTED]" }], cut: true }));
		expect(html).toContain("Some long texts are shortened");
		expect(html).toContain("diff-del");
		expect(html).toContain("diff-add");
	});

	it("says that a list goes on until its end is reached, and keeps the line's place then", () => {
		const at = (isIntersecting: boolean, height = 200) => ({ isIntersecting, rootBounds: { height } });
		const fresh = { below: false, long: false };
		expect(observed(fresh, at(true))).toEqual(fresh);
		expect(observed(fresh, at(false, 0))).toBe(fresh);
		const more = observed(fresh, at(false));
		expect(more).toEqual({ below: true, long: true });
		expect(observed(more, at(true))).toEqual({ below: false, long: true });
		expect(render(createElement(ApprovalChanges, { changes: card.changes!, cut: false }))).toContain('<li class="changes-end" aria-hidden="true"></li></ol>');
		const css = readFileSync(join(__dirname, "../styles/approvals.css"), "utf8");
		expect(css).toMatch(/\.changes-more \{[^}]*[^-]mask-image/);
		expect(css).toMatch(/\.changes-read \{\s*visibility: hidden;/);
	});

	it("shows them in a batch card too", () => {
		const html = render(createElement(ApprovalBatchPrompt, { approvals: [card, { ...card, id: "a2" }], active: false }));
		expect(html.match(/data-testid="approval-changes"/g)).toHaveLength(2);
		expect(html).not.toContain('class="batch-call"');
	});
});

describe("a runbook on an approval card", () => {
	const runbook: ApprovalRequest = {
		...card,
		tool: "runbook_save",
		summary: "Replace runbook evening-check",
		arguments: { name: "evening-check", description: "When the day ends.", body: "# Steps\n**Look** at <b>the</b> doors." },
		verdict: { action: "ask", class: "destructive", rule: "actor.runbook-save", reason: "Read all of it." },
		changes: [
			{ where: "Description", before: "When the day ends.", after: "When the day ends.", unchanged: true },
			{ where: "Text", before: "# Steps", after: "# Steps\n**Look** at <b>the</b> doors." },
		],
	};
	delete runbook.home;

	it("has a plain title and line, shows the text as it is written, and not the call again", () => {
		const html = render(createElement(ApprovalPrompt, { approval: runbook, active: false }));
		expect(html).toMatch(/class="approval-title">Save runbook<\/span>/);
		expect(html).toContain("Replace runbook evening-check");
		expect(html).toContain("**Look** at &lt;b&gt;the&lt;/b&gt; doors.");
		expect(html).not.toContain("approval-cmd");
		expect(html).not.toContain("Whole call");
	});

	it("shows what stays as plain lines, neither removed nor added", () => {
		const html = render(createElement(ApprovalChanges, { changes: runbook.changes!.slice(0, 1), cut: false }));
		expect(html).toContain("diff-ctx");
		expect(html).not.toMatch(/diff-(add|del)/);
	});

	it("is never put together with another one in a batch", () => {
		expect(approvalScopeKey(runbook)).not.toBe(approvalScopeKey({ ...runbook, id: "a2" }));
	});

	it("reads by its name in the chat", () => {
		expect(toolLabel("runbook_save")).toBe("Save runbook");
		expect(toolSummary("runbook_save", runbook.arguments)).toBe("evening-check");
	});
});

it("leaves the height limit of a long command to Home Assistant cards, as before", () => {
	const css = readFileSync(join(__dirname, "../styles/approvals.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
	const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, " "), height: /max-height:\s*([^;]+);/.exec(body!)?.[1] }));
	const heights = (selector: string) => rules.filter((r) => r.selector === selector).flatMap((r) => r.height ?? []);
	expect(heights(".approval-cmd")).toEqual([]);
	expect(heights(".approval-home .approval-cmd")).toEqual(["14em", "9em"]);
	expect(rules.map((r) => r.selector)).toContain(".approval-changes");
});
