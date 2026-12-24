/**
 * Settings → System prompt and conversation rename/archive, at phone size (390×844), against a real server with the
 * scripted model:
 * - the assembled prompt is shown per variant (main, a sub-agent role) with the read-only note;
 * - saving "Your instructions" changes the very next request of the same conversation: the scripted model's
 *   `sysprompt <text>` answers from the system prompt it actually received;
 * - rename, archive (refused while an approval is pending; Main has no Archive), the Archived section, restore, and
 *   archive/rename surviving a daemon restart.
 */
import type { Locator, Page } from "@playwright/test";
import { assistant, expect, send, test } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const MARK = "E2E-MARK-91";

async function sidebar(app: Page) {
	await app.getByRole("button", { name: "Show sidebar" }).click();
	return app.locator("aside.sidebar");
}

/**
 * "New chat", then wait until the app has switched to it: the click only sends a request, and a message typed
 * before the ack arrives is (correctly) sent to the conversation still shown.
 */
async function newConversation(app: Page, side: Locator) {
	const before = await app.locator(".top-title-text").textContent();
	await side.getByRole("button", { name: "New chat" }).click();
	await expect(app.locator(".top-title-text")).not.toHaveText(before ?? "");
	await expect(app.locator(".transcript-empty")).toBeVisible();
}

async function expectNoOverflow(app: Page, where: string): Promise<void> {
	const report = await app.evaluate(() => {
		const width = document.documentElement.clientWidth;
		const sheet = document.querySelector<HTMLElement>('[data-testid="prompt-screen"]');
		const past = [...document.querySelectorAll<HTMLElement>('[data-testid="prompt-screen"] textarea, [data-testid="prompt-screen"] button:not([role="tab"]), [data-testid="prompt-screen"] pre')]
			.filter((el) => el.offsetParent !== null)
			.map((el) => ({ id: el.dataset.testid ?? el.getAttribute("aria-label") ?? el.tagName, right: Math.round(el.getBoundingClientRect().right) }))
			.filter((el) => el.right > width);
		return { page: document.documentElement.scrollWidth - width, sheet: sheet ? sheet.scrollWidth - sheet.clientWidth : 0, past };
	});
	expect(report, `${where}: horizontal overflow`).toEqual({ page: 0, sheet: 0, past: [] });
}

test("view the assembled prompt; saved instructions reach the next request of the same conversation", async ({ app, daemon }) => {
	// Before: the model's own request does not carry the marker.
	await send(app, `sysprompt ${MARK}`);
	await expect(assistant(app, `System prompt contains “${MARK}”: no. Owner instructions section: absent.`)).toBeVisible({ timeout: 30_000 });

	const screen = await openSettings(app, "prompt");
	await expect(screen.getByTestId("prompt-readonly-note")).toContainText("Read-only");
	const viewEl = screen.getByTestId("prompt-view");
	await expect(viewEl).toHaveAttribute("data-variant", "main");
	await expect(screen.getByTestId("prompt-section-identity")).toContainText("You are Jeffi");
	await expect(screen.getByTestId("prompt-section-inventory")).toContainText("rig-lab");
	await expect(screen.getByTestId("prompt-section-owner_custom_instructions")).toHaveCount(0);
	await expectNoOverflow(app, "prompt view");

	// A sub-agent role: its own instructions come last.
	await screen.getByTestId("prompt-tab-role:investigator").click();
	await expect(viewEl).toHaveAttribute("data-variant", "role:investigator");
	await expect(screen.getByTestId("prompt-section-instructions")).toContainText("You are the investigator");
	await screen.getByTestId("prompt-tab-main").click();
	await expect(viewEl).toHaveAttribute("data-variant", "main");

	// Your instructions: counter, save.
	const text = `Use metric units.\n${MARK}: mention the change ticket.`;
	await screen.getByTestId("instructions-text").fill(text);
	await expect(screen.getByTestId("instructions-counter")).toHaveText(`${text.length} / 8,000`);
	// No browser: in this daemon's settings, so no browser role (its default-off is covered by the server test).
	await expect(screen.getByTestId("instructions-role-browser")).toHaveCount(0);
	await expect(screen.getByTestId("instructions-role-investigator")).toBeChecked();
	await screen.getByTestId("instructions-save").click();
	await expect(screen.getByTestId("instructions-status")).toContainText("Saved");
	await expect(screen.getByTestId("prompt-section-owner_custom_instructions")).toContainText(MARK);
	await expect(screen.getByTestId("prompt-section-owner_custom_instructions")).toContainText("never loosen them");
	await expectNoOverflow(app, "with instructions");
	await app.keyboard.press("Escape");
	await expect(screen).toHaveCount(0);

	// The next request of the same conversation carries it (no restart).
	await send(app, `sysprompt ${MARK}`);
	await expect(assistant(app, `System prompt contains “${MARK}”: yes. Owner instructions section: present.`)).toBeVisible({ timeout: 30_000 });
	expect(daemon.auditText()).toContain("owner saved their instructions");
	expect(daemon.auditText()).not.toContain(MARK);
});

test("rename, archive (refused while an approval is pending), restore, and both survive a restart", async ({ app, daemon }) => {
	// Main is never shareable even while empty.
	await expect(app.getByTestId("composer-visibility")).toHaveCount(0);

	// A new empty chat starts Private, can toggle to Household and back, and drops the toggle once a message is sent.
	let side = await sidebar(app);
	await newConversation(app, side);
	const vis = app.getByTestId("composer-visibility");
	await expect(vis).toBeVisible();
	await expect(app.getByTestId("visibility-private")).toHaveAttribute("aria-checked", "true");
	await expect(app.getByTestId("visibility-household")).toHaveAttribute("aria-checked", "false");
	await app.getByTestId("visibility-household").click();
	await expect(app.getByTestId("visibility-household")).toHaveAttribute("aria-checked", "true");
	await app.getByTestId("visibility-private").click();
	await expect(app.getByTestId("visibility-private")).toHaveAttribute("aria-checked", "true");
	await send(app, "hello archive");
	await expect(vis).toHaveCount(0);
	await expect(assistant(app, "You said")).toBeVisible({ timeout: 30_000 });

	// Main can't be archived: its menu has no Archive.
	side = await sidebar(app);
	await side.getByRole("button", { name: "Actions for Main" }).click();
	await expect(side.getByRole("menuitem", { name: "Rename" })).toBeVisible();
	await expect(side.getByRole("menuitem", { name: "Archive" })).toHaveCount(0);
	await app.keyboard.press("Escape");

	// Rename.
	await side.getByRole("button", { name: "Actions for hello archive" }).click();
	await side.getByRole("menuitem", { name: "Rename" }).click();
	await side.getByTestId("conv-rename-input").fill("Weekly disk review");
	await side.getByTestId("conv-rename-input").press("Enter");
	await expect(side.locator(".conv-title", { hasText: "Weekly disk review" })).toBeVisible();

	// Archive: it leaves Chats and shows under Archived.
	await side.getByRole("button", { name: "Actions for Weekly disk review" }).click();
	await side.getByRole("menuitem", { name: "Archive" }).click();
	const chats = side.locator("section", { has: app.locator("h2", { hasText: "Chats" }) });
	await expect(chats.locator(".conv-title", { hasText: "Weekly disk review" })).toHaveCount(0);
	await expect(side.getByTestId("archived-toggle")).toContainText("1");
	await side.getByTestId("archived-toggle").click();
	await expect(side.getByTestId("archived-section").locator(".conv-title", { hasText: "Weekly disk review" })).toBeVisible();

	// A chat waiting for an approval cannot be archived.
		await newConversation(app, side);
	await send(app, "touch rig-prod e2e-archive");
	await expect(app.locator(".approval-active")).toBeVisible({ timeout: 30_000 });
	side = await sidebar(app);
	await side.getByRole("button", { name: "Actions for touch rig-prod e2e-archive" }).click();
	await side.getByRole("menuitem", { name: "Archive" }).click();
	await expect(side.getByTestId("conv-error")).toContainText("pending approval");
	await expect(chats.locator(".conv-title", { hasText: "touch rig-prod e2e-archive" })).toBeVisible();

	// Restart: the archive and the name are the server's own state.
	await daemon.stop();
	await daemon.start();
	await expect.poll(async () => fetch(daemon.url).then((r) => r.ok, () => false), { timeout: 30_000 }).toBe(true);
	await app.reload();
	await expect(app.locator(".conn-banner")).toHaveCount(0, { timeout: 30_000 });
	side = await sidebar(app);
	await expect(side.getByTestId("archived-toggle")).toContainText("1");
	await side.getByTestId("archived-toggle").click();
	const archived = side.getByTestId("archived-section");
	await expect(archived.locator(".conv-title", { hasText: "Weekly disk review" })).toBeVisible();

	// Restore.
	await archived.getByRole("button", { name: "Actions for Weekly disk review" }).click();
	await side.getByRole("menuitem", { name: "Restore" }).click();
	await expect(chats.locator(".conv-title", { hasText: "Weekly disk review" })).toBeVisible();
	await expect(side.getByTestId("archived-section")).toHaveCount(0);
});
