import { MCP_TEST_SERVER } from "../lib/daemon.ts";
import { assistant, expect, send, test, tool } from "../lib/fixtures.ts";
import { closeSettings, openSettings } from "../lib/settings.ts";

test("a subagent investigates rig-lab: role badge, report, working link to the child and back", async ({ app }) => {
	await send(app, "delegate rig-lab");
	await expect(assistant(app, "The investigator subagent looked at rig-lab")).toBeVisible({ timeout: 60_000 });
	const row = tool(app, "Investigate rig-lab");
	await expect(row.locator(".role-badge")).toHaveText("investigator");
	await expect(row.locator(".subagent-summary")).toContainText("Investigated rig-lab");
	await row.locator(".subagent-summary").click();
	await expect(row.locator(".out")).toContainText("Nothing needs action.");
	// The child conversation, through the link: its own commands ran on rig-lab.
	await row.getByRole("button", { name: /open subagent conversation/ }).click();
	await expect(app.locator(".top-title-text")).toHaveText("investigator: Investigate rig-lab");
	await expect(tool(app, "uptime; df -h /; free -m")).toHaveClass(/tool-ok/);
	await expect(assistant(app, "Investigated rig-lab")).toBeVisible();
	// It is listed under its parent in the sidebar, and the breadcrumb leads back.
	await expect(app.locator(".sidebar-inner")).toContainText("investigator: Investigate rig-lab");
	await app.locator(".crumb").first().click();
	await expect(assistant(app, "The investigator subagent looked at rig-lab")).toBeVisible();
});

test.describe("MCP", () => {
	test.use({
		daemonOptions: {
			mcp: [{ name: "test", command: process.execPath, args: [MCP_TEST_SERVER] }],
			policy: { tools: { mcp__test__echo: "read" } },
		},
	});

	test("servers are listed; a labelled-read MCP tool runs, an unlabelled one asks for approval", async ({ app }) => {
		const panel = await openSettings(app, "mcp");
		await expect(panel).toContainText("test");
		await expect(panel).toContainText("4 tools");
		await closeSettings(app);

		await send(app, "mcp echo test hello");
		await expect(assistant(app, "The MCP tool echo answered: echo: hello")).toBeVisible({ timeout: 30_000 });
		await expect(app.locator(".tool").filter({ has: app.locator(".mcp-badge", { hasText: "mcp:test" }) }).first()).toHaveClass(/tool-ok/);
		await expect(app.locator(".approval-active")).toHaveCount(0);

		await send(app, "mcp danger test wipe");
		const prompt = app.locator(".approval-active");
		await expect(prompt).toBeVisible({ timeout: 30_000 });
		await expect(prompt.locator(".approval-title")).toContainText("danger");
		await expect(prompt.locator(".cls")).toHaveText("unknown");
		await prompt.getByRole("option", { name: /^❯?\s*1\. Yes$/ }).click();
		await expect(assistant(app, "danger done: wipe")).toBeVisible({ timeout: 30_000 });
	});
});
