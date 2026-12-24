// Writes every icon file from the drawings in src/assets (Glow) with Playwright's chromium: the web app's
// public/icons, the add-on store's pictures (jeffi/) and both shipped copies of the integration's brand/ folder.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = join(web, "..", "..");
const source = join(web, "src", "assets", "glow.svg");
const svg = readFileSync(source, "utf8").replace("<svg ", '<svg width="100%" height="100%" ');

const icons = join(web, "public", "icons");
const addon = join(root, "jeffi");
const brands = ["deploy/ha-custom-component", "packages/server/skills/jeffi-setup"].map((dir) => join(root, dir, "custom_components", "jeffi", "brand"));

/** The mark at `scale` of a width × height picture, centred; `background` fills it where transparency is not allowed. */
const picture = (width, height, { scale = 1, background = "transparent" } = {}) => ({
	width,
	height,
	html: `<div style="width:${width}px;height:${height}px;background:${background};display:grid;place-items:center"><div style="width:${height * scale}px;height:${height * scale}px">${svg}</div></div>`,
});
const wordmark = {
	width: 250,
	height: 100,
	html: `<div style="width:250px;height:100px;display:flex;align-items:center;justify-content:center;gap:14px;font:700 56px system-ui,sans-serif;color:#2f807c"><div style="width:92px;height:92px">${svg}</div>Jeffi</div>`,
};

const targets = [
	{ file: join(icons, "icon-192.png"), ...picture(192, 192) },
	{ file: join(icons, "icon-512.png"), ...picture(512, 512) },
	{ file: join(icons, "apple-touch-icon.png"), ...picture(180, 180, { scale: 0.8, background: "#1f1e1c" }) },
	// Maskable: full-bleed background, the mark inside the 80% safe zone.
	{ file: join(icons, "icon-maskable-512.png"), ...picture(512, 512, { scale: 0.62, background: "#1f1e1c" }) },
	{ file: join(addon, "icon.png"), ...picture(128, 128) },
	{ file: join(addon, "logo.png"), ...wordmark },
	...brands.flatMap((dir) => [
		{ file: join(dir, "icon.png"), ...picture(256, 256) },
		{ file: join(dir, "icon@2x.png"), ...picture(512, 512) },
	]),
];

copyFileSync(source, join(icons, "icon.svg"));
const browser = await chromium.launch({ args: ["--password-store=basic"] });
const page = await browser.newPage();
for (const t of targets) {
	mkdirSync(dirname(t.file), { recursive: true });
	await page.setViewportSize({ width: t.width, height: t.height });
	await page.setContent(`<html><body style="margin:0;background:transparent">${t.html}</body></html>`);
	await page.screenshot({ path: t.file, omitBackground: true });
	console.log("wrote", t.file);
}
await browser.close();
