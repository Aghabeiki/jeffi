/**
 * Login: the first visitor creates the one admin account, then logs in; the session is an HttpOnly cookie that survives
 * a restart; the WebSocket and the browser-tool files need it; `reset-admin --clear` starts over at "Create admin".
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import WebSocket from "ws";
import { E2E_ADMIN, REPO, SESSION_COOKIE, WsClient } from "../lib/daemon.ts";
import { expect, test } from "../lib/fixtures.ts";
import { openSettings } from "../lib/settings.ts";

test.describe("first visit", () => {
	test.use({ daemonOptions: { noAdmin: true }, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("no account yet: Create admin, then the login screen, then the app; the session is an HttpOnly cookie", async ({ page, daemon }) => {
		await page.addInitScript(() => localStorage.setItem("jeffi.tour", "done"));
		await page.goto(daemon.url);
		const form = page.getByTestId("create-admin");
		await expect(form).toBeVisible();
		await form.getByLabel("Username").fill("root-admin");
		await form.getByLabel(/^Password/).fill("short");
		await form.getByLabel("Repeat the password").fill("short");
		await expect(form.getByText("At least 8 characters.")).toBeVisible();
		await expect(form.getByRole("button", { name: "Create admin" })).toBeDisabled();
		await form.getByLabel(/^Password/).fill("correct horse battery");
		await form.getByLabel("Repeat the password").fill("correct horse batterx");
		await expect(form.getByText("The two passwords differ.")).toBeVisible();
		await form.getByLabel("Repeat the password").fill("correct horse battery");
		await page.screenshot({ path: join(REPO, "packages", "e2e", "screens", "create-admin-phone.png") });
		await form.getByRole("button", { name: "Create admin" }).click();

		const login = page.getByTestId("login");
		await expect(login).toBeVisible();
		await expect(login.getByRole("status")).toContainText("root-admin");
		await expect(login.getByLabel("Username")).toHaveValue("root-admin");
		await login.getByLabel("Password", { exact: true }).fill("correct horse battery");
		await page.screenshot({ path: join(REPO, "packages", "e2e", "screens", "login-phone.png") });
		await login.getByRole("button", { name: "Log in" }).click();
		await expect(page.locator(".composer-input")).toBeVisible();

		const cookies = await page.context().cookies(daemon.url);
		const session = cookies.find((c) => c.name === SESSION_COOKIE);
		expect(session).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/" });
		expect(await page.evaluate(() => document.cookie)).not.toContain(SESSION_COOKIE);
		expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(session!.value);
		// Nothing left to set up: a second visitor gets the login screen, not Create admin.
		const other = await page.context().browser()!.newPage();
		await other.goto(daemon.url);
		await expect(other.getByTestId("login")).toBeVisible();
		await other.close();
	});
});

test("login, wrong password, Settings → Account, sign out", async ({ page, daemon }) => {
	await page.addInitScript(() => localStorage.setItem("jeffi.tour", "done"));
	await page.goto(daemon.url);
	const login = page.getByTestId("login");
	await expect(login).toBeVisible();
	await login.getByLabel("Username", { exact: true }).fill(E2E_ADMIN.username);
	await login.getByLabel("Password", { exact: true }).fill("not-the-password");
	await login.getByRole("button", { name: "Log in" }).click();
	await expect(login.getByRole("alert")).toHaveText("wrong username or password");
	await expect(login.getByLabel("Password", { exact: true })).toHaveValue("");
	await login.getByLabel("Password", { exact: true }).fill(E2E_ADMIN.password);
	await login.getByRole("button", { name: "Log in" }).click();
	await expect(page.locator(".composer-input")).toBeVisible();
	await expect(page.locator(".conn-banner")).toHaveCount(0);

	await openSettings(page, "account");
	const screen = page.getByTestId("account-screen");
	await expect(screen.getByTestId("account-username")).toHaveText(E2E_ADMIN.username);
	// The daemon fixture's own session plus this one.
	await expect(screen.getByTestId("account-sessions")).toHaveText("2 sessions");
	await screen.getByTestId("account-logout").click();
	await expect(page.getByTestId("login")).toBeVisible();
	await expect(page.getByTestId("login").getByRole("status")).toHaveText("Signed out.");
	await page.reload();
	await expect(page.getByTestId("login")).toBeVisible();
	expect((await page.context().cookies(daemon.url)).find((c) => c.name === SESSION_COOKIE)).toBeUndefined();
});

test("change password from Settings → Account; sign out other sessions closes their sockets", async ({ app, daemon }) => {
	// Another browser: its own session and socket.
	const loggedIn = await fetch(`${daemon.url}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(E2E_ADMIN) });
	const otherCookie = (loggedIn.headers.get("set-cookie") ?? "").split(";")[0]!;
	const ws = await WsClient.connect(daemon.url, otherCookie);
	const closed = new Promise<number>((resolve) => ws.socket.once("close", (code) => resolve(code)));
	await openSettings(app, "account");
	const screen = app.getByTestId("account-screen");
	const form = screen.getByTestId("account-password-form");
	await form.getByLabel("Current", { exact: true }).fill("wrong-current-password");
	await form.getByLabel("New", { exact: true }).fill("a-brand-new-password");
	await form.getByLabel("Repeat", { exact: true }).fill("a-brand-new-password");
	await form.getByRole("button", { name: "Change password" }).click();
	await expect(screen.getByRole("alert")).toHaveText("the current password is wrong");
	await form.getByLabel("Current", { exact: true }).fill(E2E_ADMIN.password);
	await form.getByRole("button", { name: "Change password" }).click();
	await expect(screen.getByText("Password changed.")).toBeVisible();
	// The change signed out every other session (the other browser's): its socket closes within a heartbeat.
	expect(await closed).toBe(4401);
	await expect(app.locator(".composer-input")).toBeVisible();
	const login = (password: string) => fetch(`${daemon.url}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: E2E_ADMIN.username, password }) });
	expect((await login(E2E_ADMIN.password)).status).toBe(401);
	expect((await login("a-brand-new-password")).status).toBe(200);
	await app.setViewportSize({ width: 390, height: 844 });
	await app.screenshot({ path: join(REPO, "packages", "e2e", "screens", "account-phone.png") });
	await screen.getByTestId("account-logout-others").click();
	await expect(screen.getByRole("status").filter({ hasText: /Signed out 1 other session/ })).toBeVisible();
});

test("the session survives a restart", async ({ app, daemon }) => {
	await daemon.stop();
	await daemon.start();
	await app.reload();
	await expect(app.locator(".composer-input")).toBeVisible();
	await expect(app.getByTestId("login")).toHaveCount(0);
	await expect(app.locator(".conn-banner")).toHaveCount(0);
});

/** Open /ws with these headers; resolves with the HTTP status of a refused upgrade, or the close code of an accepted one. */
function tryWs(url: string, headers: Record<string, string>, origin?: string): Promise<{ status?: number; close?: number }> {
	return new Promise((resolve) => {
		const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws`, { headers, ...(origin ? { origin } : {}) });
		socket.once("unexpected-response", (_req, res) => {
			resolve({ status: res.statusCode });
			socket.terminate();
		});
		socket.once("close", (code) => resolve({ close: code }));
		socket.once("error", () => undefined);
	});
}

test("the WebSocket needs the session cookie and Jeffi's own Origin; browser files need the cookie", async ({ daemon }) => {
	// A page on another origin, even with the admin's cookie (a browser would send it on a cross-site socket): refused.
	expect(await tryWs(daemon.url, { cookie: daemon.cookie }, "https://evil.example")).toEqual({ status: 403 });
	expect(await tryWs(daemon.url, { cookie: daemon.cookie })).toEqual({ status: 403 });
	// Own origin without a session, or with a made-up one: closed as unauthorized (the UI shows the login screen).
	expect(await tryWs(daemon.url, {}, daemon.url)).toEqual({ close: 4401 });
	expect(await tryWs(daemon.url, { cookie: `${SESSION_COOKIE}=made-up-session-id` }, daemon.url)).toEqual({ close: 4401 });
	const ws = await daemon.ws();
	ws.close();

	// Screenshots and downloads: the cookie, never a query token.
	const file = `${daemon.url}/api/browser/1/shots/none.jpg`;
	expect((await fetch(file)).status).toBe(401);
	expect((await fetch(file, { headers: { cookie: daemon.cookie } })).status).toBe(404);
	expect((await fetch(`${daemon.url}/api/health`)).status).toBe(200);
});

test("reset-admin --clear: every session ends and the next visit shows Create admin", async ({ app, daemon }) => {
	const out = execFileSync(process.execPath, ["packages/server/src/main.ts", "reset-admin", "--clear"], { cwd: REPO, env: { ...process.env, AGENT_DATA: daemon.dataDir }, encoding: "utf8" });
	expect(out).toContain("deleted");
	// The open page's socket is closed within a heartbeat; the page asks again and finds no account.
	await expect(app.getByTestId("create-admin")).toBeVisible({ timeout: 45_000 });
	expect((await fetch(`${daemon.url}/api/auth/state`, { headers: { cookie: daemon.cookie } }).then((r) => r.json())) as unknown).toEqual({ needsSetup: true, haAuthAvailable: false, ingress: false });
});
