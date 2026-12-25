/**
 * Every settings screen, at desktop (1440×900) and phone (390×844) size: the content uses the dialog's width (it is not
 * squeezed into the 190px menu column that only Settings → Models has) and nothing scrolls sideways except the parts
 * meant to (the prompt's tab strip, text cut with an ellipsis, code and text areas).
 */
import type { Page } from "@playwright/test";
import { expect, test } from "../lib/fixtures.ts";
import { closeSettings, openSettings, type SettingsSection } from "../lib/settings.ts";

const SCREENS: SettingsSection[] = ["hosts", "prompt", "agents", "runbooks", "mcp", "account", "models", "general", "search", "browser", "notify", "policy", "vault", "appearance", "observability", "packages", "terminal"];

const SIZES = [
	{ name: "desktop", viewport: { width: 1440, height: 900 }, phone: false },
	{ name: "phone", viewport: { width: 390, height: 844 }, phone: true },
];

async function measure(app: Page): Promise<{ sheet: number; main: number; overflow: string[] }> {
	return app.evaluate(() => {
		const sheet = document.querySelector<HTMLElement>('[role="dialog"]');
		if (!sheet) return { sheet: 0, main: 0, overflow: ["no dialog"] };
		const main = sheet.querySelector<HTMLElement>(".settings-main") ?? sheet;
		const overflow = [...sheet.querySelectorAll<HTMLElement>("*")]
			.filter((e) => e.scrollWidth > e.clientWidth + 2)
			.filter((e) => {
				const s = getComputedStyle(e);
				if (s.overflowX === "visible") return false;
				if (s.textOverflow === "ellipsis" || s.overflowX === "hidden") return false;
				return !["TEXTAREA", "PRE", "CODE", "INPUT", "SELECT"].includes(e.tagName) && !e.classList.contains("prompt-tabs");
			})
			.map((e) => `${e.tagName}.${e.className}`);
		return { sheet: sheet.getBoundingClientRect().width, main: main.getBoundingClientRect().width, overflow };
	});
}

test.describe("phone menu", () => {
	test.use({ viewport: SIZES[1]!.viewport, hasTouch: true, isMobile: true });

	test("the notices link is tall enough to tap", async ({ app }) => {
		await openSettings(app, "general");
		await app.getByTestId("settings-back").click();
		expect((await app.getByTestId("settings-notices").boundingBox())?.height).toBeGreaterThanOrEqual(44);
	});
});

for (const size of SIZES) {
	test.describe(size.name, () => {
		test.use({ viewport: size.viewport, ...(size.phone ? { hasTouch: true, isMobile: true } : {}) });

		test(`every settings screen uses the dialog's width (${size.name})`, async ({ app }) => {
			for (const id of SCREENS) {
				await openSettings(app, id);
				await expect(app.getByRole("dialog")).toBeVisible();
				const m = await measure(app);
				// Desktop: at least 600px of content (next to the dialog's own 236px menu). Phone: the full width, less padding.
				expect(m.main, `${id}: content width`).toBeGreaterThanOrEqual(size.phone ? m.sheet - 40 : Math.min(600, m.sheet - 80));
				expect(m.overflow, `${id}: sideways scrolling`).toEqual([]);
				await closeSettings(app);
				await expect(app.getByRole("dialog")).toHaveCount(0);
			}
		});
	});
}
