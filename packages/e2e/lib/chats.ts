import type { Page } from "@playwright/test";
import { expect } from "./fixtures.ts";

/**
 * "New chat", then wait until the app has switched to it. The click only sends a request: until the ack arrives the chat
 * still shown takes what is typed or attached, and an empty one already looks like the new one, so the title is waited for.
 * The Applets page shows no title and is left only once the new chat is open.
 */
export async function newChat(app: Page): Promise<void> {
	const toggle = app.getByRole("button", { name: "Show sidebar" });
	if ((await app.locator("aside.sidebar.open").count()) === 0 && (await toggle.isVisible())) await toggle.click();
	const title = app.locator(".top-title-text");
	const [before] = await title.allTextContents();
	await app.locator("aside.sidebar").getByRole("button", { name: "New chat" }).click();
	if (before === undefined) await expect(title).toBeVisible();
	else await expect(title).not.toHaveText(before);
	await expect(app.locator(".transcript-empty")).toBeVisible();
}
