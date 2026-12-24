/**
 * Fork, rewind and the idle compaction settings, against a real server with the scripted model: a copy from the row menu
 * outlives its original, a rewind on a phone (390×844) puts the message back in the input unsent, and the Settings,
 * General values survive a reload.
 */
import type { Locator, Page } from "@playwright/test";
import { assistant, expect, send, test } from "../lib/fixtures.ts";
import { closeSettings, openSettings } from "../lib/settings.ts";

async function sidebar(app: Page): Promise<Locator> {
	const toggle = app.getByRole("button", { name: "Show sidebar" });
	if ((await app.locator("aside.sidebar.open").count()) === 0 && (await toggle.isVisible())) await toggle.click();
	return app.locator("aside.sidebar");
}

/** The sidebar row's title, matched whole: a copy's title contains its original's. */
function row(side: Locator, title: string): Locator {
	return side.getByText(title, { exact: true });
}

/** Send `text` and wait for the scripted model to answer it. */
async function say(app: Page, text: string) {
	await send(app, text);
	await expect(assistant(app, `You said: “${text}”`)).toBeVisible({ timeout: 30_000 });
}

async function twoTurns(app: Page, first: string, second: string) {
	const side = await sidebar(app);
	await side.getByRole("button", { name: "New chat" }).click();
	await expect(app.locator(".transcript-empty")).toBeVisible();
	await say(app, first);
	await say(app, second);
}

/** The open chat holds exactly these messages of the person, each with its answer. */
async function expectTurns(app: Page, ...texts: string[]) {
	await expect(app.locator(".row-user .prompt-text")).toHaveText(texts);
	await expect(app.locator(".row-assistant .said")).toHaveCount(texts.length);
	for (const text of texts) await expect(assistant(app, `You said: “${text}”`)).toBeVisible();
}

async function reload(app: Page) {
	await app.reload();
	await expect(app.locator(".composer-input")).toBeVisible();
	await expect(app.locator(".conn-banner")).toHaveCount(0, { timeout: 30_000 });
	await expect(app.locator(".transcript-loading")).toHaveCount(0);
}

test("fork from the row menu: the copy has both turns, and is complete and answers after the original is deleted", async ({ app }) => {
	const [first, second] = ["hello fork one", "hello fork two"];
	const copy = `${first} (copy)`;
	await twoTurns(app, first, second);

	const side = await sidebar(app);
	await side.getByRole("button", { name: `Actions for ${first}`, exact: true }).click();
	await side.getByRole("menuitem", { name: "Fork" }).click();
	await expect(app.locator(".top-title-text")).toHaveText(copy);
	await expectTurns(app, first, second);

	await side.getByRole("button", { name: `Actions for ${first}`, exact: true }).click();
	await side.getByRole("menuitem", { name: "Delete…" }).click();
	await app.getByTestId("delete-confirm").click();
	await expect(app.getByTestId("delete-dialog")).toHaveCount(0);
	await expect(row(side, first)).toHaveCount(0);

	// From the server's store, not from what the page still holds.
	await reload(app);
	await expect(row(side, first)).toHaveCount(0);
	await row(side, copy).click();
	await expect(app.locator(".top-title-text")).toHaveText(copy);
	await expectTurns(app, first, second);
	await say(app, "hello fork three");
	await expectTurns(app, first, second, "hello fork three");
});

test.describe("phone", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("rewind on the second message: a new chat with the first turn, the second message waiting unsent in the input", async ({ app }) => {
		const [first, second] = ["hello rewind one", "hello rewind two"];
		await twoTurns(app, first, second);

		await app.locator(".row-user", { hasText: second }).getByTestId("rewind").click();
		const dialog = app.getByTestId("rewind-dialog");
		await expect(dialog).toContainText(second);
		await expect(dialog).toContainText("A new chat is made from everything before this message. This chat stays as it is.");
		await expect(dialog).toContainText("Actions already done (lights, files, commands) are not undone.");
		await expect(dialog).toContainText("Your message waits in the new chat's input. It is not sent.");
		await dialog.getByRole("button", { name: "Rewind" }).click();
		await expect(dialog).toHaveCount(0);

		await expect(app.locator(".top-title-text")).toHaveText(`${first} (copy)`);
		await expect(app.locator(".composer-input")).toHaveValue(second);
		await expectTurns(app, first);

		const side = await sidebar(app);
		await row(side, first).click();
		await expect(app.locator(".top-title-text")).toHaveText(first);
		await expectTurns(app, first, second);
	});
});

test("Settings, General: idle compaction stays off after a reload, and on again with another number", async ({ app }) => {
	let screen = await openSettings(app, "general");
	const toggle = () => screen.getByTestId("general-compactIdle");
	const minutes = () => screen.getByTestId("general-compactIdleMinutes");
	const save = async () => {
		await screen.getByTestId("owner-save").click();
		await expect(screen.getByTestId("owner-saved")).toBeVisible();
	};
	const reopen = async () => {
		await closeSettings(app);
		await reload(app);
		screen = await openSettings(app, "general");
	};

	await expect(toggle()).toBeChecked();
	await expect(minutes()).toHaveValue("65");
	await toggle().uncheck();
	await expect(minutes()).toHaveCount(0);
	await save();

	await reopen();
	await expect(toggle()).not.toBeChecked();
	await toggle().check();
	await minutes().fill("90");
	await save();

	await reopen();
	await expect(toggle()).toBeChecked();
	await expect(minutes()).toHaveValue("90");
});
