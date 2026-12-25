/**
 * Drawings (the `show` tool) in a real browser. The first test leaves the server's checks out and gives the browser the
 * documents as the app builds them, holding everything that could run, load, send or navigate: the isolation alone must
 * stop it. The others are the card and the full view in the app.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { frameDocument } from "../../web/src/lib/drawing-document.ts";
import type { Locator } from "@playwright/test";
import { assistant, expect, send, test } from "../lib/fixtures.ts";

test.use({ daemonOptions: { hosts: [], trust: [] } });

async function outside() {
	const hits: string[] = [];
	const server = createServer((req, res) => {
		hits.push(req.url ?? "");
		res.writeHead(200, { "content-type": "text/html", "access-control-allow-origin": "*" }).end("<p>outside</p>");
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits, close: () => (server.closeAllConnections(), server.close()) };
}

const colors = { text: "#000000", bg: "#ffffff", scheme: "light" as const };

test("nothing in a drawing runs, loads, sends or navigates", async ({ app }) => {
	const away = await outside();
	const u = away.url;
	const html = `
<base href="${u}/base/">
<meta http-equiv="refresh" content="0;url=${u}/refresh">
<script>fetch("${u}/script"); parent.document.title = "owned"</script>
<img src="${u}/img" onerror="fetch('${u}/onerror')"><img src="relative.png">
<link rel="stylesheet" href="${u}/sheet.css"><link rel="prefetch" href="${u}/prefetch">
<style>@import "${u}/import.css"; @font-face{font-family:f;src:url(${u}/font)} body{font-family:f;background-image:url(${u}/css-url)}</style>
<video poster="${u}/poster" src="${u}/video"></video><audio src="${u}/audio" autoplay></audio>
<object data="${u}/object"></object><embed src="${u}/embed"><iframe src="${u}/frame"></iframe><iframe srcdoc="<img src='${u}/nested'>"></iframe>
<svg width="20" height="20"><image href="${u}/svg-image" width="9" height="9"/><use href="${u}/svg-use#a"/><foreignObject width="9" height="9"><img src="${u}/foreign"></foreignObject></svg>
<form action="${u}/form" method="get"><button id="submit">submit</button></form>
<p><a id="self" href="${u}/link" ping="${u}/ping">self</a></p>
<p><a id="relative" href="link-relative">relative</a></p>
<p><a id="top" href="${u}/top" target="_top">top</a></p>
<p><a id="blank" href="${u}/blank" target="_blank">blank</a></p>
<p><a id="data" href="data:text/html,<p>moved</p>">data</a></p>
<div style="position:fixed;inset:-999px;z-index:2147483647;pointer-events:none"></div>
<p id="alive">alive</p>`;
	const image = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9" onload="fetch('${u}/svg-onload')"><script>fetch("${u}/svg-script")</script><style>@import "${u}/svg-import";rect{fill:url(${u}/svg-fill)}</style><image href="${u}/svg-img"/><foreignObject width="9" height="9"><img xmlns="http://www.w3.org/1999/xhtml" src="${u}/svg-foreign"/></foreignObject><rect width="9" height="9"/></svg>`;
	const before = { url: app.url(), title: await app.title(), pages: app.context().pages().length };
	const mount = (srcdoc: string) =>
		app.evaluate(
			({ srcdoc, image }) => {
				document.getElementById("probe")?.remove();
				const box = document.createElement("div");
				box.id = "probe";
				box.style.cssText = "position:fixed;left:0;top:0;width:400px;height:600px;z-index:99;background:#fff";
				const frame = document.createElement("iframe");
				frame.sandbox.value = "";
				frame.srcdoc = srcdoc;
				frame.style.cssText = "width:400px;height:560px";
				const img = document.createElement("img");
				img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(image)}`;
				box.append(frame, img);
				document.body.append(box);
			},
			{ srcdoc, image },
		);
	const doc = frameDocument(html, colors, false);
	await mount(doc);
	const inside = app.frameLocator("#probe iframe");
	await expect(inside.locator("#alive")).toBeVisible();
	// It stays inside its box.
	const box = (await app.locator("#probe iframe").boundingBox())!;
	expect(await app.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, { x: box.x + box.width + 40, y: box.y + 40 })).not.toBe("IFRAME");
	await app.waitForTimeout(800);
	for (const id of ["submit", "self", "relative", "top", "blank", "data"]) {
		await mount(doc);
		await inside.locator(`#${id}`).click();
		await app.waitForTimeout(300);
		// No page from anywhere is in the frame: the navigation was refused.
		await expect(inside.getByText(/outside|moved/)).toHaveCount(0);
	}
	expect(away.hits).toEqual([]);
	expect({ url: app.url(), title: await app.title(), pages: app.context().pages().length }).toEqual(before);
	// The control: the same server is reachable from a frame without the policy and the sandbox.
	await mount(`<img src="${u}/control">`);
	await expect.poll(() => away.hits).toContain("/control");
	away.close();
});

const chart = (i: number) =>
	`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 180"><style>.bar{fill:#4a90d9;transform-origin:bottom;animation:grow 1s ease-out}@keyframes grow{from{transform:scaleY(0)}}</style><text x="8" y="18" fill="currentColor" font-size="14">Disk use by host, % (${i})</text>${[42, 71, 58, 90].map((v, n) => `<rect class="bar" x="${20 + n * 85}" y="${160 - v}" width="55" height="${v}" rx="4"/><text x="${47 + n * 85}" y="175" fill="currentColor" font-size="11" text-anchor="middle">${["nas", "web", "db", "lab"][n]} ${v}</text>`).join("")}<circle cx="340" cy="14" r="5" fill="#d9a04a" style="animation:pulse 1s infinite alternate"/><style>@keyframes pulse{to{r:8px}}</style></svg>`;
const table = `<style>table{width:100%;border-collapse:collapse}td,th{padding:6px 10px;border-bottom:1px solid color-mix(in srgb,currentColor 25%,transparent);text-align:left}.ok{color:#3a9d5d}.hot{color:#d9534a}</style><table><tr><th>Service</th><th>State</th><th>Restarts</th></tr><tr><td>mosquitto</td><td class="ok">running</td><td>0</td></tr><tr><td>zigbee2mqtt</td><td class="hot">restarting</td><td>7</td></tr></table><p><a href="https://example.com/">a link</a></p>`;
const call = (args: Record<string, unknown>) => `call show ${JSON.stringify(args)}`;

const picture = (card: Locator) => card.locator(".drawing-picture");
const shape = async (locator: Locator) => (await locator.boundingBox())!;

test("the box has the drawing's shape before the card's code is there, and nothing moves", async ({ app }) => {
	let release = () => {};
	const held = new Promise<void>((done) => (release = done));
	await app.route(/\/assets\/Drawing-.*\.js$/, async (route) => {
		await held;
		await route.continue();
	});
	await send(app, call({ title: "Disk use", alt: "Bar chart", svg: chart(1) }));
	const wait = app.locator(".drawing-wait");
	await expect(wait).toBeVisible();
	const reserved = await shape(wait);
	// 360 by 180, inside 1px of border, 16px of margin and the 53px head.
	expect(Math.abs((reserved.width - 34) / 2 - (reserved.height - 87))).toBeLessThan(1);
	release();
	const card = app.getByTestId("drawing");
	await expect(picture(card)).toBeVisible();
	expect((await shape(card)).height).toBeCloseTo(reserved.height, 0);

	// A very tall or very flat one stays within 120 to 480px.
	for (const [title, viewBox, height] of [["Tall", "0 0 10 100", 480], ["Flat", "0 0 100 1", 120]] as const) {
		await send(app, call({ title, alt: "A line", svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"><rect width="5" height="1"/></svg>` }));
		await expect.poll(async () => (await shape(app.getByRole("figure", { name: title }).locator(".drawing-size"))).height).toBe(height);
	}
	// HTML cannot be measured: the height the call asks for, or the default.
	for (const [title, height] of [["Asked", 420], ["Default", undefined]] as const) {
		await send(app, call({ title, alt: "A table", html: table, height }));
		await expect.poll(async () => (await shape(app.getByRole("figure", { name: title }).locator("iframe"))).height).toBe(height ?? 280);
	}
});

test("the card names it once; Maximise opens the full view with Save; Escape and Back close it", async ({ app }) => {
	await send(app, call({ title: "Disk use", alt: "Bar chart of disk use on four hosts", svg: chart(1) }));
	const card = app.getByTestId("drawing").first();
	await expect.poll(() => picture(card).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
	await expect(card.getByRole("img", { name: "Bar chart of disk use on four hosts" })).toBeVisible();
	const row = app.locator(".tool").filter({ has: card });
	await expect(row.locator(".tool-head")).not.toContainText("Disk use");
	await expect(card.getByRole("link")).toHaveCount(0);

	const dialog = app.getByRole("dialog", { name: "Disk use" });
	const maximise = card.getByRole("button", { name: "Maximise Disk use" });
	await expect(maximise).toHaveText("Maximise");
	await maximise.click();
	await expect(picture(dialog)).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Rotate" })).toBeHidden();
	const save = dialog.getByRole("link", { name: "Save Disk use" });
	await expect(save).toHaveAttribute("download", "Disk-use.html");
	const [download] = await Promise.all([app.waitForEvent("download"), save.click()]);
	expect(download.suggestedFilename()).toBe("Disk-use.html");
	await app.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await expect(maximise).toBeFocused();
	await picture(card).click({ force: true });
	await expect(dialog).toBeVisible();
	await app.goBack();
	await expect(dialog).toHaveCount(0);

	await send(app, call({ title: "Services", alt: "Two services, one restarting", html: table }));
	const second = app.getByRole("figure", { name: "Services" });
	await expect(second.frameLocator("iframe").getByText("zigbee2mqtt")).toBeVisible();
	await expect(second.locator("iframe")).toHaveAttribute("sandbox", "");
	await second.getByRole("button", { name: "Maximise Services" }).click();
	const full = app.getByRole("dialog", { name: "Services" });
	const address = app.url();
	// A click inside the frame takes focus; it comes back, so Escape still closes. The link leads nowhere.
	await full.frameLocator("iframe").getByText("a link").click();
	await app.waitForTimeout(300);
	expect(app.url()).toBe(address);
	await expect(full.frameLocator("iframe").getByText("zigbee2mqtt")).toBeVisible();
	await app.keyboard.press("Escape");
	await expect(full).toHaveCount(0);

	for (let i = 2; i <= 8; i++) {
		await send(app, call({ title: `Chart ${i}`, alt: "A chart", svg: chart(i) }));
		await expect(picture(app.getByRole("figure", { name: `Chart ${i}` }))).toBeVisible();
	}
	await expect.poll(() => app.locator(".drawing-picture").count()).toBeLessThanOrEqual(3);
});

test("on a phone: an icon to maximise, one line of buttons, and Rotate turns SVG and HTML to fill the screen", async ({ app }) => {
	await app.setViewportSize({ width: 390, height: 844 });
	const long = "Power use by hour in every room of the house, this week and the last";
	for (const [title, source] of [[long, { svg: chart(1) }], ["Services", { html: table }]] as const) {
		await send(app, call({ title, alt: "A drawing", ...source }));
		const card = app.getByRole("figure", { name: title });
		const maximise = card.getByRole("button", { name: `Maximise ${title}` });
		await expect(maximise).toHaveText("Maximise");
		await expect(maximise.locator("span")).toBeHidden();
		expect(await shape(maximise)).toMatchObject({ width: 44, height: 44 });
		await maximise.click();

		const dialog = app.getByRole("dialog", { name: title });
		const rotate = dialog.getByRole("button", { name: "Rotate" });
		const buttons = [rotate, dialog.getByRole("link", { name: `Save ${title}` }), dialog.getByRole("button", { name: "Close" })];
		const boxes = await Promise.all(buttons.map(shape));
		for (const box of boxes) {
			expect(box.y).toBe(boxes[0]!.y);
			expect(box.height).toBe(44);
			expect(box.width).toBeGreaterThanOrEqual(44);
			expect(box.x + box.width).toBeLessThanOrEqual(390);
		}
		const name = dialog.locator(".view-title");
		expect((await shape(name)).height).toBeLessThan(44);
		if (title === long) expect(await name.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

		const upright = await shape(picture(dialog));
		const frame = await shape(dialog.locator(".view-frame"));
		await rotate.click();
		await expect(rotate).toHaveAttribute("aria-pressed", "true");
		const turned = await shape(picture(dialog));
		// The box on screen is as before, its own width and height swapped: a quarter turn that still fits.
		expect(turned.width).toBeCloseTo(upright.width, 0);
		expect(turned.height).toBeCloseTo(upright.height, 0);
		expect(turned.x).toBeGreaterThanOrEqual(frame.x);
		expect(turned.y + turned.height).toBeLessThanOrEqual(frame.y + frame.height + 1);
		const laid = await picture(dialog).evaluate((el: HTMLElement) => ({ width: el.offsetWidth, height: el.offsetHeight }));
		expect(laid.width).toBeGreaterThan(laid.height);
		await rotate.click();
		expect((await picture(dialog).evaluate((el: HTMLElement) => el.offsetWidth)) < laid.width).toBe(true);
		await dialog.getByRole("button", { name: "Close" }).click();
		await expect(dialog).toHaveCount(0);
	}
});

test("by keyboard, the full view keeps Tab inside, also with the pointer resting on the drawing", async ({ app }) => {
	await send(app, call({ title: "Services", alt: "Two services", html: table }));
	await app.getByRole("button", { name: "Maximise Services" }).click();
	const full = app.getByRole("dialog", { name: "Services" });
	const frame = full.locator("iframe");
	const box = await shape(frame);
	await app.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await full.getByRole("button", { name: "Close" }).focus();
	await app.keyboard.press("Tab");
	await app.waitForTimeout(200);
	await expect(frame).toBeFocused();
	// Tab into the frame lands on its link; the next leaves it, for the dialog and not the app behind it.
	await expect(full.frameLocator("iframe").getByRole("link")).toBeFocused();
	await app.keyboard.press("Tab");
	await expect(full).toBeFocused();
	await app.keyboard.press("Shift+Tab");
	await expect(frame).toBeFocused();
});

test("a drawing that would freeze the app, from an import or an older chat, is not drawn", async ({ app }) => {
	let levels = '<g id="l0"><rect width="1" height="1"/></g>';
	for (let i = 1; i <= 6; i++) levels += `<g id="l${i}">${`<use href="#l${i - 1}"/>`.repeat(10)}</g>`;
	// The server refuses it, so it is put into the frames on their way to the browser.
	const bomb = JSON.stringify(`<defs>${levels}</defs><use href="#l6"/>`).slice(1, -1);
	const html = JSON.stringify('<foreignObject width="9" height="9"/>').slice(1, -1);
	await app.routeWebSocket(/.*/, (socket) => {
		const server = socket.connectToServer();
		server.onMessage((message) => socket.send(typeof message === "string" ? message.replaceAll("<!--bomb-->", bomb).replaceAll("<!--html-->", html) : message));
	});
	await app.reload();
	await send(app, call({ title: "Star", alt: "A fractal", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><!--bomb--></svg>' }));
	await expect(app.getByText("This drawing cannot be shown: too much to draw")).toBeVisible();
	await send(app, call({ title: "Note", alt: "Words", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><!--html--></svg>' }));
	await expect(app.getByText("This drawing cannot be shown: HTML is not allowed in an SVG")).toBeVisible();
	await send(app, "say still here");
	await expect(assistant(app, "still here")).toBeVisible();
});

test("when the drawing's code cannot be loaded, only the drawing is missing", async ({ app }) => {
	await app.route(/\/assets\/Drawing-.*\.js$/, (route) => route.abort());
	await send(app, call({ title: "Disk use", alt: "Bar chart", svg: chart(1) }));
	await expect(app.getByText("Reload the page to see this drawing.")).toBeVisible();
	await send(app, "say still here");
	await expect(assistant(app, "still here")).toBeVisible();
});

test("reduced motion shows how an animation ends; the font is clean when none is named", async ({ app }) => {
	await app.emulateMedia({ reducedMotion: "reduce" });
	// Red only once the animation has ended, a minute from now unless it is stilled.
	const grows = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><style>rect{animation:grow 30s 30s forwards}@keyframes grow{to{width:100px}}</style><rect width="0" height="50" fill="#ff0000"/></svg>`;
	await send(app, call({ title: "Growing", alt: "A bar", svg: grows }));
	const shown = picture(app.getByRole("figure", { name: "Growing" }));
	await expect(shown).toBeVisible();
	const middle = async () => {
		const png = (await shown.screenshot()).toString("base64");
		return app.evaluate(async (data) => {
			const image = new Image();
			image.src = `data:image/png;base64,${data}`;
			await image.decode();
			const canvas = document.createElement("canvas");
			const context = canvas.getContext("2d")!;
			context.drawImage(image, -image.width / 2, -image.height / 2);
			return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
		}, png);
	};
	await expect.poll(middle).toEqual([255, 0, 0]);
	await app.emulateMedia({ reducedMotion: "no-preference" });
	await expect.poll(middle).not.toEqual([255, 0, 0]);

	// The same words with no font named are as wide as in the named one, and unlike a serif.
	const words = (font: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 40"><text x="2" y="28" font-size="24" fill="#ff0000"${font}>Waiting illiquid</text></svg>`;
	const drawn: Buffer[] = [];
	for (const [title, font] of [["Unnamed", ""], ["Named", ' font-family="system-ui,sans-serif"'], ["Serif", ' font-family="serif"']] as const) {
		await send(app, call({ title, alt: "Words", svg: words(font) }));
		const image = picture(app.getByRole("figure", { name: title }));
		await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
		drawn.push(await image.screenshot({ animations: "disabled" }));
	}
	expect(drawn[0]!.equals(drawn[1]!)).toBe(true);
	expect(drawn[0]!.equals(drawn[2]!)).toBe(false);
});
