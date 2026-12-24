/**
 * First-run guided tour and the Get started checklist, on a phone (390×844) and a desktop, against a fresh server with
 * no hosts: the tour starts by itself once per browser, Next/Back/Skip and the keyboard work, it can be replayed from
 * Get started (sidebar) and with /tour, a step whose control is absent (no approval pending) shows its card centred,
 * and a checklist item opens the right screen. Nothing overflows horizontally. Phone screenshots of three steps go to
 * packages/e2e/screens/tour-*.png.
 */
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { REPO } from "../lib/daemon.ts";
import { expect, send, test } from "../lib/fixtures.ts";

const SCREENS = join(REPO, "packages", "e2e", "screens");

const SIZES = [
	{ name: "phone", viewport: { width: 390, height: 844 } },
	{ name: "desktop", viewport: { width: 1440, height: 900 } },
];

async function noOverflow(app: Page, what: string) {
	const overflow = await app.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
	expect(overflow, `${what}: page overflows horizontally`).toBeLessThanOrEqual(0);
}

/** Wait until the spotlight (if any) and the card stop moving (drawer slide, smooth scroll). */
async function settled(app: Page) {
	await expect
		.poll(async () => {
			const a = await app.evaluate(() => JSON.stringify([document.querySelector("[data-testid=tour-spot]")?.getBoundingClientRect(), document.querySelector("[data-testid=tour-card]")?.getBoundingClientRect()]));
			await app.waitForTimeout(150);
			const b = await app.evaluate(() => JSON.stringify([document.querySelector("[data-testid=tour-spot]")?.getBoundingClientRect(), document.querySelector("[data-testid=tour-card]")?.getBoundingClientRect()]));
			return a === b;
		})
		.toBe(true);
}

for (const size of SIZES) {
	const phone = size.name === "phone";
	test.describe(size.name, () => {
		test.use({
			viewport: size.viewport,
			hasTouch: phone,
			isMobile: phone,
			daemonOptions: { hosts: [] },
		});

		test.describe("first visit", () => {
			test.use({ firstVisit: true });

			test(`the tour starts by itself once; next, back, skip (${size.name})`, async ({ app, page }) => {
				const tour = app.getByTestId("tour");
				const card = app.getByRole("dialog", { name: /Step 1 of 8: Chat with your ops agent/ });
				await expect(card).toBeVisible();
				await expect(tour).toHaveAttribute("data-step", "chat");
				await expect(card.getByRole("button", { name: "Next" })).toBeFocused();
				await expect(card.getByRole("button", { name: "Back" })).toBeDisabled();
				await expect(app.getByTestId("tour-spot")).toBeVisible();
				await settled(app);
				await noOverflow(app, "tour: chat");
				if (phone) await app.screenshot({ path: join(SCREENS, "tour-chat.png") });

				// Next: Hosts, spotlighted in the sidebar (the drawer opens on a phone); the list starts empty.
				await app.getByTestId("tour-card").getByRole("button", { name: "Next" }).click();
				await expect(tour).toHaveAttribute("data-step", "hosts");
				const hostsCard = app.getByTestId("tour-card");
				await expect(hostsCard).toContainText("A host is a machine the agent can SSH into and run commands on");
				await expect(hostsCard).toContainText("Settings → Hosts");
				await expect(hostsCard).toContainText("2 / 8");
				await expect(app.locator("aside.sidebar")).toHaveClass(/\bopen\b/);
				await expect(app.getByTestId("hosts-empty")).toBeVisible();
				await expect(app.getByTestId("tour-spot")).toBeVisible();
				await settled(app);
				await noOverflow(app, "tour: hosts");
				if (phone) await app.screenshot({ path: join(SCREENS, "tour-hosts.png") });

				// Back, then forward to Approval cards: none pending, so the card is centred and nothing is spotlighted.
				await hostsCard.getByRole("button", { name: "Back" }).click();
				await expect(tour).toHaveAttribute("data-step", "chat");
				if (phone) await expect(app.locator("aside.sidebar")).not.toHaveClass(/\bopen\b/);
				await app.getByTestId("tour-card").getByRole("button", { name: "Next" }).click();
				await app.getByTestId("tour-card").getByRole("button", { name: "Next" }).click();
				await expect(tour).toHaveAttribute("data-step", "approvals");
				await expect(tour).toHaveAttribute("data-placement", "center");
				await expect(app.getByTestId("tour-spot")).toHaveCount(0);
				await expect(app.getByTestId("tour-card")).toContainText("Approval cards");
				await settled(app);
				await noOverflow(app, "tour: approvals");
				if (phone) await app.screenshot({ path: join(SCREENS, "tour-approvals.png") });

				// The app underneath does not react while the tour runs.
				await expect(app.locator(".main")).toHaveAttribute("inert", "");

				// Skip: closed, remembered for this browser; a reload does not start it again.
				await app.getByTestId("tour-card").getByRole("button", { name: "Skip tour" }).click();
				await expect(tour).toHaveCount(0);
				await expect(app.locator(".main")).not.toHaveAttribute("inert", "");
				expect(await page.evaluate(() => localStorage.getItem("jeffi.tour"))).toBe("done");
				await page.reload();
				await expect(app.locator(".composer-input")).toBeVisible();
				await expect(app.getByTestId("setup-panel")).toBeVisible();
				await app.waitForTimeout(1500);
				await expect(tour).toHaveCount(0);
			});

			test(`keyboard: arrows move, tab stays in the card, esc closes (${size.name})`, async ({ app }) => {
				const tour = app.getByTestId("tour");
				await expect(tour).toHaveAttribute("data-step", "chat");
				await app.keyboard.press("ArrowRight");
				await expect(tour).toHaveAttribute("data-step", "hosts");
				await app.keyboard.press("ArrowRight");
				await expect(tour).toHaveAttribute("data-step", "approvals");
				await app.keyboard.press("ArrowLeft");
				await expect(tour).toHaveAttribute("data-step", "hosts");
				for (let i = 0; i < 4; i++) {
					await app.keyboard.press("Tab");
					expect(await app.evaluate(() => !!document.activeElement?.closest("[data-testid=tour-card]"))).toBe(true);
				}
				await app.keyboard.press("Escape");
				await expect(tour).toHaveCount(0);
				// Esc went to the tour only: the drawer it opened is closed again, nothing else reacted.
				if (phone) await expect(app.locator("aside.sidebar")).not.toHaveClass(/\bopen\b/);
				await expect(app.locator(".composer-input")).toBeVisible();
			});
		});

		test(`replay from Get started and with /tour; every step, then Done (${size.name})`, async ({ app }) => {
			await app.waitForTimeout(1000);
			await expect(app.getByTestId("tour")).toHaveCount(0); // seen before (fixture default)
			if (phone) await app.locator(".menu-btn").click();
			await app.getByTestId("sidebar-get-started").click();
			const dialog = app.getByRole("dialog", { name: "Get started" });
			await expect(dialog).toBeVisible();
			await dialog.getByRole("button", { name: "Take the tour" }).click();
			await expect(dialog).toHaveCount(0);
			const tour = app.getByTestId("tour");
			await expect(tour).toHaveAttribute("data-step", "chat");
			const seen: string[] = [];
			for (let i = 0; i < 8; i++) {
				const step = await tour.getAttribute("data-step");
				seen.push(step ?? "");
				await noOverflow(app, `tour step ${step}`);
				// The settings steps point at the one Settings button.
				if (step === "settings") await expect(app.getByTestId("tour-spot")).toBeVisible();
				await app
					.getByTestId("tour-card")
					.getByRole("button", { name: i === 7 ? "Done" : "Next" })
					.click();
				if (i < 7) await expect(tour).not.toHaveAttribute("data-step", step ?? "");
			}
			expect(seen).toEqual(["chat", "hosts", "approvals", "vault", "settings", "policy", "account", "chat-menu"]);
			await expect(tour).toHaveCount(0);

			await send(app, "/tour");
			await expect(tour).toHaveAttribute("data-step", "chat");
			await app.keyboard.press("Escape");
			await expect(tour).toHaveCount(0);
		});

		test(`Get started: live checklist in the empty main chat; Vault opens Settings → Vault (${size.name})`, async ({ app }) => {
			const panel = app.getByTestId("setup-panel");
			await expect(panel).toBeVisible();
			await expect(panel.getByTestId("setup-model")).toHaveAttribute("data-done", "true"); // the scripted model is ready
			await expect(panel.getByTestId("setup-hosts")).toHaveAttribute("data-done", "false"); // no hosts
			await expect(panel.getByTestId("setup-mcp")).toHaveAttribute("data-done", "false");
						await expect(panel.getByTestId("setup-vault")).toHaveAttribute("data-done", "false");
			await noOverflow(app, "setup panel");
			if (phone) {
				await panel.scrollIntoViewIfNeeded();
				await app.screenshot({ path: join(SCREENS, "tour-get-started-phone.png") });
			}

			await panel.getByTestId("setup-vault").getByRole("button", { name: /Open Vault/ }).click();
			await expect(app.getByTestId("vault-screen")).toBeVisible();
			await noOverflow(app, "vault screen");
			await app.keyboard.press("Escape");
			await expect(app.getByTestId("vault-screen")).toHaveCount(0);

			// Show hosts: the sidebar opens at the (empty) hosts list with the how-to.
			await panel.getByTestId("setup-hosts").getByRole("button", { name: /Show hosts/ }).click();
			await expect(app.getByTestId("hosts-empty")).toBeInViewport();

			// Hide it; it comes back from Get started in the sidebar.
			if (phone) await app.keyboard.press("Escape");
			await panel.getByRole("button", { name: /Hide/ }).click();
			await expect(panel).toHaveCount(0);
			if (phone) await app.locator(".menu-btn").click();
			await app.getByTestId("sidebar-get-started").click();
			const dialog = app.getByRole("dialog", { name: "Get started" });
			await expect(dialog.getByTestId("setup-vault")).toHaveAttribute("data-done", "false");
			await dialog.getByRole("button", { name: "Show it in Main again" }).click();
			await dialog.getByRole("button", { name: "Close" }).click();
			if (phone && (await app.locator("aside.sidebar.open").count()) > 0) await app.keyboard.press("Escape");
			await expect(app.getByTestId("setup-panel")).toBeVisible();
		});
	});
}
