/**
 * The app inside Home Assistant's app panel, played by a small page that frames it and speaks the panel's messages
 * (frontend `ha-panel-app.ts`): full screen only once signed in, the Home Assistant button, the address a notification
 * opens (at start and while open), and a phone whose notch and home bar the frame leaves to the app.
 */
import type { FrameLocator, Page } from "@playwright/test";
import { expect, test } from "../lib/fixtures.ts";
import { E2E_ADMIN } from "../lib/daemon.ts";
import { uniq } from "../lib/rig.ts";

const PREFIX = "/app/ab_jeffi";
type Message = { type: string; [key: string]: unknown };

const PANEL = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style>
<iframe id="app" src="/"></iframe>
<script>
const query = new URLSearchParams(location.search);
const app = document.getElementById("app");
let path = query.get("path") ?? "";
let subscribed = false;
window.messages = [];
const send = () => subscribed && app.contentWindow.postMessage({ type: "home-assistant/properties", narrow: innerWidth <= 870,
	route: { prefix: "${PREFIX}", path }, safeAreaInsets: JSON.parse(query.get("insets") ?? "{}") }, "*");
window.visit = (next) => { path = next; send(); };
addEventListener("message", (event) => {
	if (event.source !== app.contentWindow) return;
	window.messages.push(event.data);
	if (event.data.type === "home-assistant/subscribe-properties") { subscribed = true; send(); }
	if (event.data.type === "home-assistant/unsubscribe-properties") subscribed = false;
	if (event.data.type === "home-assistant/navigate") window.visit(event.data.path.slice("${PREFIX}".length));
});
</script>`;

const messages = (page: Page) => page.evaluate(() => (window as unknown as { messages: Message[] }).messages);
const ofType = async (page: Page, type: string) => (await messages(page)).filter((m) => m.type === `home-assistant/${type}`);
const tapNotification = (page: Page, id: string) => page.evaluate((p) => (window as unknown as { visit(path: string): void }).visit(p), `/chat/${id}`);

async function openPanel(page: Page, url: string, query = ""): Promise<FrameLocator> {
	await page.route("**/ha-panel*", (route) => route.fulfill({ contentType: "text/html", body: PANEL }));
	await page.addInitScript(() => localStorage.setItem("jeffi.tour", "done"));
	await page.goto(`${url}/ha-panel${query}`);
	return page.frameLocator("#app");
}

async function signIn(app: FrameLocator): Promise<void> {
	const login = app.getByTestId("login");
	await login.getByLabel("Username").fill(E2E_ADMIN.username);
	await login.getByLabel("Password", { exact: true }).fill(E2E_ADMIN.password);
	await login.getByRole("button", { name: "Log in" }).click();
	await expect(app.locator(".composer-input")).toBeVisible();
}

async function say(app: FrameLocator, text: string): Promise<void> {
	await app.locator(".composer-input").fill(text);
	await app.getByTestId("composer-send").click();
}

test("full screen after sign-in, the Home Assistant button, and a notification's address", async ({ page, daemon }) => {
	const app = await openPanel(page, daemon.url);
	await expect(app.getByTestId("login")).toBeVisible();
	// No way back from here: a full screen left on by an earlier load is given back, once, and none is asked for.
	await expect.poll(() => messages(page)).toEqual([{ type: "home-assistant/unsubscribe-properties" }]);
	await signIn(app);
	await expect.poll(() => ofType(page, "subscribe-properties")).toEqual([{ type: "home-assistant/subscribe-properties", kioskMode: true, handleSafeArea: true }]);

	await app.getByTestId("sidebar-home-assistant").click();
	await expect.poll(() => ofType(page, "toggle-menu")).toHaveLength(1);

	const root = (await app.getByTestId("primary-section").locator("li").getAttribute("data-testid"))!.replace("conv-", "");
	await say(app, `touch rig-prod ${uniq()}`);
	const approval = app.locator(".approval-active");
	await expect(approval).toBeVisible({ timeout: 30_000 });
	await say(app, "/new elsewhere");
	await expect(app.locator(".top-title-text")).toHaveText("elsewhere");

	// While open, and again after going elsewhere: the address was put back in between.
	for (let tap = 1; tap <= 2; tap++) {
		await tapNotification(page, root);
		await expect(approval).toBeVisible();
		await expect.poll(() => ofType(page, "navigate")).toHaveLength(tap);
		await app.getByRole("button", { name: "elsewhere", exact: false }).first().click();
		await expect(app.locator(".top-title-text")).toHaveText("elsewhere");
	}
	expect((await ofType(page, "navigate"))[0]).toEqual({ type: "home-assistant/navigate", path: PREFIX, options: { replace: true } });

	// A chat nobody has: nothing moves, no error.
	await tapNotification(page, "999999");
	await expect.poll(() => ofType(page, "navigate")).toHaveLength(3);
	await expect(app.locator(".top-title-text")).toHaveText("elsewhere");
	await expect(app.locator(".toast")).toHaveCount(0);

	// At start the address wins over the chat opened last.
	await page.goto(`${daemon.url}/ha-panel?path=${encodeURIComponent(`/chat/${root}`)}`);
	await expect(approval).toBeInViewport();
	await expect(approval).not.toBeFocused();
	await expect(app.getByTestId(`conv-${root}`).locator(".conv")).toHaveAttribute("aria-current", "page");
	await expect.poll(() => ofType(page, "navigate")).toHaveLength(1);

	// The switch: unsubscribe first, then subscribe without full screen; the button goes.
	await app.getByTestId("sidebar-settings").click();
	await app.getByTestId("settings-nav-appearance").click();
	const before = (await messages(page)).length;
	await app.getByTestId("ha-full-screen-toggle").uncheck();
	await expect.poll(async () => (await messages(page)).slice(before).map((m) => [m.type, m.kioskMode])).toEqual([
		["home-assistant/unsubscribe-properties", undefined],
		["home-assistant/subscribe-properties", false],
	]);
	await expect(app.getByTestId("sidebar-home-assistant")).toHaveCount(0);
});

/** A chat already open, scrolled away from its waiting approval: a tap brings the card back; one without a card just shows. */
async function tapWhileScrolledUp(page: Page, url: string): Promise<void> {
	const app = await openPanel(page, url);
	await signIn(app);
	const openChat = async () => (await app.getByTestId("primary-section").locator("li").getAttribute("data-testid"))!.replace("conv-", "");
	const root = await openChat();
	await say(app, Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n"));
	await say(app, `touch rig-prod ${uniq()}`);
	const approval = app.locator(".approval-active");
	await expect(approval).toBeInViewport({ timeout: 30_000 });
	await expect(async () => {
		// The wheel releases the list from its bottom, as a finger or mouse would.
		await app.locator(".transcript .scroller").evaluate((list) => {
			list.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
			list.scrollTo(0, 0);
		});
		await expect(approval).not.toBeInViewport({ timeout: 500 });
	}).toPass();
	await tapNotification(page, root);
	await expect(approval).toBeInViewport();

	await say(app, "/new quiet");
	await expect(app.locator(".top-title-text")).toHaveText("quiet");
	await tapNotification(page, root);
	await expect(approval).toBeInViewport();
	await approval.getByRole("option", { name: /No/ }).first().click();
	await approval.getByLabel("Note for the agent").press("Enter");
	await expect(approval).toHaveCount(0);
	await tapNotification(page, root);
	await expect.poll(() => ofType(page, "navigate")).toHaveLength(3);
	await expect(app.getByRole("dialog")).toHaveCount(0);
	await expect(app.locator(".toast")).toHaveCount(0);
}

/** The socket is down at the tap (the phone slept), the person types, then it comes back: the typing is left alone. */
async function typeThroughReconnect(page: Page, url: string): Promise<void> {
	let down = false;
	let cut = () => {};
	await page.routeWebSocket(/\/ws$/, (ws) => {
		if (down) return void ws.close();
		const server = ws.connectToServer();
		cut = () => (void server.close(), void ws.close());
	});
	const app = await openPanel(page, url);
	await signIn(app);
	const root = (await app.getByTestId("primary-section").locator("li").getAttribute("data-testid"))!.replace("conv-", "");
	await say(app, `touch rig-prod ${uniq()}`);
	const approval = app.locator(".approval-active");
	await expect(approval).toBeVisible({ timeout: 30_000 });

	down = true;
	cut();
	await expect(app.locator(".conn-banner")).toBeVisible();
	await tapNotification(page, root);
	await expect.poll(() => ofType(page, "navigate")).toHaveLength(1);
	await expect(approval).toBeFocused();
	const input = app.locator(".composer-input");
	await input.click();
	await input.pressSequentially("half a thought");
	down = false;
	await expect(app.locator(".conn-banner")).toHaveCount(0, { timeout: 30_000 });
	await expect(approval).toBeInViewport();
	// Long enough for a late jump to the card to have happened (it takes a few frames).
	await page.waitForTimeout(500);
	await expect(input).toBeFocused();
	await expect(input).toHaveValue("half a thought");
	await input.press("Enter");
	await expect(input).toHaveValue("");
	await expect(app.getByText("half a thought")).toBeVisible();
	await expect(approval).toBeVisible();
}

/** The app starts at a notification's address, on a long chat: it opens at its bottom, and the card keeps its hands off. */
async function freshStartAtAddress(page: Page, url: string): Promise<void> {
	const app = await openPanel(page, url);
	await signIn(app);
	const root = (await app.getByTestId("primary-section").locator("li").getAttribute("data-testid"))!.replace("conv-", "");
	await say(app, Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n"));
	await say(app, `touch rig-prod ${uniq()}`);
	const approval = app.locator(".approval-active");
	await expect(approval).toBeInViewport({ timeout: 30_000 });
	await page.goto(`${url}/ha-panel?path=${encodeURIComponent(`/chat/${root}`)}`);
	await expect.poll(() => ofType(page, "navigate")).toHaveLength(1);
	await expect(approval).toBeInViewport();
	await expect(approval).not.toBeFocused();
}

test("a tap shows the approval of a chat that is open and scrolled up", async ({ page, daemon }) => {
	await tapWhileScrolledUp(page, daemon.url);
});

test("a fresh start at a notification's address shows the approval without taking the focus", async ({ page, daemon }) => {
	await freshStartAtAddress(page, daemon.url);
});

test("a reconnect after a tap leaves the typing alone", async ({ page, daemon }) => {
	await typeThroughReconnect(page, daemon.url);
});

test.describe("phone", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("a tap shows the approval of a chat that is open and scrolled up", async ({ page, daemon }) => {
		await tapWhileScrolledUp(page, daemon.url);
	});

	test("a fresh start at a notification's address shows the approval without taking the focus", async ({ page, daemon }) => {
		await freshStartAtAddress(page, daemon.url);
	});

	test("nothing to tap under the notch or the home bar; the menu closes before Home Assistant's opens", async ({ page, daemon }) => {
		const insets = { top: "47px", right: "0px", bottom: "34px", left: "0px" };
		const app = await openPanel(page, daemon.url, `?insets=${encodeURIComponent(JSON.stringify(insets))}`);
		await signIn(app);
		await expect(app.locator("html")).toHaveAttribute("style", /--safe-top: 47px/);
		// What a finger would hit inside the two bands (scrolled-away content is not hit).
		const covered = () =>
			app.locator("body").evaluate(() => {
				const hit = new Set<string>();
				for (let x = 4; x < window.innerWidth; x += 8) {
					for (const y of [4, 20, 34, 45, window.innerHeight - 32, window.innerHeight - 18, window.innerHeight - 4]) {
						const control = document.elementFromPoint(x, y)?.closest("button, a, input, textarea, select, label");
						if (control) hit.add(control.outerHTML.slice(0, 120));
					}
				}
				return [...hit];
			});
		expect(await covered()).toEqual([]);

		await app.getByRole("button", { name: "Show sidebar" }).click();
		const button = app.getByTestId("sidebar-home-assistant");
		await expect(button).toBeInViewport({ ratio: 1 });
		await expect.poll(covered).toEqual([]);
		await button.click();
		await expect.poll(() => ofType(page, "toggle-menu")).toHaveLength(1);
		await expect(app.getByRole("button", { name: "Show sidebar" })).toHaveAttribute("aria-expanded", "false");
	});
});
