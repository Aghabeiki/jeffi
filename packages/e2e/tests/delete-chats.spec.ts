/**
 * Permanent chat deletion, against a real server with the scripted model: the sidebar menu's Delete… with its confirm
 * dialog, "Delete all archived chats", and what a reload shows. Desktop and phone (390×844).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { assistant, expect, send, test } from "../lib/fixtures.ts";

const SHOTS = join(import.meta.dirname, "..", "screens");

async function sidebar(app: Page, phone: boolean): Promise<Locator> {
	if (phone) {
		const toggle = app.getByRole("button", { name: "Show sidebar" });
		if (await toggle.isVisible()) await toggle.click();
	}
	return app.locator("aside.sidebar");
}

async function newConversation(app: Page, side: Locator) {
	const before = await app.locator(".top-title-text").textContent();
	await side.getByRole("button", { name: "New chat" }).click();
	await expect(app.locator(".top-title-text")).not.toHaveText(before ?? "");
	await expect(app.locator(".transcript-empty")).toBeVisible();
}

async function chat(app: Page, phone: boolean, text: string): Promise<Locator> {
	let side = await sidebar(app, phone);
	await newConversation(app, side);
	await send(app, text);
	await expect(assistant(app, "You said")).toBeVisible({ timeout: 30_000 });
	side = await sidebar(app, phone);
	return side;
}

async function reload(app: Page, phone: boolean): Promise<Locator> {
	await app.reload();
	await expect(app.locator(".conn-banner")).toHaveCount(0, { timeout: 30_000 });
	return sidebar(app, phone);
}

for (const phone of [false, true]) {
	test.describe(phone ? "phone" : "desktop", () => {
		if (phone) test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
		const label = phone ? "phone" : "desktop";

		test(`delete one chat from its menu; reload: it is gone and the other is intact (${label})`, async ({ app }) => {
			mkdirSync(SHOTS, { recursive: true });
			await chat(app, phone, `hello keep ${label}`);
			let side = await chat(app, phone, `hello doomed ${label}`);

			// Cancel leaves it alone.
			await side.getByRole("button", { name: `Actions for hello doomed ${label}` }).click();
			await side.getByRole("menuitem", { name: "Delete…" }).click();
			const dialog = app.getByTestId("delete-dialog");
			await expect(dialog).toContainText("Delete this chat and its sub-agent chats permanently? This can't be undone.");
			await expect(dialog).toContainText(`hello doomed ${label}`);
			await app.waitForTimeout(400); // past the overlay's fade-in
			await app.screenshot({ path: join(SHOTS, `delete-confirm-${label}.png`) });
			await app.getByTestId("delete-cancel").click();
			await expect(app.getByTestId("delete-dialog")).toHaveCount(0);
			await expect(side.locator(".conv-title", { hasText: `hello doomed ${label}` })).toBeVisible();

			// Delete the one that is open: the app moves to another chat.
			await side.getByRole("button", { name: `Actions for hello doomed ${label}` }).click();
			await side.getByRole("menuitem", { name: "Delete…" }).click();
			await app.getByTestId("delete-confirm").click();
			await expect(app.getByTestId("delete-dialog")).toHaveCount(0);
			side = await sidebar(app, phone);
			await expect(side.locator(".conv-title", { hasText: `hello doomed ${label}` })).toHaveCount(0);
			await expect(app.locator(".top-title-text")).not.toHaveText(`hello doomed ${label}`);

			side = await reload(app, phone);
			await expect(side.locator(".conv-title", { hasText: `hello doomed ${label}` })).toHaveCount(0);
			await expect(side.locator(".conv-title", { hasText: `hello keep ${label}` })).toBeVisible();
			await side.locator(".conv-title", { hasText: `hello keep ${label}` }).click();
			await expect(assistant(app, "You said")).toBeVisible();
			// Main has no Delete.
			await sidebar(app, phone).then((s) => s.getByRole("button", { name: "Actions for Main" }).click());
			await expect(app.getByRole("menuitem", { name: "Rename" })).toBeVisible();
			await expect(app.getByRole("menuitem", { name: "Delete…" })).toHaveCount(0);
		});

		test(`lock a chat from its menu: the glyph shows, Delete is gone; unlock and Delete is back (${label})`, async ({ app }) => {
			const name = `hello locked ${label}`;
			let side = await chat(app, phone, name);
			const menu = async () => {
				await side.getByRole("button", { name: `Actions for ${name}` }).click();
			};
			await menu();
			await expect(side.getByRole("menuitem", { name: "Delete…" })).toBeVisible();
			await side.getByRole("menuitem", { name: "Lock", exact: true }).click();
			const row = side.locator("li", { has: app.locator(".conv-title", { hasText: name }) });
			await expect(row.getByRole("img", { name: "Locked" })).toBeVisible();
			await menu();
			await expect(side.getByRole("menuitem", { name: "Unlock" })).toBeVisible();
			await expect(side.getByRole("menuitem", { name: "Delete…" })).toHaveCount(0);
			await app.keyboard.press("Escape");
			side = await reload(app, phone);
			await expect(side.locator("li", { has: app.locator(".conv-title", { hasText: name }) }).getByRole("img", { name: "Locked" })).toBeVisible();
			await side.getByRole("button", { name: `Actions for ${name}` }).click();
			await side.getByRole("menuitem", { name: "Unlock" }).click();
			await expect(side.getByRole("img", { name: "Locked" })).toHaveCount(0);
			await side.getByRole("button", { name: `Actions for ${name}` }).click();
			await expect(side.getByRole("menuitem", { name: "Delete…" })).toBeVisible();
		});

		test(`delete all archived chats, and a chat with a pending approval is refused (${label})`, async ({ app }) => {
			mkdirSync(SHOTS, { recursive: true });
			let side = await chat(app, phone, `hello old one ${label}`);
			side = await chat(app, phone, `hello old two ${label}`);
			side = await chat(app, phone, `hello current ${label}`);
			for (const name of [`hello old one ${label}`, `hello old two ${label}`]) {
				await side.getByRole("button", { name: `Actions for ${name}` }).click();
				await side.getByRole("menuitem", { name: "Archive" }).click();
			}
			await expect(side.getByTestId("archived-toggle")).toContainText("2");
			await side.getByTestId("archived-toggle").click();
			await side.getByTestId("archived-delete-all").click();
			await expect(app.getByTestId("delete-dialog")).toContainText("Delete all archived chats and their sub-agent chats permanently? This can't be undone.");
			await app.waitForTimeout(400); // past the overlay's fade-in
			await app.screenshot({ path: join(SHOTS, `delete-all-archived-${label}.png`) });
			await app.getByTestId("delete-confirm").click();
			await expect(app.getByTestId("delete-dialog")).toHaveCount(0);
			await expect(side.getByTestId("archived-section")).toHaveCount(0);
			await expect(side.getByTestId("archived-note")).toContainText("Deleted 2 conversations.");
			side = await reload(app, phone);
			await expect(side.getByTestId("archived-section")).toHaveCount(0);
			await expect(side.locator(".conv-title", { hasText: `hello current ${label}` })).toBeVisible();
			await expect(side.locator(".conv-title", { hasText: `hello old one ${label}` })).toHaveCount(0);

			// A chat waiting for an approval: Delete is refused with "Stop the run first".
			await newConversation(app, side);
			await send(app, `touch rig-prod e2e-delete-${label}`);
			await expect(app.locator(".approval-active")).toBeVisible({ timeout: 30_000 });
			side = await sidebar(app, phone);
			await side.getByRole("button", { name: `Actions for touch rig-prod e2e-delete-${label}` }).click();
			await side.getByRole("menuitem", { name: "Delete…" }).click();
			await app.getByTestId("delete-confirm").click();
			await expect(app.getByTestId("delete-error")).toContainText("Stop the run first");
			await app.waitForTimeout(400); // past the overlay's fade-in
			await app.screenshot({ path: join(SHOTS, `delete-refused-${label}.png`) });
			await app.getByTestId("delete-cancel").click();
			await expect(side.locator(".conv-title", { hasText: `touch rig-prod e2e-delete-${label}` })).toBeVisible();
		});
	});
}
