/**
 * Settings → Sub-agents and Settings → Runbooks at phone size (390×844), against a real server with the scripted model:
 * - add a custom role → the main agent delegates to it on the very next message → it is a tab (and a switch) in
 *   Settings → System prompt → delete it → the tab is gone and a new delegation is refused;
 * - built-in roles are read-only and can be duplicated;
 * - add a runbook → it is in the prompt's runbook section → override a built-in by name → delete both.
 */
import type { Page } from "@playwright/test";
import { assistant, expect, send, test } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

async function openFromSidebar(app: Page, testId: "sidebar-agents" | "sidebar-prompt" | "sidebar-runbooks") {
	await openSettings(app, testId.replace("sidebar-", "") as "agents" | "prompt" | "runbooks");
}

async function expectNoOverflow(app: Page, screenId: string, where: string): Promise<void> {
	const report = await app.evaluate((id) => {
		const width = document.documentElement.clientWidth;
		const sheet = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
		const past = [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"] input, [data-testid="${id}"] textarea, [data-testid="${id}"] button, [data-testid="${id}"] pre`)]
			.filter((el) => el.offsetParent !== null)
			.map((el) => ({ id: el.dataset.testid ?? el.getAttribute("aria-label") ?? el.tagName, right: Math.round(el.getBoundingClientRect().right) }))
			.filter((el) => el.right > width);
		return { page: document.documentElement.scrollWidth - width, sheet: sheet ? sheet.scrollWidth - sheet.clientWidth : 0, past };
	}, screenId);
	expect(report, `${where}: horizontal overflow`).toEqual({ page: 0, sheet: 0, past: [] });
}

test("a custom sub-agent role: add, delegate to it at once, see it in System prompt, delete it", async ({ app }) => {
	await openFromSidebar(app, "sidebar-agents");
	const screen = app.getByTestId("agents-screen");
	await expect(screen).toBeVisible();
	await expect(screen.getByTestId("agents-custom-empty")).toBeVisible();
	await expectNoOverflow(app, "agents-screen", "list");

	// Built-in roles are read-only and can be duplicated.
	await screen.getByTestId("role-row-builtin-investigator").click();
	await expect(screen.getByTestId("role-builtin")).toContainText("Built-in, read-only");
	await expect(screen.getByTestId("role-builtin")).toContainText("bash, read, ls");
	await expect(screen.locator("input, textarea")).toHaveCount(0);
	await expectNoOverflow(app, "agents-screen", "built-in role");
	await screen.getByTestId("role-duplicate").click();
	await expect(screen.getByTestId("role-name")).toHaveValue("investigator-custom");
	await expect(screen.getByTestId("role-tools")).toHaveValue(/bash, read, ls/);
	await screen.getByTestId("agents-back").click();

	// Add one from scratch; a bad name is refused before anything is sent.
	await screen.getByTestId("agents-add").click();
	await screen.getByTestId("role-name").fill("Night Owl");
	await screen.getByTestId("role-description").fill("Looks at hosts at night");
	await screen.getByTestId("role-save").click();
	await expect(screen.getByRole("alert").first()).toContainText("lowercase letters, digits and dashes");
	await screen.getByTestId("role-name").fill("nightowl");
	await screen.getByTestId("role-tool-ls").click();
	await screen.getByTestId("role-instructions").fill("You are the nightowl: look, do not touch.");
	await expectNoOverflow(app, "agents-screen", "role editor");
	await screen.getByTestId("role-save").click();
	await expect(screen.getByTestId("role-row-custom-nightowl")).toContainText("Looks at hosts at night");
	await app.getByLabel("Close settings").click();

	// The very next message can delegate to it; the child is the custom role (read-only).
	await send(app, "delegaterole nightowl rig-lab");
	await expect(assistant(app, "The nightowl subagent looked at rig-lab: Investigated rig-lab")).toBeVisible({ timeout: 60_000 });

	// Settings → System prompt: a tab for the role, with its instructions, and a switch for your instructions.
	await openFromSidebar(app, "sidebar-prompt");
	const prompt = app.getByTestId("prompt-screen");
	await expect(prompt.getByTestId("instructions-role-nightowl")).toBeVisible();
	await prompt.getByTestId("prompt-tab-role:nightowl").click();
	await expect(prompt.getByTestId("prompt-view")).toHaveAttribute("data-variant", "role:nightowl");
	await expect(prompt.getByTestId("prompt-section-instructions")).toContainText("You are the nightowl");
	await prompt.getByTestId("prompt-tab-main").click();
	await expect(prompt.getByTestId("prompt-section-subagent_roles")).toContainText("nightowl: Looks at hosts at night");
	await app.getByLabel("Close settings").click();

	// Delete it: the tab and the switch go, and a new delegation is refused.
	await openFromSidebar(app, "sidebar-agents");
	await screen.getByTestId("role-row-custom-nightowl").click();
	await screen.getByTestId("role-delete").click();
	await screen.getByTestId("role-delete-confirm").click();
	await expect(screen.getByTestId("agents-custom-empty")).toBeVisible();
	await app.getByLabel("Close settings").click();
	await openFromSidebar(app, "sidebar-prompt");
	await expect(prompt.getByTestId("instructions-role-nightowl")).toHaveCount(0);
	await expect(prompt.getByTestId("prompt-tab-role:nightowl")).toHaveCount(0);
	await expect(prompt.getByTestId("prompt-tab-role:investigator")).toBeVisible();
	await app.getByLabel("Close settings").click();
	await send(app, "delegaterole nightowl rig-lab");
	await expect(assistant(app, /The nightowl role was refused: .*Unknown role "nightowl"/)).toBeVisible({ timeout: 60_000 });
});

test("a custom runbook: add, see it in the prompt, override a built-in, delete", async ({ app }) => {
	await openFromSidebar(app, "sidebar-runbooks");
	const screen = app.getByTestId("runbooks-screen");
	await expect(screen).toBeVisible();
	await expect(screen.getByTestId("runbook-row-builtin-disk-full-triage")).toBeVisible();
	await expect(screen.getByTestId("runbooks-custom-empty")).toBeVisible();
	await expectNoOverflow(app, "runbooks-screen", "list");

	await screen.getByTestId("runbooks-add").click();
	await screen.getByTestId("runbook-name").fill("pg-vacuum");
	await screen.getByTestId("runbook-description").fill("Vacuum bloated PostgreSQL tables");
	await screen.getByTestId("runbook-body").fill("1. Check bloat.\n2. VACUUM (ANALYZE) the table.");
	await expectNoOverflow(app, "runbooks-screen", "editor");
	await screen.getByTestId("runbook-save").click();
	await expect(screen.getByTestId("runbook-row-custom-pg-vacuum")).toContainText("Vacuum bloated PostgreSQL tables");

	// A built-in is read-only; making your own version of it replaces it.
	await screen.getByTestId("runbook-row-builtin-disk-full-triage").click();
	await expect(screen.getByTestId("runbook-builtin-text")).toContainText("disk-full-triage");
	await screen.getByTestId("runbook-override").click();
	await expect(screen.getByTestId("runbook-name")).toHaveValue("disk-full-triage");
	await expect(screen.getByTestId("runbook-replaces")).toBeVisible();
	await screen.getByTestId("runbook-description").fill("Our own disk runbook");
	await screen.getByTestId("runbook-save").click();
	await expect(screen.getByTestId("runbook-row-custom-disk-full-triage")).toContainText("replaces built-in");
	await app.getByLabel("Close settings").click();

	await openFromSidebar(app, "sidebar-prompt");
	const prompt = app.getByTestId("prompt-screen");
	const section = prompt.getByTestId("prompt-section-runbooks");
	await expect(section).toContainText("- pg-vacuum: Vacuum bloated PostgreSQL tables");
	await expect(section).toContainText("- disk-full-triage: Our own disk runbook");
	await app.getByLabel("Close settings").click();

	// The agent loads the owner's text, not the built-in's.
	await send(app, "runbook pg-vacuum");
	await expect(assistant(app, "Loaded the runbook pg-vacuum.")).toBeVisible({ timeout: 60_000 });

	await openFromSidebar(app, "sidebar-runbooks");
	for (const name of ["pg-vacuum", "disk-full-triage"]) {
		await screen.getByTestId(`runbook-row-custom-${name}`).click();
		await expect(screen.getByTestId("runbook-body")).toHaveValue(/\S/);
		await screen.getByTestId("runbook-delete").click();
		await screen.getByTestId("runbook-delete-confirm").click();
		await expect(screen.getByTestId(`runbook-row-custom-${name}`)).toHaveCount(0);
	}
	await expect(screen.getByTestId("runbooks-custom-empty")).toBeVisible();
	await app.getByLabel("Close settings").click();
	await openFromSidebar(app, "sidebar-prompt");
	await expect(prompt.getByTestId("prompt-section-runbooks")).not.toContainText("pg-vacuum");
	await expect(prompt.getByTestId("prompt-section-runbooks")).not.toContainText("Our own disk runbook");
});
