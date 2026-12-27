import { assistant, expect, send, test, tool } from "../lib/fixtures.ts";
import { onRig } from "../lib/rig.ts";

test("esc interrupts a long-running bash with streaming output", async ({ app }) => {
	await send(app, "long rig-lab 120");
	const row = tool(app, "seq 1 120");
	await expect(row.locator(".out-pre")).toContainText("tick 3 of 120", { timeout: 30_000 });
	await expect(app.locator(".statusline")).toContainText("esc");
	await app.locator(".composer-input").press("Escape");
	await expect(row.locator(".tool-diag")).toContainText("Interrupted", { timeout: 15_000 });
	await expect(app.locator(".statusline")).not.toContainText("esc to interrupt");
	// The remote loop is gone too.
	await expect.poll(() => onRig("rig-lab", "ps -eo args | grep '[s]eq 1 120' || true"), { timeout: 10_000 }).toBe("");
});

test("steer and follow-up queue, and withdraw", async ({ app }) => {
	await send(app, "long rig-lab 16");
	await expect(tool(app, "seq 1 16").locator(".out-pre")).toContainText("tick 1", { timeout: 30_000 });
	await send(app, "follow up one");
	await send(app, "withdraw me");
	const queue = app.locator(".queue");
	await expect(queue.locator(".queued")).toHaveCount(2);
	await expect(queue.locator(".queued").first()).toContainText("queued");
	await queue.getByRole("button", { name: "Withdraw queued message: withdraw me" }).click();
	await expect(queue.locator(".queued")).toHaveCount(1);
	await app.getByRole("button", { name: /follow up after this run/ }).click();
	await send(app, "steer now");
	await expect(queue.locator(".queued", { hasText: "steer now" })).toContainText("steer");
	// The steer lands in the current run (after the loop's result), then the follow-up runs.
	await expect(assistant(app, "You said: “steer now”")).toBeVisible({ timeout: 30_000 });
	await expect(assistant(app, "You said: “follow up one”")).toBeVisible({ timeout: 30_000 });
	await expect(app.locator(".row-user", { hasText: "withdraw me" })).toHaveCount(0);
	await expect(app.locator(".row-user.outgoing")).toHaveCount(0);
	const users = await app.locator(".row-user .prompt-text").allTextContents();
	expect(users).toEqual(["long rig-lab 16", "steer now", "follow up one"]);
});

test("/new, /compact and /reset", async ({ app }) => {
	await send(app, "/new Disk work");
	await expect(app.locator(".top-title-text")).toHaveText("Disk work");
	await expect(app.locator(".conv.current")).toContainText("Disk work");
	for (const text of ["first question", "second question", "third question"]) {
		await send(app, text);
		await expect(assistant(app, `You said: “${text}”`)).toBeVisible({ timeout: 30_000 });
	}
	await send(app, "/compact keep the disk findings");
	await expect(app.locator(".row-notice", { hasText: "summarized" })).toBeVisible({ timeout: 30_000 });
	await send(app, "after compaction");
	await expect(assistant(app, "You said: “after compaction”")).toBeVisible({ timeout: 30_000 });
	await send(app, "/reset continue with nginx next");
	await expect(app.locator(".row-notice", { hasText: "Context reset. Handoff: continue with nginx next" })).toBeVisible();
	await send(app, "after reset");
	await expect(assistant(app, "You said: “after reset”")).toBeVisible({ timeout: 30_000 });
	// The root conversation is untouched.
	await app.locator(".conv", { hasText: "Main" }).click();
	await expect(app.locator(".top-title-text")).toHaveText("Main");
	await expect(app.locator(".row-user", { hasText: "first question" })).toHaveCount(0);
});

test("load earlier on a long conversation", async ({ app }) => {
	await send(app, "bulk 150");
	await expect(assistant(app, "Listed the inventory 150 times.")).toBeVisible({ timeout: 60_000 });
	await app.reload();
	await expect(assistant(app, "Listed the inventory 150 times.")).toBeVisible();
	await expect(app.locator(".list-edge").first()).toHaveText(/scroll for earlier/);
	const scroller = app.locator(".scroller");
	await expect(app.locator(".row-user", { hasText: "bulk 150" })).toHaveCount(0);
	// With the wheel, as a person does.
	await scroller.hover();
	for (let i = 0; i < 40; i++) {
		await app.mouse.wheel(0, -100_000);
		if ((await app.locator(".list-edge", { hasText: "beginning of conversation" }).count()) > 0) break;
		await app.waitForTimeout(250);
	}
	await expect(app.locator(".list-edge", { hasText: "beginning of conversation" })).toBeVisible();
	await expect(app.locator(".row-user", { hasText: "bulk 150" })).toBeVisible();
});

test("reading back without a gesture is not thrown to the bottom", async ({ app }) => {
	await send(app, "bulk 150");
	await expect(assistant(app, "Listed the inventory 150 times.")).toBeVisible({ timeout: 60_000 });
	await app.reload();
	await expect(app.locator(".list-edge").first()).toHaveText(/scroll for earlier/);
	const scroller = app.locator(".scroller");
	const height = () => scroller.evaluate((e) => e.scrollHeight);
	// The list's own scroll to the bottom on opening settles first: it re-applies while the rows are being measured.
	await app.waitForTimeout(1500);
	const before = await height();
	// As a screen reader or find in page does: the list moves up with no wheel, touch, key or mouse.
	await scroller.evaluate((e) => {
		e.scrollTop = 0;
	});
	await expect.poll(height).toBeGreaterThan(before); // the earlier page arrived
	await app.waitForTimeout(500); // the list re-pins on the next frame, if it is going to
	expect(await scroller.evaluate((e) => e.scrollHeight - e.clientHeight - e.scrollTop)).toBeGreaterThan(64);
});

test("continue after a failed run", async ({ app }) => {
	await send(app, "break");
	const failure = app.locator(".row-failure");
	await expect(failure).toBeVisible({ timeout: 30_000 });
	await expect(failure).toContainText("The model did not answer");
	await expect(app.locator(".row-assistant .stopped, .row-failure")).toContainText(["scripted failure"]);
	await failure.getByRole("button", { name: "Retry" }).click();
	await expect(assistant(app, "Recovered: this answer came from")).toBeVisible({ timeout: 30_000 });
	await expect(app.locator(".row-failure")).toHaveCount(0);
});
