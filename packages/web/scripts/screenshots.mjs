// Screenshots of the main UI states against the mock agent.
// Usage: start `npm run dev -w @jeffi/web` (or pass BASE_URL), then `node scripts/screenshots.mjs [filter]`.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const BASE = process.env.BASE_URL ?? "http://localhost:5173";
const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "screenshots");
const filter = process.argv[2];
mkdirSync(OUT, { recursive: true });

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

const states = [
	{ name: "idle", url: "/?mock", wait: ".row-assistant" },
	{ name: "streaming", url: "/?mock&scenario=investigate&freeze=streaming-bash", wait: ".tool-running .out-line", settle: 600 },
	{
		name: "tool-expanded",
		url: "/?mock&scenario=investigate&speed=0.15",
		wait: "text=I'd cancel it",
		settle: 400,
		act: async (page) => {
			const more = page.locator("button.out-more", { hasText: "+" }).last();
			await more.click();
			await page.waitForTimeout(250);
			await more.scrollIntoViewIfNeeded();
			await page.locator(".tool-head").last().scrollIntoViewIfNeeded();
		},
	},
	{ name: "diff", url: "/?mock&scenario=edit&speed=0.15", wait: "text=without dropping connections", settle: 500 },
	{ name: "failing", url: "/?mock&scenario=fail&speed=0.15", wait: "text=Want me to open that change", settle: 500 },
	{ name: "approval", url: "/?mock&scenario=approve&speed=0.2", wait: ".approval-active", settle: 600 },
	{
		name: "approval-deny-note",
		url: "/?mock&scenario=approve&speed=0.2",
		wait: ".approval-active",
		act: async (page) => {
			await page.keyboard.press("3");
			await page.waitForTimeout(150);
			await page.keyboard.type("leave it, it finishes in 10 min");
		},
	},
	{ name: "queued", url: "/?mock&scenario=queue&freeze=queue", wait: ".queued", settle: 600 },
	{ name: "retry", url: "/?mock&scenario=retry&freeze=retry-2", wait: '[data-testid="statusline-retry"]', settle: 400 },
	{ name: "run-failed", url: "/?mock&scenario=retry&speed=0.05", wait: ".row-failure", settle: 400 },
	{
		name: "side-panel",
		url: "/?mock",
		wait: ".row-assistant",
		act: async (page, vp) => {
			if (vp.width < 1100) await page.click(".menu-btn");
			await page.waitForTimeout(300);
			await page.locator(".host", { hasText: "new-box" }).getByRole("button", { name: /Scan host key/ }).click();
			await page.waitForSelector(".fingerprint");
			await page.locator(".fingerprint").scrollIntoViewIfNeeded();
		},
	},
	{
		name: "slash",
		url: "/?mock",
		wait: ".row-assistant",
		act: async (page) => {
			await page.click(".composer-input");
			await page.keyboard.type("/");
			await page.waitForTimeout(150);
		},
	},
	{ name: "disconnected", url: "/?mock&down", wait: ".conn-banner", settle: 1500 },
	{
		name: "reconnecting",
		url: "/?mock",
		wait: ".row-assistant",
		act: async (page) => {
			await page.click(".composer-input");
			await page.keyboard.type("disconnect");
			// The Send button, not Enter: on the phone (coarse pointer) Enter types a newline.
			await page.click('[data-testid="composer-send"]');
			await page.waitForSelector(".conn-reconnecting");
			await page.waitForTimeout(700);
		},
	},
	{ name: "long", url: "/?mock&seed=long", wait: ".row-tool", settle: 600 },
	{ name: "markdown", url: "/?mock&scenario=markdown&speed=0.1", wait: "text=nested", settle: 900 },
	{ name: "login", url: "/", wait: ".auth-card" },
	// Settings → Models (components/settings/).
	{ name: "models", url: "/?mock&settings=models", wait: "[data-testid=role-main]", settle: 400 },
	{ name: "models-picker", url: "/?mock&settings=models&pick=main", wait: "[data-testid=model-picker]", settle: 300 },
	{
		name: "models-endpoint",
		url: "/?mock&settings=models&endpoint=lab-gpu",
		wait: "[data-testid=custom-pins]",
		settle: 300,
		act: async (page) => {
			await page.locator("[data-testid=custom-endpoint-editor]").scrollIntoViewIfNeeded();
		},
	},
	{
		name: "models-endpoint-new",
		url: "/?mock&settings=models&endpoint=new",
		wait: "[data-testid=custom-endpoint-editor]",
		settle: 300,
		act: async (page) => {
			await page.fill("[data-testid=custom-name-input]", "Ollama box");
			await page.fill("[data-testid=custom-baseurl-input]", "http://192.168.1.52:11434/v1");
			await page.selectOption("[data-testid=custom-auth-mode]", "keyless");
			await page.click("[data-testid=custom-save]");
			await page.waitForSelector("[data-testid=custom-error]");
			await page.locator("[data-testid=custom-endpoint-editor]").scrollIntoViewIfNeeded();
		},
	},
];

const browser = await chromium.launch();
for (const [label, viewport] of [
	["desktop", DESKTOP],
	["phone", PHONE],
]) {
	for (const s of states) {
		if (filter && !s.name.includes(filter)) continue;
		const ctx = await browser.newContext({ viewport, deviceScaleFactor: label === "phone" ? 2 : 1, hasTouch: label === "phone", isMobile: label === "phone" });
		const page = await ctx.newPage();
		page.on("pageerror", (e) => console.error(`[${s.name}/${label}] pageerror:`, e.message));
		page.on("console", (m) => m.type() === "error" && console.error(`[${s.name}/${label}] console:`, m.text()));
		try {
			await page.goto(BASE + s.url);
			await page.waitForSelector(s.wait, { timeout: 30_000 });
			if (s.act) await s.act(page, viewport);
			await page.waitForTimeout(s.settle ?? 300);
			await page.screenshot({ path: join(OUT, `${s.name}-${label}.png`) });
			console.log("ok", s.name, label);
		} catch (e) {
			console.error("FAIL", s.name, label, e.message);
			await page.screenshot({ path: join(OUT, `${s.name}-${label}-FAILED.png`) }).catch(() => {});
		}
		await ctx.close();
	}
}
await browser.close();
