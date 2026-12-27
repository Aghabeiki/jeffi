import { assistant, expect, focusedApproval, send, test, tool } from "../lib/fixtures.ts";
import { onRig, uniq } from "../lib/rig.ts";
import { closeSettings, openSettings } from "../lib/settings.ts";

test("approval on rig-prod: allow once", async ({ app, daemon }) => {
	const tag = uniq();
	await send(app, `touch rig-prod ${tag}`);
	const prompt = app.locator(".approval-active");
	await expect(prompt).toBeVisible({ timeout: 30_000 });
	await expect(prompt.locator(".approval-cmd")).toHaveText(`touch /tmp/e2e-${tag}`);
	await expect(prompt).toContainText("rig-prod");
	await expect(prompt.locator(".cls")).toHaveText("write");
	await expect(prompt.locator(".approval-timer")).toContainText(/expires in (29|30):/);
	await expect(app.locator(".appr-badge")).toContainText("1");
	await expect(app.locator(".statusline")).toContainText("Waiting for your approval");
	expect(onRig("rig-prod", `test -f /tmp/e2e-${tag} && echo yes`)).toBeNull();
	await prompt.getByRole("option", { name: /^❯?\s*1\. Yes$/ }).click();
	await expect(assistant(app, "touch on rig-prod finished: ok")).toBeVisible();
	await expect(tool(app, `touch /tmp/e2e-${tag}`).locator(".tool-approval")).toContainText("Allowed once");
	await expect(app.locator(".appr-badge")).toHaveCount(0);
	expect(onRig("rig-prod", `test -f /tmp/e2e-${tag} && echo yes`)).toBe("yes\n");
	const kinds = daemon.audit().filter((r) => JSON.stringify(r).includes(tag) || r.kind !== "decision").map((r) => r.kind);
	expect(kinds).toEqual(expect.arrayContaining(["decision", "approval", "outcome"]));
	const approval = daemon.audit().find((r) => r.kind === "approval") as { decision: string };
	expect(approval.decision).toBe("allow_once");
});

test("approval on rig-prod: deny with a note", async ({ app, daemon }) => {
	const tag = uniq();
	await send(app, `touch rig-prod ${tag}`);
	const prompt = await focusedApproval(app);
	await app.keyboard.press("3");
	const note = prompt.getByLabel("Note for the agent");
	await expect(note).toBeFocused();
	await note.fill("not on prod, use rig-lab");
	await note.press("Enter");
	const row = tool(app, `touch /tmp/e2e-${tag}`);
	await expect(row.locator(".tool-approval")).toContainText("Denied");
	await expect(row.locator(".tool-approval")).toContainText("not on prod, use rig-lab");
	await expect(assistant(app, "touch on rig-prod finished: error")).toBeVisible();
	expect(onRig("rig-prod", `test -f /tmp/e2e-${tag} && echo yes`)).toBeNull();
	expect(daemon.audit().find((r) => r.kind === "approval")).toMatchObject({ decision: "deny", note: "not on prod, use rig-lab" });
});

test("approval on rig-prod: don't ask again (bounded), the second call does not ask, revocable", async ({ app, daemon }) => {
	const tag = uniq();
	await send(app, `twice rig-prod ${tag}`);
	const prompt = app.locator(".approval-active");
	await expect(prompt).toBeVisible({ timeout: 30_000 });
	await prompt.getByRole("option", { name: /don't ask again/ }).click();
	await expect(assistant(app, "Both touches on rig-prod done.")).toBeVisible();
	await expect(tool(app, `touch /tmp/e2e-${tag}-1`).locator(".tool-approval")).toContainText("standing approval");
	await expect(tool(app, `touch /tmp/e2e-${tag}-2`)).toHaveClass(/tool-ok/);
	expect(onRig("rig-prod", `ls /tmp/e2e-${tag}-1 /tmp/e2e-${tag}-2`)).not.toBeNull();
	// One answer from the owner; the second call is audited as covered by the standing approval.
	const approvals = daemon.audit().filter((r) => r.kind === "approval");
	expect(approvals.filter((r) => !String(r.note ?? "").startsWith("standing approval"))).toHaveLength(1);
	// The standing approval is listed with its time left and can be revoked.
	const badge = app.getByTestId("grant-badge");
	await expect(badge).toContainText("1");
	await badge.click();
	const list = app.getByTestId("standing-list");
	await expect(list).toContainText("rig-prod");
	await expect(list).toContainText(/ends in \d+:\d\d/);
	await list.getByRole("button", { name: "Revoke" }).click();
	await expect(badge).toHaveCount(0);
	await app.keyboard.press("Escape");
	// The grant is per conversation: a new conversation asks again.
	await send(app, "/new second");
	await expect(app.locator(".top-title-text")).toHaveText("second");
	await send(app, `touch rig-prod ${tag}-3`);
	await expect(app.locator(".approval-active")).toBeVisible({ timeout: 30_000 });
});

test("the approval countdown uses server time, so a skewed browser clock does not shorten it", async ({ app }) => {
	// The browser clock runs 10 minutes ahead of the server.
	await app.clock.setSystemTime(Date.now() + 10 * 60_000);
	await app.reload();
	await expect(app.locator(".composer-input")).toBeVisible();
	expect((await app.evaluate(() => Date.now())) - Date.now()).toBeGreaterThan(9 * 60_000);
	await send(app, `touch rig-prod ${uniq()}`);
	const prompt = app.locator(".approval-active");
	await expect(prompt).toBeVisible({ timeout: 30_000 });
	await expect(prompt.locator(".approval-timer")).toContainText(/expires in (29|30):/);
});

test("Escape closes the cost card first and denies the approval only when nothing else is open", async ({ app }) => {
	const tag = uniq();
	await send(app, `touch rig-prod ${tag}`);
	const prompt = await focusedApproval(app);
	const cost = app.getByTestId("footer-cost");
	await expect(cost).toBeVisible();
	await cost.click();
	const card = app.getByRole("dialog", { name: "Cost by model" });
	await expect(card).toBeVisible();
	// Focus on the page body (the case where the approval card's own listener used to run first).
	await app.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await app.keyboard.press("Escape");
	await expect(card).toHaveCount(0);
	await expect(prompt).toBeVisible();
	await expect(app.locator(".tool-approval")).toHaveCount(0);
	// With nothing else open, Escape still denies.
	await app.keyboard.press("Escape");
	await expect(tool(app, `touch /tmp/e2e-${tag}`).locator(".tool-approval")).toContainText("Denied");
});

test("approval on rig-prod: a multi-line command shows as formatted lines, collapsed, and the toggle never decides", async ({ app }) => {
	const tag = uniq();
	await send(app, `chain rig-prod ${tag}`);
	const prompt = await focusedApproval(app);
	const lines = prompt.getByTestId("approval-cmd-lines");
	await expect(lines.locator(".sh-line")).toHaveText([
		"cd /tmp",
		`  && touch e2e-${tag}-a`,
		`  && touch e2e-${tag}-b`,
	]);
	await expect(lines.locator(".sh-program").first()).toHaveText("cd");
	const toggle = lines.getByRole("button", { name: "Show all 5 lines" });
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	// Keys on the toggle expand it and decide nothing: enter, space, and the digits and esc of the card.
	await toggle.focus();
	await app.keyboard.press("Enter");
	await expect(lines.locator(".sh-line")).toHaveCount(5);
	await expect(lines.getByRole("button", { name: "Show fewer lines" })).toHaveAttribute("aria-expanded", "true");
	await expect(lines).toContainText("5 lines");
	await app.keyboard.press("Space");
	await expect(lines.locator(".sh-line")).toHaveCount(3);
	await app.keyboard.press("Escape");
	await app.keyboard.press("3");
	await expect(prompt).toBeVisible();
	await expect(app.locator(".appr-badge")).toContainText("1");
	await prompt.getByRole("option", { name: /^❯?\s*1\. Yes$/ }).click();
	await expect(assistant(app, "chain on rig-prod finished: ok")).toBeVisible();
	expect(onRig("rig-prod", `test -f /tmp/e2e-${tag}-d && echo yes`)).toBe("yes\n");
});

test("approval keys follow the highlight: with '1. Yes' focused, down down and Enter denies, as '3. No' says", async ({ app, daemon }) => {
	const tag = uniq();
	await send(app, `touch rig-prod ${tag}`);
	const prompt = app.locator(".approval-active");
	await expect(prompt).toBeVisible({ timeout: 30_000 });
	await prompt.getByRole("option", { name: /^❯?\s*1\. Yes$/ }).focus();
	await app.keyboard.press("ArrowDown");
	await app.keyboard.press("ArrowDown");
	await expect(prompt.getByRole("option", { name: /^❯?\s*3\. No/ })).toBeFocused();
	await app.keyboard.press("Enter"); // the highlighted "3. No", not the focused-at-first "1. Yes": it opens the deny note, as the key 3 does
	const note = prompt.getByLabel("Note for the agent");
	await expect(note).toBeFocused();
	await note.press("Enter");
	await expect(tool(app, `touch /tmp/e2e-${tag}`).locator(".tool-approval")).toContainText("Denied");
	expect(onRig("rig-prod", `test -f /tmp/e2e-${tag} && echo yes`)).toBeNull();
	expect(daemon.audit().find((r) => r.kind === "approval")).toMatchObject({ decision: "deny" });
});

const RUNBOOK = { name: "evening-check", description: "When the day ends." };

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
	test(`a runbook the agent writes is read whole on its card, saved only on Yes, at ${viewport.width}px`, async ({ app }) => {
		await app.setViewportSize(viewport);
		const steps = Array.from({ length: 60 }, (_, i) => `${i + 1}. Look at door ${i + 1}.`);
		const body = steps.join("\n");
		const save = () => send(app, `call runbook_save ${JSON.stringify({ ...RUNBOOK, body })}`);

		await save();
		let prompt = await focusedApproval(app);
		await expect(prompt.locator(".change-where")).toHaveText(["Description", "Text"]);
		await expect(prompt.locator(".diff-text")).toHaveText([RUNBOOK.description, ...steps]);
		await expect(prompt.locator(".changes-cut")).toHaveCount(0);
		await expect(prompt.getByRole("option", { name: /don't ask again/ })).toHaveCount(0);
		// A long text says that it goes on, and goes quiet once its end is in sight.
		const length = prompt.getByText("61 lines, scroll to read all");
		await expect(length).toBeVisible();
		await prompt.locator(".changes-list").evaluate((list) => list.scrollTo(0, list.scrollHeight));
		await expect(length).toBeHidden();
		expect(await app.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

		await prompt.getByRole("option", { name: /3\. No/ }).click();
		await prompt.getByLabel("Note for the agent").press("Enter");
		await expect(assistant(app, "runbook_save: error")).toBeVisible();
		let screen = await openSettings(app, "runbooks");
		await expect(screen.getByTestId("runbooks-custom-empty")).toBeVisible();
		await closeSettings(app);

		await save();
		prompt = await focusedApproval(app);
		await prompt.getByRole("option", { name: /1\. Yes$/ }).click();
		await expect(assistant(app, `Saved the runbook ${RUNBOOK.name} (new).`)).toBeVisible();
		screen = await openSettings(app, "runbooks");
		await screen.getByTestId(`runbook-row-custom-${RUNBOOK.name}`).click();
		await expect(screen.getByTestId("runbook-description")).toHaveValue(RUNBOOK.description);
		await expect(screen.getByTestId("runbook-body")).toHaveValue(body);
	});
}
