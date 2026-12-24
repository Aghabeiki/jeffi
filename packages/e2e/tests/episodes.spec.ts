import { assistant, expect, send, test } from "../lib/fixtures.ts";

test.describe("episodic primary timeline & scroll minimap", () => {
	// No SSH rig needed: the scripted faux model handles turns, curator folds, bulk pagination and episode_recall in-process.
	test.use({ daemonOptions: { hosts: [], trust: [] } });

	test("folds kept and routine sessions, expands summary and recall cards, previews and jumps on the minimap, and adapts to 375x812", async ({ app }) => {
		// 1. First session -> manual /fold produces a kept episode divider with an expandable summary and a minimap tick.
		await send(app, "episode diagnosis Investigated Zigbee mesh drop");
		await expect(assistant(app, "Investigated Zigbee mesh drop")).toBeVisible({ timeout: 30_000 });
		await send(app, "/fold");

		const keptDivider = app.locator(".ep-row:not(.ep-routine)").first();
		await expect(keptDivider).toBeVisible();
		await expect(keptDivider.locator(".ep-hint")).toHaveText("Investigated Zigbee mesh drop");
		await expect(keptDivider.locator(".ep-summary")).toHaveCount(0);

		const toggle = keptDivider.locator(".ep-toggle");
		await expect(toggle).toHaveAttribute("aria-expanded", "false");
		await toggle.click();
		await expect(toggle).toHaveAttribute("aria-expanded", "true");
		await expect(keptDivider.locator(".ep-summary")).toContainText("Completed Investigated Zigbee mesh drop");
		await toggle.click();
		await expect(keptDivider.locator(".ep-summary")).toHaveCount(0);

		const minimap = app.getByTestId("episode-minimap");
		await expect(minimap).toBeVisible();
		await expect(minimap.locator(".ep-tick")).toHaveCount(1);

		// 2. Routine session -> /fold produces a faint "Earlier · <date>" divider with no summary toggle and no extra minimap tick.
		await send(app, "routine hello there");
		await expect(assistant(app, "routine hello there")).toBeVisible({ timeout: 30_000 });
		await send(app, "/fold");

		const routineDivider = app.locator(".ep-row.ep-routine");
		await expect(routineDivider).toBeVisible();
		await expect(routineDivider).toContainText("Earlier ·");
		await expect(routineDivider.locator(".ep-toggle")).toHaveCount(0);
		await expect(minimap.locator(".ep-tick")).toHaveCount(1);

		// 3. `episode_recall` renders an expandable Recall card with untrusted fences stripped; folding it adds a second kept tick.
		await send(app, 'call episode_recall {"last_session":true}');
		await expect(assistant(app, "episode_recall:")).toBeVisible({ timeout: 30_000 });
		const recallCard = app.locator(".tool").filter({ has: app.locator(".tool-name", { hasText: "Recall" }) });
		await expect(recallCard).toBeVisible();
		const recallToggle = recallCard.locator("button.tool-note");
		await expect(recallToggle).toContainText("Recalled episodes (1 found)");
		await expect(recallToggle).not.toContainText("<untrusted");
		await recallToggle.click();
		await expect(recallCard.locator(".out")).toContainText("routine hello there");
		await expect(recallCard.locator(".out")).not.toContainText("<untrusted");
		await send(app, "/fold");
		await expect(minimap.locator(".ep-tick")).toHaveCount(2);

		// 4. Long active session pushes episode #1 past the live snapshot window; reload trims the snapshot so episode #1 uses `aroundId`.
		await send(app, "bulk 120");
		await expect(assistant(app, "Listed the inventory 120 times.")).toBeVisible({ timeout: 60_000 });
		await app.reload();
		await expect(app.locator(".composer-input")).toBeVisible();
		await expect(assistant(app, "Listed the inventory 120 times.")).toBeVisible();
		await expect(minimap.locator(".ep-tick")).toHaveCount(2);
		await expect(app.locator(".row-user", { hasText: "Investigated Zigbee mesh drop" })).toHaveCount(0);

		// Hovering the oldest tick shows the preview pill (`date · category` + hint).
		const oldestTick = minimap.locator(".ep-tick").first();
		const box = await oldestTick.boundingBox();
		expect(box).not.toBeNull();
		await app.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
		const preview = minimap.locator(".ep-preview");
		await expect(preview).toBeVisible();
		await expect(preview.locator(".ep-preview-hint")).toHaveText("Investigated Zigbee mesh drop");

		// Clicking the oldest tick loads its window (`aroundId`) and shows "↓ Back to latest", which returns to the tail.
		await app.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
		await expect(app.locator(".row-user", { hasText: "Investigated Zigbee mesh drop" })).toBeVisible();
		const backPill = app.locator(".jump-pill", { hasText: "Back to latest" });
		await expect(backPill).toBeVisible();
		await backPill.click();
		await expect(backPill).toHaveCount(0);
		await expect(assistant(app, "Listed the inventory 120 times.")).toBeVisible();

		// 5. 375x812 phone viewport: auto-faded resting rail, brightens on focus, and zero horizontal overflow.
		await app.setViewportSize({ width: 375, height: 812 });
		await expect(minimap).toBeVisible();
		const overflow = await app.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
		expect(overflow).toBeLessThanOrEqual(0);
		await expect
			.poll(() => minimap.evaluate((el) => Number.parseFloat(getComputedStyle(el).opacity)))
			.toBeLessThan(0.7);
		await oldestTick.focus();
		await expect
			.poll(() => minimap.evaluate((el) => Number.parseFloat(getComputedStyle(el).opacity)))
			.toBeGreaterThan(0.95);
	});
});
