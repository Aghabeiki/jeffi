import type { Locator, Page } from "@playwright/test";
import { expect, send, test, tool } from "../lib/fixtures.ts";

const WORDS = "gateway up, dns up, internet up; ".repeat(120);
const rowsOf = (pre: Locator) => pre.evaluate((el) => Math.round(el.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(el).lineHeight)));
const run = (command: string) => `call bash ${JSON.stringify({ host: "rig-lab", command })}`;
/** The first line of the command names the call in the chat. */
const longLine = run(`echo '{"kind":"one-line","text":"${WORDS}"}'`);

for (const [name, size] of Object.entries({ desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } })) {
	test(`${name}: one very long line shows four rows, opens, and collapses back to its call`, async ({ app }) => {
		await app.setViewportSize(size);
		await send(app, longLine);
		const row = tool(app, "one-line");
		const pre = row.locator(".out-pre");
		const more = row.locator("button.out-more");
		await expect(more).toHaveText(/^… [\d,]+ characters \(click to expand\)$/, { timeout: 30_000 });
		expect(await rowsOf(pre)).toBe(4);
		// The call's own line is short as well.
		expect((await row.locator(".tool-head").boundingBox())!.height).toBeLessThan(110);

		await more.click();
		await expect(pre).toContainText('internet up; "}');
		expect(await rowsOf(pre)).toBeGreaterThan(15);
		await row.locator(".tool-head").scrollIntoViewIfNeeded();
		await expect(more).toHaveText("collapse");
		await expect(more).toBeInViewport();
		await more.click();
		await expect(row.locator(".tool-head")).toBeInViewport();
		expect(await rowsOf(pre)).toBe(4);
	});
}

test("opening an output while the answer still grows keeps its call in place", async ({ app }) => {
	await send(app, run("seq 1 30"));
	await expect(tool(app, "seq 1 30").locator("button.out-more")).toBeVisible({ timeout: 30_000 });
	// The scripted answer repeats the output word by word: seconds of growing text below the call.
	await send(app, longLine);
	const row = tool(app, "one-line");
	const more = row.locator("button.out-more");
	await expect(more).toBeVisible({ timeout: 30_000 });
	const answer = app.locator(".md").last();
	await expect(answer).toContainText("gateway up");
	const { moved, length } = await more.evaluate(async (button: HTMLElement) => {
		const head = button.closest(".tool")!.querySelector(".tool-head")!;
		const length = [...document.querySelectorAll(".md")].at(-1)!.textContent.length;
		const before = head.getBoundingClientRect().top;
		button.click();
		await new Promise((r) => setTimeout(r, 600));
		return { moved: Math.abs(head.getBoundingClientRect().top - before), length };
	});
	expect(moved).toBeLessThan(2);
	// The answer went on below, and one click follows it again.
	await app.locator(".jump-pill").click();
	await expect.poll(async () => (await answer.textContent())!.length).toBeGreaterThan(length);
	await expect(app.locator(".jump-pill")).toHaveCount(0);
});

test("lines that wrap count as the rows they take; short ones as before", async ({ app }) => {
	await send(app, run(`printf 'wrap\\n%s\\nlast\\n' '${WORDS.slice(0, 1000)}'`));
	const wrapped = tool(app, "wrap");
	await expect(wrapped.locator("button.out-more")).toContainText("+2 lines", { timeout: 30_000 });
	expect(await rowsOf(wrapped.locator(".out-pre"))).toBe(4);
	// Nine lines, the second wraps once: three show whole, six do not.
	await send(app, run(`printf 'nine\\n%s\\n' '${WORDS.slice(0, 130)}'; seq 3 9`));
	await expect(tool(app, "nine").locator("button.out-more")).toContainText("+6 lines", { timeout: 30_000 });
	await send(app, run("seq 1 9"));
	await expect(tool(app, "seq 1 9").locator("button.out-more")).toContainText("+5 lines", { timeout: 30_000 });
	await send(app, run("seq 1 5"));
	await expect(tool(app, "seq 1 5").locator(".out-pre")).toContainText("5", { timeout: 30_000 });
	await expect(tool(app, "seq 1 5").locator("button.out-more")).toHaveCount(0);
});

const clipboard = (page: Page) =>
	page.evaluate(async () => {
		const [item] = await navigator.clipboard.read();
		return { text: await (await item!.getType("text/plain")).text(), html: await (await item!.getType("text/html")).text() };
	});

test("a table in an answer copies as Markdown and as a real table", async ({ app }) => {
	await app.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await send(app, run("printf 'Checked.\\n\\n| Check | Result |\\n|---|---|\\n| **Firewall** | `73` rules |\\n'"));
	const button = app.getByTestId("table-copy");
	await expect(button).toHaveText("Copy", { timeout: 30_000 });
	await button.click();
	await expect(button).toHaveText("✓ Copied");
	const got = await clipboard(app);
	expect(got.text).toBe("| Check | Result |\n| --- | --- |\n| Firewall | 73 rules |");
	expect(got.html).toContain("<td><strong>Firewall</strong></td>");
});
