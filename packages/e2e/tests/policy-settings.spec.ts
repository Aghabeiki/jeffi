/**
 * Settings → Policy at phone size (390×844), against a real server and the rig: a rule changed on the screen applies to
 * the next tool call with no restart (a write on rig-prod stops asking), survives a page reload, the locked rows (hard
 * floors, the server's own tools, built-in protected paths) cannot be edited, and Reset to defaults brings the approval back.
 * Nothing on the screen overflows horizontally.
 */
import type { Locator, Page } from "@playwright/test";
import { assistant, expect, focusedApproval, send, test, tool } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";
import { onRig, uniq } from "../lib/rig.ts";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

/** Advanced rules open (the matrix, tools and paths live inside it); a no-op when they already are. */
async function openAdvanced(screen: Locator): Promise<void> {
	const advanced = screen.getByTestId("policy-advanced");
	if ((await advanced.getAttribute("open")) === null) await advanced.locator("summary").first().click();
	await expect(advanced).toHaveAttribute("open", "");
}

/** The policy screen with Advanced rules open. */
async function openPolicy(app: Page) {
	const screen = await openSettings(app, "policy");
	await openAdvanced(screen);
	return screen;
}

async function expectNoOverflow(app: Page, screenId: string, where: string): Promise<void> {
	const report = await app.evaluate((sid) => {
		const width = document.documentElement.clientWidth;
		const sheet = document.querySelector<HTMLElement>(`[data-testid="${sid}"]`);
		const past = [...document.querySelectorAll<HTMLElement>(`[data-testid="${sid}"] input, [data-testid="${sid}"] button, [data-testid="${sid}"] textarea, [data-testid="${sid}"] select, [data-testid="${sid}"] code`)]
			.filter((el) => el.offsetParent !== null)
			.map((el) => ({ id: el.id || el.textContent || el.tagName, right: Math.round(el.getBoundingClientRect().right) }))
			.filter((el) => el.right > width);
		return { page: document.documentElement.scrollWidth - width, sheet: sheet ? sheet.scrollWidth - sheet.clientWidth : 0, past };
	}, screenId);
	expect(report, `${where}: horizontal overflow`).toEqual({ page: 0, sheet: 0, past: [] });
}

test("a rule saved on the Policy screen applies live, survives a reload, locked rows stay locked, Reset to defaults works", async ({ app, daemon }) => {
	let screen = await openPolicy(app);
	await expect(screen.getByTestId("policy-at-defaults")).toBeVisible();
	await expectNoOverflow(app, "policy-screen", "policy");

	// Locked rows: the hard floors are shown, disabled.
	for (const id of ["policy-cell-unattended-write-lab", "policy-cell-unattended-destructive-prod", "policy-cell-unattended-unknown-staging"]) {
		await expect(screen.getByTestId(id)).toBeDisabled();
		await expect(screen.getByTestId(id)).toHaveValue("deny");
	}
	await screen.getByTestId("policy-tools-locked").locator("summary").click();
	await expect(screen.getByTestId("policy-locked-tool-bash").locator("select")).toBeDisabled();
	await expect(screen.getByTestId("policy-locked-tool-memory_save").locator("select")).toBeDisabled();
	await screen.getByTestId("policy-paths-locked").locator("summary").click();
	await expect(screen.getByTestId("policy-paths-locked")).toContainText(`${daemon.dataDir}/jeffi.sqlite`);
	await expectNoOverflow(app, "policy-screen", "policy, locked rows open");

	// With rows on screen (an override card, command patterns, a long tool name, a protected path) it still fits; then
	// discard them.
	await screen.getByTestId("policy-override-add").click();
	await screen.getByTestId("policy-allow-add").click();
	await screen.getByTestId("policy-allow-0").fill("docker compose ** restart a-rather-long-service-name-for-a-phone");
	await screen.getByTestId("policy-deny-add").click();
	await screen.getByTestId("policy-path-add").click();
	await screen.getByTestId("policy-path-input-0").fill("/srv/some/rather/long/protected/directory/name");
	await screen.getByTestId("policy-tool-add-name").fill("mcp__some_long_server_name__some_long_tool_name_here");
	await screen.getByTestId("policy-tool-add").click();
	await expect(screen.getByTestId("policy-tool-row-mcp__some_long_server_name__some_long_tool_name_here")).toBeVisible();
	await expectNoOverflow(app, "policy-screen", "policy with rows");
	await screen.getByRole("button", { name: "Discard changes" }).click();
	await expect(screen.getByTestId("policy-override-0")).toHaveCount(0);
	// Discarding resets the form, which folds Advanced rules again: open them before reaching the cell.
	await openAdvanced(screen);

	// Change one rule: writes on prod hosts run without asking.
	const cell = screen.getByTestId("policy-cell-interactive-write-prod");
	await expect(cell).toHaveValue("ask");
	await cell.selectOption("allow");
	await expect(screen.getByTestId("policy-row-interactive-write")).toContainText("default: ask");
	await screen.getByTestId("owner-save").click();
	await expect(screen.getByTestId("owner-saved")).toBeVisible();
	await expect(screen.getByTestId("policy-at-defaults")).toHaveCount(0);
	await app.getByRole("button", { name: "Close settings" }).click();

	// Live, no restart: the next write on rig-prod runs with no approval card.
	const first = uniq();
	await send(app, `touch rig-prod ${first}`);
	await expect(assistant(app, "touch on rig-prod finished: ok")).toBeVisible({ timeout: 30_000 });
	await expect(tool(app, `touch /tmp/e2e-${first}`).locator(".tool-approval")).toHaveCount(0);
	expect(onRig("rig-prod", `test -f /tmp/e2e-${first} && echo yes`)).toBe("yes\n");
	expect(daemon.audit().some((r) => r.kind === "approval" && JSON.stringify(r).includes("saved Policy settings (interactive)"))).toBe(true);

	// A reload brings the saved rule back from the server.
	await app.reload();
	screen = await openPolicy(app);
	await expect(screen.getByTestId("policy-cell-interactive-write-prod")).toHaveValue("allow");
	await expect(screen.getByTestId("policy-cell-unattended-write-lab")).toBeDisabled();

	// Reset to defaults (confirmed), then the same write asks again.
	await screen.getByTestId("policy-reset").click();
	await screen.getByTestId("policy-reset-confirm").click();
	await expect(screen.getByTestId("policy-cell-interactive-write-prod")).toHaveValue("ask");
	await expect(screen.getByTestId("policy-at-defaults")).toBeVisible();
	await app.getByRole("button", { name: "Close settings" }).click();

	const second = uniq();
	await send(app, `touch rig-prod ${second}`);
	const prompt = await focusedApproval(app);
	await expect(prompt.locator(".approval-cmd")).toHaveText(`touch /tmp/e2e-${second}`);
	await app.keyboard.press("3");
	const note = prompt.getByLabel("Note for the agent");
	await expect(note).toBeFocused();
	await note.press("Enter");
	await expect(assistant(app, "touch on rig-prod finished: error")).toBeVisible();
	expect(onRig("rig-prod", `test -f /tmp/e2e-${second} && echo yes`)).toBeNull();
});
