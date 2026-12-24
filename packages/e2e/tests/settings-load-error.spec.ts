/**
 * A Settings section whose load is refused shows the error with Retry, never "Loading…" forever; Retry loads it.
 *
 * The refusal is real from the page's side: its WebSocket is routed so that every `settings_get` of a section is
 * answered with an error ack and never reaches the server, until the test lets that section through and presses Retry.
 */
import type { Page } from "@playwright/test";
import { SESSION_COOKIE } from "../lib/daemon.ts";
import { expect, test } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

/** Open the app with every `settings_get` of `sections` refused; the returned set holds the sections now let through. */
async function appRefusingLoads(page: Page, sections: string[], url: string, session: string): Promise<Set<string>> {
	const allowed = new Set<string>();
	await page.routeWebSocket(/\/ws$/, (ws) => {
		const upstream = ws.connectToServer();
		ws.onMessage((m) => {
			const frame = typeof m === "string" ? (JSON.parse(m) as { type?: string; section?: string; reqId?: string }) : {};
			if (frame.type === "settings_get" && frame.section !== undefined && sections.includes(frame.section) && !allowed.has(frame.section)) {
				ws.send(JSON.stringify({ type: "ack", reqId: frame.reqId, ok: false, error: `${frame.section} is not available right now (refused by the test)` }));
				return;
			}
			upstream.send(m);
		});
		upstream.onMessage((m) => ws.send(m));
	});
	await page.context().addCookies([{ name: SESSION_COOKIE, value: session, url, httpOnly: true, sameSite: "Strict" }]);
	await page.addInitScript(() => localStorage.setItem("jeffi.tour", "done"));
	await page.goto(url);
	await expect(page.locator(".composer-input")).toBeVisible();
	await expect(page.locator(".transcript-loading")).toHaveCount(0);
	return allowed;
}

test("a refused load shows the error and Retry; Retry loads the screen (Policy, Observability)", async ({ page, daemon }) => {
	const allowed = await appRefusingLoads(page, ["policy", "observability"], daemon.url, daemon.session!);

	await openSettings(page, "policy");
	const error = page.getByTestId("policy-screen").getByTestId("settings-load-error");
	await expect(error).toContainText("Could not load the Policy");
	await expect(error).toContainText("refused by the test");
	await expect(page.getByTestId("policy-screen").getByText("Loading…")).toHaveCount(0);
	allowed.add("policy");
	await error.getByRole("button", { name: "Retry" }).click();
	await expect(page.getByTestId("owner-save")).toBeVisible();
	await expect(error).toHaveCount(0);

	await openSettings(page, "observability");
	const obs = page.getByTestId("observability-screen").getByTestId("settings-load-error");
	await expect(obs).toContainText("Could not load the Observability settings");
	allowed.add("observability");
	await obs.getByRole("button", { name: "Retry" }).click();
	await expect(page.getByTestId("observability-intro")).toBeVisible();
	await expect(obs).toHaveCount(0);
});
