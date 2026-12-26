/** A chat shared with the household: two people talk to the agent, everyone sees who said what, and the agent hears the names. */
import { newChat } from "../lib/chats.ts";
import { assistant, expect, send, test } from "../lib/fixtures.ts";
import { SESSION_COOKIE } from "../lib/daemon.ts";
import { addMember } from "../lib/members.ts";

test("two people in one household chat: both names show above every message, on both screens, and the model hears them", async ({ app, daemon, browser }) => {
	// The owner starts a household chat (the toggle is there while it is empty) and speaks first.
	await newChat(app);
	await app.getByTestId("visibility-household").click();
	await expect(app.getByTestId("visibility-household")).toHaveAttribute("aria-checked", "true");
	await send(app, "turn off the kitchen lights");
	await expect(assistant(app, "turn off the kitchen lights")).toBeVisible({ timeout: 30_000 });
	// The model's message started with the name; the card still shows what was typed.
	await expect(assistant(app, /You said: “owner: turn off the kitchen lights”/)).toBeVisible();

	// A second person opens the same chat from their own browser and answers.
	const member = addMember(daemon, "Robin");
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	await context.addCookies([{ name: SESSION_COOKIE, value: member.session, url: daemon.url, httpOnly: true, sameSite: "Strict" }]);
	await context.addInitScript(() => localStorage.setItem("jeffi.tour", "done"));
	const page = await context.newPage();
	await page.goto(daemon.url);
	await page.locator("aside.sidebar").getByText("turn off the kitchen lights").first().click();
	await expect(page.locator(".row-user")).toHaveCount(1);
	await send(page, "and the porch light");
	await expect(assistant(page, /You said: “Robin: and the porch light”/)).toBeVisible({ timeout: 30_000 });

	for (const screen of [app, page]) {
		const rows = screen.locator(".row-user");
		await expect(rows).toHaveCount(2);
		await expect(rows.nth(0).locator(".user-author")).toHaveText("owner");
		await expect(rows.nth(0).locator(".prompt-text")).toHaveText("turn off the kitchen lights");
		await expect(rows.nth(1).locator(".user-author")).toHaveText("Robin");
		await expect(rows.nth(1).locator(".prompt-text")).toHaveText("and the porch light");
	}

	// The owner goes on in private: the names stay, the agent hears whose message was not the owner's, Robin's list has no copy.
	const row = app.locator("aside.sidebar .conv-row", { hasText: "Household" });
	await row.locator(".conv-menu-btn").click();
	await app.getByRole("menuitem", { name: /Continue in private/ }).click();
	await expect(app.locator("aside.sidebar .conv.current")).toContainText("(private)");
	await expect(app.locator(".row-user")).toHaveCount(2);
	await expect(app.locator(".row-user .user-author")).toHaveText(["Robin"]);
	await expect(app.locator(".row-user .prompt-text").nth(1)).toHaveText("and the porch light");
	await send(app, "good night");
	await expect(assistant(app, /You said: “good night”/)).toBeVisible({ timeout: 30_000 });
	await expect(page.locator("aside.sidebar").getByText("(private)")).toHaveCount(0);
	await expect(page.locator(".row-user")).toHaveCount(2);
	await context.close();
});

test("a private chat shows no author label and the model hears the plain text", async ({ app }) => {
	await send(app, "hello there");
	await expect(assistant(app, /You said: “hello there”/)).toBeVisible({ timeout: 30_000 });
	await expect(app.locator(".row-user .user-author")).toHaveCount(0);
});
