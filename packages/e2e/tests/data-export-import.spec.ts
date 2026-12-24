/**
 * Settings → Account → All your data, at desktop and phone size, against two real servers: the export of one in use is
 * imported into a second, empty one with the export code; the second restarts and has the chat, the host and the account.
 * A wrong code is refused and keeps the focus in the code field; an install in use offers no import.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, E2E_ADMIN, SESSION_COOKIE } from "../lib/daemon.ts";
import { assistant, expect, send, test } from "../lib/fixtures.ts";
import { closeSettings, openSettings } from "../lib/settings.ts";

const FRESH = { username: "fresh", password: "another-password-123456" };
const QUESTION = "a question that moves";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** The admin of the empty install (not the one in the file), as the Create admin and login screens make it. */
async function adminSession(url: string): Promise<string> {
	const post = (path: string) => fetch(`${url}/api/auth/${path}`, { method: "POST", headers: { "content-type": "application/json", origin: url }, body: JSON.stringify(FRESH) });
	expect((await post("setup")).ok).toBe(true);
	const cookie = (await post("login")).headers.get("set-cookie") ?? "";
	return cookie.split(";")[0]!.slice(`${SESSION_COOKIE}=`.length);
}

const SIZES = [
	{ size: "desktop", use: { viewport: { width: 1440, height: 900 } } },
	{ size: "phone", use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
];

for (const { size, use } of SIZES) {
	test.describe(size, () => {
		test.use(use);

		test("export from one Jeffi, import into an empty one, sign in and find the chat and the host", async ({ app, browser }) => {
			// ---- The install in use: a chat, the rig hosts, and no import.
			await send(app, QUESTION);
			await expect(assistant(app, `You said: “${QUESTION}”`)).toBeVisible({ timeout: 30_000 });
			const account = await openSettings(app, "account");
			await expect(account.getByTestId("data-import-not-empty")).toBeVisible();
			await expect(account.getByTestId("data-import-file")).toHaveCount(0);

			await account.getByTestId("data-export-make").click();
			const code = (await account.getByTestId("data-export-code").innerText()).trim();
			const [download] = await Promise.all([app.waitForEvent("download"), account.getByTestId("data-export-download").click()]);
			const work = mkdtempSync(join(tmpdir(), "jeffi-data-"));
			const other = new Daemon({ hosts: [], trust: [], noAdmin: true });
			const context = await browser.newContext(use);
			try {
				const file = join(work, "jeffi-data");
				await download.saveAs(file);
				await closeSettings(app);

				// ---- A second, empty server with its own admin: the empty chat offers the import.
				await other.start();
				await context.addCookies([{ name: SESSION_COOKIE, value: await adminSession(other.url), url: other.url, httpOnly: true, sameSite: "Strict" }]);
				await context.addInitScript(() => localStorage.setItem("jeffi.tour", "done"));
				const page = await context.newPage();
				await page.goto(other.url);
				await page.getByTestId("data-import-link").click();
				const form = page.getByTestId("data-import");
				await form.getByTestId("data-import-file").setInputFiles(file);
				const field = form.getByTestId("data-import-code");
				await field.fill("A".repeat(43));
				await field.press("Enter");
				await expect(form.getByTestId("data-import-error")).toContainText("The code is wrong");
				await expect(field).toBeFocused();
				expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), "page overflows horizontally").toBeLessThanOrEqual(0);

				const first = other.pid!;
				await field.fill(code);
				await field.press("Enter");
				await expect(form.getByTestId("data-import-done")).toContainText("Jeffi restarts now");
				// The server ends by itself; nothing restarts a bare process, so the test does.
				await expect.poll(() => alive(first), { timeout: 30_000 }).toBe(false);
				await other.start();

				// ---- The session of before is gone; the account from the file signs in.
				await page.reload();
				const login = page.getByTestId("login");
				await login.getByLabel("Username", { exact: true }).fill(E2E_ADMIN.username);
				await login.getByLabel("Password", { exact: true }).fill(E2E_ADMIN.password);
				await login.getByRole("button", { name: "Log in" }).click();
				await expect(assistant(page, `You said: “${QUESTION}”`)).toBeVisible({ timeout: 30_000 });
				await expect(await openSettings(page, "hosts")).toContainText("rig-lab");
			} finally {
				await context.close();
				await other.dispose();
				rmSync(work, { recursive: true, force: true });
			}
		});
	});
}
