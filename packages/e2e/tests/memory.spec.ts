/**
 * The agent's general memory against a real server with the scripted model:
 * - memory_save in one chat → a new conversation has the entry in its system prompt's memory index, and memory_search
 *   returns it in full;
 * - Settings → Memory: the entry is listed; the owner edits it (the next prompt has the new title), archives and restores
 *   it, filters and searches, and deletes it permanently (asks first); phone layout without horizontal overflow;
 * - screenshots desktop + phone, dark + light (MEMORY_SHOTS, default packages/e2e/screens/).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { assistant, expect, send, test } from "../lib/fixtures.ts";
import { closeSettings, openSettings } from "../lib/settings.ts";

const SHOTS = process.env.MEMORY_SHOTS ?? join(import.meta.dirname, "..", "screens");

async function shot(app: Page, name: string): Promise<void> {
	mkdirSync(SHOTS, { recursive: true });
	await app.waitForTimeout(250);
	await app.screenshot({ path: join(SHOTS, `memory-${name}.png`) });
}

async function expectNoOverflow(app: Page, where: string): Promise<void> {
	const report = await app.evaluate(() => {
		const width = document.documentElement.clientWidth;
		const sheet = document.querySelector<HTMLElement>('[data-testid="memory-screen"]');
		const past = [...document.querySelectorAll<HTMLElement>('[data-testid="memory-screen"] input, [data-testid="memory-screen"] textarea, [data-testid="memory-screen"] button, [data-testid="memory-screen"] select')]
			.filter((el) => el.offsetParent !== null)
			.map((el) => ({ id: el.dataset.testid ?? el.getAttribute("aria-label") ?? el.tagName, right: Math.round(el.getBoundingClientRect().right) }))
			.filter((el) => el.right > width);
		return { page: document.documentElement.scrollWidth - width, sheet: sheet ? sheet.scrollWidth - sheet.clientWidth : 0, past };
	});
	expect(report, `${where}: horizontal overflow`).toEqual({ page: 0, sheet: 0, past: [] });
}

/** Save an entry through the agent (the scripted model's `call` scenario); returns its id. */
async function remember(app: Page, args: Record<string, unknown>): Promise<string> {
	await send(app, `call memory_save ${JSON.stringify(args)}`);
	const said = assistant(app, `Saved m-`).filter({ hasText: String(args.title) });
	await expect(said).toBeVisible({ timeout: 30_000 });
	return /m-[0-9a-f]{8}/.exec((await said.textContent()) ?? "")![0];
}

async function newConversation(app: Page): Promise<void> {
	if ((await app.locator("aside.sidebar.open").count()) === 0 && (await app.getByRole("button", { name: "Show sidebar" }).isVisible())) {
		await app.getByRole("button", { name: "Show sidebar" }).click();
	}
	const before = await app.locator(".top-title-text").textContent();
	await app.locator("aside.sidebar").getByRole("button", { name: "New chat" }).click();
	await expect(app.locator(".top-title-text")).not.toHaveText(before ?? "");
	await expect(app.locator(".transcript-empty")).toBeVisible();
}

async function setTheme(app: Page, theme: "jeffi" | "light"): Promise<void> {
	await app.evaluate((t) => localStorage.setItem("jeffi.theme", t), theme);
	await app.reload();
	await expect(app.locator(".composer-input")).toBeVisible();
	await expect(app.locator(".conn-banner")).toHaveCount(0);
}

test.describe("phone", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("save in a chat → index in a new conversation's prompt → memory_search; the owner edits, archives, restores and deletes it", async ({ app }) => {
		const id = await remember(app, { kind: "feedback", title: "E2E prefers journalctl", body: "Use `journalctl -u <unit> -n 200 --no-pager`, not log files.", subjects: ["rig-lab"] });

		await newConversation(app);
		await send(app, `sysprompt ${id} [feedback] E2E prefers journalctl (rig-lab)`);
		await expect(assistant(app, /System prompt contains “m-[0-9a-f]{8} \[feedback\] E2E prefers journalctl \(rig-lab\)”: yes\./)).toBeVisible({ timeout: 30_000 });
		await send(app, `call memory_search {"subject":"rig-lab"}`);
		await expect(assistant(app, `### ${id}: E2E prefers journalctl`)).toBeVisible({ timeout: 30_000 });
		await expect(assistant(app, "--no-pager")).toBeVisible();

		// Settings → Memory lists it.
		const screen = await openSettings(app, "memory");
		const row = screen.getByTestId(`memory-row-${id}`);
		await expect(row).toContainText("E2E prefers journalctl");
		await expect(row).toContainText("How to work · rig-lab · by the agent");
		await expectNoOverflow(app, "list");
		await shot(app, "phone-dark");

		// Open, edit (the owner's save), and the next request carries the new title.
		await row.click();
		await expect(screen.getByTestId("memory-entry")).toHaveAttribute("data-status", "active");
		await expect(screen.getByTestId("memory-body")).toContainText("--no-pager");
		await expectNoOverflow(app, "entry");
		await shot(app, "phone-dark-entry");
		await screen.getByTestId("memory-edit").click();
		await screen.getByTestId("memory-title").fill("Owner prefers journalctl -n 200");
		await screen.getByTestId("memory-subjects").fill("rig-lab, journald");
		await expectNoOverflow(app, "editor");
		await screen.getByTestId("memory-save").click();
		await expect(screen.getByTestId("memory-entry")).toContainText("Owner prefers journalctl -n 200");
		// A secret is refused by the server, with the reason.
		await screen.getByTestId("memory-edit").click();
		await screen.getByTestId("memory-body-input").fill("db password=hunter2");
		await screen.getByTestId("memory-save").click();
		await expect(screen.getByTestId("memory-save-error")).toContainText("secret");
		await screen.getByRole("button", { name: "Cancel" }).click();

		// Archive (gone from the current list) and restore.
		await screen.getByTestId("memory-archive").click();
		await expect(screen.getByTestId("memory-entry")).toHaveAttribute("data-status", "archived");
		await screen.getByTestId("memory-back").click();
		await expect(screen.getByTestId("memory-empty")).toBeVisible();
		await screen.getByTestId("memory-status-archived").click();
		await screen.getByTestId(`memory-row-${id}`).click();
		await screen.getByTestId("memory-restore").click();
		await expect(screen.getByTestId("memory-entry")).toHaveAttribute("data-status", "active");
		await screen.getByTestId("memory-back").click();
		await closeSettings(app);

		await send(app, `sysprompt ${id} [feedback] Owner prefers journalctl -n 200 (rig-lab, journald)`);
		await expect(assistant(app, /“m-[0-9a-f]{8} \[feedback\] Owner prefers journalctl -n 200 \(rig-lab, journald\)”: yes\./)).toBeVisible({ timeout: 30_000 });

		// Delete permanently (asks first): it is gone from every list, and from the prompt.
		await openSettings(app, "memory");
		await screen.getByTestId("memory-status-all").click();
		await screen.getByTestId(`memory-row-${id}`).click();
		await screen.getByTestId("memory-delete").click();
		await screen.getByTestId("memory-delete-confirm").click();
		await expect(screen.getByTestId("memory-empty")).toBeVisible();
		await closeSettings(app);
		await send(app, `sysprompt ${id}`);
		await expect(assistant(app, `System prompt contains “${id}”: no.`)).toBeVisible({ timeout: 30_000 });
	});

	test("phone, light theme", async ({ app }) => {
		await remember(app, { kind: "reference", title: "Grafana host dashboard", body: "https://grafana.example/d/hosts — CPU, disk and network per host.", subjects: ["rig-lab", "rig-prod"] });
		await remember(app, { kind: "owner", title: "Owner is on call on weekdays", body: "Page only for prod outages outside office hours." });
		await setTheme(app, "light");
		const screen = await openSettings(app, "memory");
		await expect(screen.getByTestId("memory-list").locator("li")).toHaveCount(2);
		await expectNoOverflow(app, "light list");
		await shot(app, "phone-light");
	});
});

test.describe("desktop", () => {
	test.use({ viewport: { width: 1440, height: 900 } });

	test("list, search and filters; the owner adds an entry; dark and light", async ({ app }) => {
		await remember(app, { kind: "feedback", title: "Never restart postgres on rig-prod without asking", body: "Even for config reloads: ask first.", subjects: ["rig-prod", "postgres"] });
		await remember(app, { kind: "fact", title: "rig-lab runs the staging API on port 8080", body: "Behind nginx; health at `/healthz`.", subjects: ["rig-lab"] });
		await remember(app, { kind: "reference", title: "Runbooks repo", body: "https://git.example/ops/runbooks" });

		const screen = await openSettings(app, "memory");
		await expect(screen.getByTestId("memory-list").locator("li")).toHaveCount(3);
		// The owner adds one (verified at once).
		await screen.getByTestId("memory-add").click();
		await screen.getByTestId("memory-kind-owner").click();
		await screen.getByTestId("memory-title").fill("Owner works from Amsterdam (CET)");
		await screen.getByTestId("memory-body-input").fill("Schedule maintenance after 22:00 CET.");
		await screen.getByTestId("memory-save").click();
		await expect(screen.getByTestId("memory-entry")).toContainText("Written by");
		await expect(screen.getByTestId("memory-entry")).toContainText("you");
		await screen.getByTestId("memory-back").click();
		await expect(screen.getByTestId("memory-list").locator("li")).toHaveCount(4);
		await expect(screen.getByTestId("memory-counts")).toHaveText("4");
		await shot(app, "desktop-dark");

		// Filters: kind, subject, search.
		await screen.getByTestId("memory-kind").selectOption("feedback");
		await expect(screen.getByTestId("memory-list").locator("li")).toHaveCount(1);
		await screen.getByTestId("memory-kind").selectOption("");
		await screen.getByTestId("memory-subject").selectOption("rig-lab");
		await expect(screen.getByTestId("memory-list").locator("li")).toHaveCount(1);
		await expect(screen.getByTestId("memory-list")).toContainText("staging API");
		await screen.getByTestId("memory-subject").selectOption("");
		await screen.getByTestId("memory-search").fill("maintenance CET");
		await expect(screen.getByTestId("memory-list").locator("li")).toHaveCount(1);
		await expect(screen.getByTestId("memory-list")).toContainText("Amsterdam");
		await screen.getByTestId("memory-search").fill("nothing-like-this");
		await expect(screen.getByTestId("memory-empty")).toHaveText("Nothing matches.");
		await screen.getByTestId("memory-search").fill("");
		await expect(screen.getByTestId("memory-list").locator("li")).toHaveCount(4);

		await setTheme(app, "light");
		const again = await openSettings(app, "memory");
		await expect(again.getByTestId("memory-list").locator("li")).toHaveCount(4);
		await shot(app, "desktop-light");
		await again.getByTestId("memory-list").locator("li").first().getByRole("button").click();
		await shot(app, "desktop-light-entry");
	});
});
