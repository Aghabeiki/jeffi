/**
 * A chat that cannot render stays contained: the panel replaces the chat, the sidebar and composer keep working,
 * "Copy details" gives the evidence, and "Reload this chat" fetches the chat again and brings it back.
 *
 * The crash is real: the page's WebSocket is routed so that assistant items arrive without their text (a payload
 * the renderer cannot take), until the test lets the next snapshot through intact.
 */
import { SESSION_COOKIE } from "../lib/daemon.ts";
import { assistant, expect, send, test } from "../lib/fixtures.ts";

test("a chat that throws while rendering shows a panel, keeps the app usable, and Reload brings it back", async ({ page, daemon }) => {
	let corrupt = false;
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.routeWebSocket(/\/ws$/, (ws) => {
		const upstream = ws.connectToServer();
		ws.onMessage((m) => upstream.send(m));
		upstream.onMessage((m) => {
			if (!corrupt || typeof m !== "string") return ws.send(m);
			const frame = JSON.parse(m) as { items?: { type: string; text?: string }[] };
			for (const item of frame.items ?? []) if (item.type === "assistant") delete item.text;
			ws.send(JSON.stringify(frame));
		});
	});
	await page.context().addCookies([{ name: SESSION_COOKIE, value: daemon.session!, url: daemon.url, httpOnly: true, sameSite: "Strict" }]);
	await page.addInitScript(() => localStorage.setItem("jeffi.tour", "done"));
	await page.goto(daemon.url);
	await expect(page.locator(".composer-input")).toBeVisible();
	await expect(page.locator(".transcript-loading")).toHaveCount(0);

	corrupt = true;
	await send(page, "investigate rig-lab");
	const panel = page.getByTestId("crash-panel");
	await expect(panel).toContainText("Something went wrong showing this chat.");
	// The rest of the app is alive: the composer takes input and the sidebar answers.
	await page.locator(".composer-input").fill("still here");
	await expect(page.locator(".composer-input")).toHaveValue("still here");
	await expect(page.locator(".sidebar")).toBeVisible();

	await panel.getByRole("button", { name: "Copy details" }).click();
	await expect(panel.getByRole("button", { name: "Copied" })).toBeVisible();
	const details = await page.evaluate(() => navigator.clipboard.readText());
	expect(details).toContain("chat view crash details");
	expect(details).toContain("Component stack");
	expect(details).toContain("Last 60 transitions");
	expect(details).not.toContain("investigate rig-lab");

	corrupt = false;
	await panel.getByRole("button", { name: "Reload this chat" }).click();
	await expect(panel).toHaveCount(0);
	await expect(assistant(page, "Investigated")).toBeVisible();
});
