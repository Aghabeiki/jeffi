/**
 * Jeffi's icon shows what the open chat is doing: every mood through a real run, one live icon on screen, and a box that
 * never moves. Phone width first (the icon at the top of the chat), then a wide screen (beside the name in the sidebar).
 */
import type { Page } from "@playwright/test";
import { expect, focusedApproval, send, test } from "../lib/fixtures.ts";

const mark = (page: Page) => page.locator(".live-mark");
const mood = (page: Page, value: string, timeout = 30_000) => expect(mark(page)).toHaveAttribute("data-mood", value, { timeout });
const hidden = (page: Page, value: boolean) =>
	page.evaluate((h) => {
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") });
		document.dispatchEvent(new Event("visibilitychange"));
	}, value);

/** Every mood from now on: a wrong tick that comes and goes cannot hide between two looks. */
const recordMoods = (page: Page) =>
	mark(page).evaluate((el) => {
		const seen: (string | undefined)[] = [];
		(window as unknown as { moods: typeof seen }).moods = seen;
		new MutationObserver(() => seen.push((el as HTMLElement).dataset.mood)).observe(el, { attributeFilter: ["data-mood"] });
	});
const recorded = (page: Page) => page.evaluate(() => (window as unknown as { moods: string[] }).moods);

test.describe("on a phone", () => {
	test.use({ viewport: { width: 390, height: 844 } });

	test("the icon at the top of the chat follows the run and nothing around it moves", async ({ app: page }) => {
		await expect(mark(page)).toHaveCount(1);
		await expect(page.locator(".topbar .live-mark")).toBeVisible();
		await mood(page, "idle");
		const around = async () => [await mark(page).boundingBox(), await page.locator(".topbar").boundingBox(), await page.locator(".top-title").boundingBox().then((b) => b?.x)];
		const before = await around();

		await send(page, "touch rig-prod icon");
		await focusedApproval(page);
		await mood(page, "waiting");
		expect(await around()).toEqual(before);
		await page.keyboard.press("1");
		await mood(page, "done");
		const firstTick = Date.now();
		expect(await around()).toEqual(before);
		// A second run that ends while that tick still shows gets its own full moment (4 s).
		await send(page, "long rig-lab 4");
		await mood(page, "working");
		await mood(page, "done");
		await page.waitForTimeout(Math.max(0, firstTick + 4_800 - Date.now()));
		expect(await mark(page).getAttribute("data-mood")).toBe("done");
		await mood(page, "idle", 10_000);

		await send(page, "break");
		await mood(page, "failed");
		await page.reload();
		await mood(page, "failed");
		expect(await around()).toEqual(before);
	});

	test("a run that ends while the page is hidden gets no tick", async ({ app: page }) => {
		await send(page, "long rig-lab 4");
		await mood(page, "working");
		await recordMoods(page);
		await hidden(page, true);
		await expect(page.locator(".statusline-idle")).toBeAttached({ timeout: 30_000 });
		await hidden(page, false);
		await page.waitForTimeout(500);
		expect(await recorded(page)).toEqual(["idle"]);
	});
});

test("on a wide screen the icon beside the name moves, also for a run that takes long", async ({ app: page }) => {
	await expect(mark(page)).toHaveCount(1);
	await expect(page.locator(".side-brand .live-mark")).toBeVisible();
	await send(page, "long rig-lab 90");
	await mood(page, "working");
	await mood(page, "long", 40_000);
	// Only compositor properties move, and only in this icon.
	const moving = await page.evaluate(() =>
		document
			.getAnimations()
			.filter((a) => (a.effect as KeyframeEffect).target?.closest(".live-mark"))
			.flatMap((a) => (a.effect as KeyframeEffect).getKeyframes().flatMap((k) => Object.keys(k))),
	);
	expect(moving.length).toBeGreaterThan(0);
	expect(new Set(moving.filter((k) => !["offset", "computedOffset", "easing", "composite"].includes(k)))).toEqual(new Set(["transform", "opacity"]));
	await page.emulateMedia({ reducedMotion: "reduce" });
	await expect.poll(() => page.evaluate(() => document.getAnimations().filter((a) => (a.effect as KeyframeEffect).target?.closest(".live-mark")).length)).toBe(0);
	// A stopped run is not a finished one.
	await recordMoods(page);
	await page.locator(".composer-input").press("Escape");
	await expect(page.locator(".statusline-idle")).toBeAttached();
	await page.waitForTimeout(500);
	expect(await recorded(page)).toEqual(["idle"]);
	// Hiding the sidebar moves the live icon to the top of the chat: still one.
	await page.getByRole("button", { name: "Hide sidebar" }).click();
	await expect(mark(page)).toHaveCount(1);
	await expect(page.locator(".topbar .live-mark")).toBeVisible();
});
