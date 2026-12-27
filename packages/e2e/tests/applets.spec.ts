/**
 * Applets from the chat to a running version: the scripted model saves drafts with `applet_draft`, the admin reviews,
 * approves and starts them in the app. The applet calls a small site this spec serves; Home Assistant is not there.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import { SESSION_COOKIE } from "../lib/daemon.ts";
import { assistant, expect, focusedApproval, send, test } from "../lib/fixtures.ts";
import { addMember } from "../lib/members.ts";
import { onRig, uniq } from "../lib/rig.ts";

let site: Server;
let address = "";

test.beforeAll(async () => {
	site = createServer((_req, res) => res.writeHead(200, { "content-type": "text/plain" }).end("probe-answer"));
	await new Promise<void>((listening) => site.listen(0, "127.0.0.1", () => listening()));
	address = `http://127.0.0.1:${(site.address() as AddressInfo).port}/probe`;
});

test.afterAll(async () => {
	site.closeAllConnections();
	await new Promise<void>((closed) => site.close(() => closed()));
});

/** The message that makes the scripted model save a draft; `mark` is a line of its code. */
function draft(mark: string, id?: number): string {
	const run = [
		`const res = await step("Ask the site", () => tools.http("GET", "${address}"));`,
		`await step("Show it", () => expose.sensor("said", res.body));`,
		`log("${mark}");`,
		"return { said: res.body };",
	].join("\n");
	const settings = {
		name: "Site probe",
		description: "Asks a site and shows the answer.",
		change: `Says ${mark}`,
		triggers: [{ kind: "button", key: "ask", name: "Ask" }],
		sensors: [{ kind: "sensor", key: "said", name: "Said" }],
		steps: ["Ask the site", "Show it"],
	};
	return `call applet_draft ${JSON.stringify({ ...(id === undefined ? {} : { id }), settings, run })}`;
}

/** `times`: how often the chat has said it of this version, with this save. */
async function saveDraft(page: Page, version: number, message: string, times = 1): Promise<void> {
	await send(page, message);
	await expect(assistant(page, new RegExp(`Saved the draft v${version} \\(revision \\d+\\) of applet 1`))).toHaveCount(times, { timeout: 30_000 });
}

const cards = (page: Page) => page.locator(".draft-card");
const sheet = (page: Page) => page.locator(".review-sheet");
const header = (page: Page) => page.locator(".applet-pane header");

const approveButton = (page: Page) => sheet(page).getByRole("button", { name: "Approve", exact: true });

/** Where Approve stands, to press there without waiting for it to be ready as `click()` does. */
async function onApprove(page: Page): Promise<[x: number, y: number]> {
	const box = (await approveButton(page).boundingBox())!;
	return [box.x + box.width / 2, box.y + box.height / 2];
}

/** Once Approve is ready, a press that did not count has left the sheet as it was. */
async function stillWaiting(page: Page): Promise<void> {
	await expect(approveButton(page)).toBeEnabled();
	await expect(cards(page).last()).toContainText("needs approval");
}

async function review(page: Page): Promise<void> {
	await cards(page).last().getByRole("button", { name: "Review", exact: true }).click();
	await expect(sheet(page).locator(".review-title")).toBeVisible();
}

async function openApplet(page: Page): Promise<void> {
	await page.getByTestId("sidebar-applets").click();
	await page.locator(".applet-card", { hasText: "Site probe" }).click();
	await expect(header(page)).toContainText("Site probe");
}

const toChat = (page: Page) => page.getByRole("button", { name: /Main/ }).first().click();

const appletCard = (page: Page) => page.locator(".applet-card", { hasText: "Site probe" });
const removed = (page: Page) => page.locator(".applet-removed li", { hasText: "Site probe" });

test("a draft from the chat is reviewed, approved and started, updated, and run with its calls on show", async ({ app, daemon, browser }) => {
	test.setTimeout(180_000);

	// v1: review and approve; approving starts nothing.
	await saveDraft(app, 1, draft("first-mark"));
	await expect(cards(app)).toContainText("needs approval");
	// A double press on Review: the second lands where Approve has just appeared.
	await review(app);
	await app.mouse.click(...(await onApprove(app)));
	await stillWaiting(app);
	await approveButton(app).click({ trial: true });
	await expect(sheet(app).locator(".code-view")).toContainText("first-mark");
	await sheet(app).getByRole("button", { name: "Close" }).click();

	// Nor do keys that began too early, and the sheet's own Enter does nothing at all.
	await review(app);
	await expect(sheet(app)).toBeFocused();
	await app.keyboard.press("Enter");
	await approveButton(app).focus();
	await app.keyboard.down("Space");
	await expect(approveButton(app)).toBeEnabled();
	await app.keyboard.up("Space");
	await stillWaiting(app);
	await approveButton(app).click();
	await expect(sheet(app)).toHaveCount(0);
	await expect(cards(app)).toContainText("Approved. Not started yet.");

	// Start, and a run with its step log. There is no Home Assistant here to fire a trigger: "Run now" makes the run.
	await cards(app).getByRole("button", { name: "Open applet" }).click();
	await header(app).getByRole("button", { name: "Start", exact: true }).click();
	await expect(header(app).locator(".applet-state")).toContainText("On");
	await header(app).getByRole("button", { name: "Run now" }).click();
	await expect(app.locator(".applet-last")).toContainText("probe-answer", { timeout: 30_000 });
	await app.getByRole("button", { name: "Open run ›" }).click();
	await expect(app.locator(".applet-pane")).toContainText("Ask the site");
	await expect(app.locator(".applet-pane")).toContainText("Show it");

	// v2, so that there is something to start over.
	await toChat(app);
	await saveDraft(app, 2, draft("second-mark", 1));
	await expect(cards(app).first()).toContainText("approved");
	await expect(cards(app).last()).toContainText("v1 › v2");
	await review(app);
	// A screen reader's press in Firefox: a click with no press before it, its `detail` 1.
	await expect(approveButton(app)).toBeEnabled();
	await approveButton(app).dispatchEvent("click", { detail: 1 });
	await expect(sheet(app)).toHaveCount(0);
	await openApplet(app);
	await expect(header(app)).toContainText("v2 is approved. v1 is still active.");
	await header(app).getByRole("button", { name: "Start v2" }).click();
	await expect(header(app).locator(".applet-chip").first()).toContainText("v2");

	// v3 changes while it is being read: the sheet says so and nothing is approved.
	await toChat(app);
	await saveDraft(app, 3, draft("third-mark", 1));
	await review(app);
	await expect(sheet(app).locator(".diff-view")).toContainText("third-mark");
	const other = await app.context().newPage();
	await other.goto(daemon.url);
	await expect(other.locator(".transcript-loading")).toHaveCount(0);
	await saveDraft(other, 3, draft("changed-mark", 1), 2);
	await expect(sheet(app)).toContainText("The agent changed this draft while you were reading it.");
	await expect(sheet(app).locator(".diff-view")).toContainText("changed-mark");
	await expect(sheet(app)).toBeFocused();
	// A press right after the change, meant for what was there before.
	await app.mouse.click(...(await onApprove(app)));
	await stillWaiting(app);
	// Nor one that began before the next change and ends long after it.
	await app.mouse.move(...(await onApprove(app)));
	await app.mouse.down();
	await saveDraft(other, 3, draft("held-mark", 1), 3);
	await expect(sheet(app).locator(".diff-view")).toContainText("held-mark");
	await expect(approveButton(app)).toBeEnabled();
	await app.mouse.up();
	await stillWaiting(app);
	await other.close();
	await approveButton(app).click();
	await expect(sheet(app)).toHaveCount(0);

	// Approving left v2 active; then v3.
	await openApplet(app);
	await expect(header(app)).toContainText("v3 is approved. v2 is still active.");
	await header(app).getByRole("button", { name: "Start v3" }).click();
	await expect(header(app).locator(".applet-chip").first()).toContainText("v3");

	// A test run keeps what its calls sent and got.
	await header(app).getByRole("button", { name: "Run now" }).click();
	await app.locator(".applet-tab", { hasText: "Runs" }).click();
	await app.locator("button.run-row").first().click();
	await expect(app.locator(".applet-pane")).toContainText("probe-answer");
	await expect(app.locator(".applet-pane")).toContainText("held-mark");

	// A member sees what the applet shows the household, and no code and no card.
	const guest = addMember(daemon);
	const context = await browser.newContext();
	await context.addCookies([{ name: SESSION_COOKIE, value: guest.session, url: daemon.url, httpOnly: true, sameSite: "Strict" }]);
	await context.addInitScript(() => localStorage.setItem("jeffi.tour", "done"));
	const member = await context.newPage();
	await member.goto(daemon.url);
	await member.getByTestId("sidebar-applets").click();
	await member.locator(".applet-pane", { hasText: "Site probe" }).getByText("Site probe").first().click();
	await expect(member.locator(".applet-pane")).toContainText("probe-answer");
	await expect(member.locator(".code-view, .draft-card, .applet-tab")).toHaveCount(0);
	await expect(member.locator("body")).not.toContainText("tools.http");
	await context.close();
});

test("a message sent while the chat is still opening does not lose the bottom", async ({ app, daemon }) => {
	test.setTimeout(180_000);
	// Draft cards get their contents after the chat opens, and the list then corrects its own position.
	for (const [version, mark] of [[1, "first-mark"], [2, "second-mark"]] as const) {
		await saveDraft(app, version, draft(mark, version === 1 ? undefined : 1));
		await review(app);
		await approveButton(app).click();
		await expect(sheet(app)).toHaveCount(0);
	}
	await saveDraft(app, 3, draft("third-mark", 1));

	// Only a slow machine sends while rows are still being measured.
	for (const [rate, times] of [[4, 2], [6, 3]] as const) {
		const other = await app.context().newPage();
		await (await app.context().newCDPSession(other)).send("Emulation.setCPUThrottlingRate", { rate });
		await other.goto(daemon.url);
		await saveDraft(other, 3, draft(`slow-mark-${rate}`, 1), times);
		await expect(other.locator(".jump-pill")).toHaveCount(0);
		await other.close();
	}
});

test("a key on the review sheet does not answer the approval card waiting behind it", async ({ app }) => {
	await saveDraft(app, 1, draft("behind-mark"));
	const tag = uniq();
	await send(app, `touch rig-prod ${tag}`);
	await focusedApproval(app);
	await review(app);
	await expect(sheet(app)).toBeFocused();
	for (const key of ["1", "y", "ArrowDown", "Enter"]) await app.keyboard.press(key);
	// With nothing focused the number keys are a card's own: only the open sheet keeps them from it.
	await app.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await app.keyboard.press("1");
	await sheet(app).getByRole("button", { name: "Close" }).click();
	await expect(app.locator(".approval-active")).toBeVisible();
	expect(onRig("rig-prod", `test -f /tmp/e2e-${tag} && echo yes`)).toBeNull();
	// The same key does answer it once the sheet is gone.
	await app.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await app.keyboard.press("1");
	await expect.poll(() => onRig("rig-prod", `test -f /tmp/e2e-${tag} && echo yes`)).toContain("yes");
});

test("a key on an applet page does not answer the approval card hidden behind it", async ({ app }) => {
	const tag = uniq();
	await send(app, `touch rig-prod ${tag}`);
	await focusedApproval(app);
	await app.getByTestId("sidebar-applets").click();
	await expect(app.locator(".applet-pane")).toContainText("No applets yet");
	// With nothing focused the number keys are a card's own, so only its being hidden keeps them from it.
	const blur = () => app.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await blur();
	await app.keyboard.press("1");
	// Back in the chat the card still waits, and nothing ran.
	await toChat(app);
	await expect(app.locator(".approval-active")).toBeVisible();
	expect(onRig("rig-prod", `test -f /tmp/e2e-${tag} && echo yes`)).toBeNull();
	// The same key does answer it once it is on screen.
	await blur();
	await app.keyboard.press("1");
	await expect(app.locator(".approval-active")).toHaveCount(0);
	await expect.poll(() => onRig("rig-prod", `test -f /tmp/e2e-${tag} && echo yes`)).toContain("yes");
});

test("a deleted applet waits under Recently removed and comes back off", async ({ app }) => {
	await saveDraft(app, 1, draft("kept-mark"));
	await review(app);
	await approveButton(app).click();
	await expect(sheet(app)).toHaveCount(0);
	await openApplet(app);
	await header(app).getByRole("button", { name: "Start", exact: true }).click();
	await expect(header(app).locator(".applet-state")).toContainText("On");

	await app.locator(".applet-tab", { hasText: "Settings" }).click();
	await app.getByRole("button", { name: "Delete applet" }).click();
	await app.getByRole("dialog", { name: "Delete Site probe?" }).getByRole("button", { name: "Delete applet" }).click();
	await expect(removed(app)).toContainText("Deleted by owner");
	await expect(appletCard(app)).toHaveCount(0);

	await removed(app).getByRole("button", { name: "Restore" }).click();
	await expect(appletCard(app).locator(".applet-c-status")).toHaveText("Stopped");
	await expect(removed(app)).toHaveCount(0);
	await appletCard(app).click();
	await expect(header(app).getByRole("button", { name: "Start", exact: true })).toBeVisible();
});

test("a rejected draft comes back from Recently removed and still needs approval", async ({ app }) => {
	await saveDraft(app, 1, draft("rejected-mark"));
	await cards(app).getByTestId("draft-reject").click();
	await app.getByRole("button", { name: "Yes, reject" }).click();
	await app.getByTestId("sidebar-applets").click();
	await expect(removed(app)).toContainText("Rejected by owner");
	await expect(appletCard(app)).toHaveCount(0);

	await removed(app).getByRole("button", { name: "Restore" }).click();
	await expect(appletCard(app).locator(".applet-c-status")).toHaveText("Not started");
	await expect(removed(app)).toHaveCount(0);
	await toChat(app);
	await expect(cards(app)).toContainText("needs approval");
	await review(app);
	await expect(approveButton(app)).toBeVisible();
});

test("Delete now asks first, then removes an applet for good", async ({ app }) => {
	await saveDraft(app, 1, draft("purged-mark"));
	await cards(app).getByTestId("draft-reject").click();
	await app.getByRole("button", { name: "Yes, reject" }).click();
	await app.getByTestId("sidebar-applets").click();
	const question = app.getByRole("dialog", { name: "Delete Site probe now?" });

	await removed(app).getByRole("button", { name: "Delete now" }).click();
	await expect(question).toContainText("You cannot undo this.");
	await question.getByRole("button", { name: "Cancel" }).click();
	await expect(question).toHaveCount(0);
	// Still there on the server, not only on this page.
	await app.reload();
	await app.getByTestId("sidebar-applets").click();
	await removed(app).getByRole("button", { name: "Delete now" }).click();
	await question.getByRole("button", { name: "Delete now" }).click();
	await expect(question).toHaveCount(0);
	await expect(removed(app)).toHaveCount(0);

	await app.reload();
	await app.getByTestId("sidebar-applets").click();
	await expect(app.locator(".applet-pane")).toContainText("No applets yet");
	await expect(app.locator(".applet-removed")).toHaveCount(0);
});
