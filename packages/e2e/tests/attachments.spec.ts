/**
 * Attached files in a real browser against a real server with the scripted model: pick, paste and drop, the chips, a photo
 * shrunk by the browser, what the sent message shows, a reload, and the phone width.
 */
import type { Locator, Page } from "@playwright/test";
import { png } from "../../server/test/attachment-helpers.ts";
import { expect, test } from "../lib/fixtures.ts";

const photo = { name: "photo.png", mimeType: "image/png", buffer: png(3000, 2000) };
const notes = { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("shopping: oat milk\n") };
const pdf = { name: "bill.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7\n") };

const chips = (app: Page) => app.getByRole("list", { name: "Files to send" }).getByRole("listitem");
const sent = (app: Page) => app.getByRole("list", { name: "Attached files" });
const answers = (app: Page) => app.locator(".row-assistant .said");

async function tapTarget(target: Locator) {
	const box = (await target.boundingBox())!;
	expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
}

async function newChat(app: Page) {
	const toggle = app.getByRole("button", { name: "Show sidebar" });
	if ((await app.locator("aside.sidebar.open").count()) === 0 && (await toggle.isVisible())) await toggle.click();
	await app.locator("aside.sidebar").getByRole("button", { name: "New chat" }).click();
	await expect(app.locator(".transcript-empty")).toBeVisible();
}

/** Hand files to the page as a paste or a drop does. */
async function transfer(app: Page, kind: "paste" | "drop", name: string, body: string) {
	await app.locator(".composer-input").evaluate(
		(input, [how, fileName, content]) => {
			const data = new DataTransfer();
			data.items.add(new File([content!], fileName!, { type: "text/plain" }));
			if (how === "paste") input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
			else input.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
		},
		[kind, name, body] as const,
	);
}

test("pick files, send them, see them again after a reload, and rewind to them", async ({ app }) => {
	await newChat(app);
	await app.getByTestId("composer-file").setInputFiles([photo, notes, pdf]);
	await expect(chips(app)).toHaveCount(3);
	await expect(chips(app).filter({ hasText: "bill.pdf" })).toContainText("not supported yet");
	// Nothing is left behind without a word: the refused file has to go first.
	await app.locator(".composer-input").fill("what is on these?");
	await expect(app.getByTestId("composer-send")).toBeDisabled();
	await app.getByRole("button", { name: "Remove bill.pdf" }).click();
	await expect(app.getByTestId("composer-send")).toBeEnabled();
	await app.getByTestId("composer-send").click();
	await expect(chips(app)).toHaveCount(0);
	await expect(answers(app)).toHaveCount(1, { timeout: 30_000 });

	const picture = sent(app).getByRole("img", { name: "photo.png" });
	await expect.poll(() => picture.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight])).toEqual([1568, 1045]);
	const href = (await sent(app).getByRole("link", { name: /notes.txt/ }).getAttribute("href"))!;
	expect(await (await app.request.get(new URL(href, app.url()).href)).text()).toBe("shopping: oat milk\n");
	await app.reload();
	await expect(sent(app).getByRole("img", { name: "photo.png" })).toBeVisible();

	await app.getByTestId("rewind").click();
	await app.getByTestId("rewind-confirm").click();
	await expect(app.locator(".composer-input")).toHaveValue("what is on these?");
	await expect(chips(app)).toHaveCount(2);
	await app.getByTestId("composer-send").click();
	await expect(sent(app).getByRole("img", { name: "photo.png" })).toBeVisible();
});

test("a sent picture fills the window, never past its own size, and closes every way", async ({ app }) => {
	const code: string[] = [];
	app.on("request", (request) => code.push(request.url()));
	await newChat(app);
	await app.getByTestId("composer-file").setInputFiles([photo, { name: "small.png", mimeType: "image/png", buffer: png(30, 20) }]);
	await expect(app.getByTestId("composer-send")).toBeEnabled();
	await app.getByTestId("composer-send").click();

	const open = sent(app).getByRole("button", { name: "Open picture photo.png" });
	const dialog = app.getByRole("dialog", { name: "photo.png" });
	const full = dialog.getByRole("img", { name: "photo.png" });
	await open.click();
	await expect.poll(() => full.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(1568);
	// 1568 by 1045 in a 1440 by 900 window under the 53px title bar: as high as the frame, in its shape.
	const frame = (await dialog.locator(".view-frame").boundingBox())!;
	expect(frame).toMatchObject({ width: 1440, height: 847 });
	const box = (await full.boundingBox())!;
	expect(box.height).toBeCloseTo(847, 0);
	expect(box.width / box.height).toBeCloseTo(1568 / 1045, 2);
	const [download] = await Promise.all([app.waitForEvent("download"), dialog.getByRole("link", { name: "Save photo.png" }).click()]);
	expect(download.suggestedFilename()).toBe("photo.png");

	// A click on the picture or the title leaves it open.
	await full.click();
	await dialog.locator(".view-title").click();
	await expect(dialog).toBeVisible();
	for (const close of [
		() => app.mouse.click(10, 450),
		() => app.keyboard.press("Escape"),
		() => app.goBack(),
		() => dialog.getByRole("button", { name: "Close" }).click(),
	]) {
		if ((await dialog.count()) === 0) await open.click();
		await expect(dialog).toBeVisible();
		await close();
		await expect(dialog).toHaveCount(0);
		await expect(open).toBeFocused();
	}

	await sent(app).getByRole("button", { name: "Open picture small.png" }).click();
	const small = app.getByRole("dialog").getByRole("img", { name: "small.png" });
	await expect.poll(async () => await small.boundingBox()).toMatchObject({ width: 30, height: 20 });
	await app.keyboard.press("Escape");

	// A chat with photos does not load the drawing code and its checks.
	expect(code.filter((url) => url.includes("/assets/Drawing-"))).toEqual([]);
});

test("paste and drop on a desktop; only files, no text, can be sent", async ({ app }) => {
	await newChat(app);
	await transfer(app, "paste", "pasted.log", "line");
	await transfer(app, "drop", "dropped.csv", "a,b");
	await expect(chips(app)).toHaveText([/pasted\.log.*4 B/, /dropped\.csv.*3 B/]);
	await app.getByTestId("composer-send").click();
	await expect(sent(app).getByRole("link")).toHaveCount(2);
});

test("what must not reach the message, what holds it back and what stays possible", async ({ app }) => {
	await newChat(app);
	const input = app.locator(".composer-input");
	const picker = app.getByTestId("composer-file");

	// Copied text that brings a picture of itself along is text.
	await input.evaluate((el) => {
		const data = new DataTransfer();
		data.setData("text/plain", "copied words");
		data.items.add(new File(["x"], "copy.txt", { type: "text/plain" }));
		el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
	});

	// A drop on a dialog is the dialog's.
	await input.fill("/help");
	await input.press("Enter");
	await app.getByRole("dialog").evaluate((dialog) => {
		const data = new DataTransfer();
		data.items.add(new File(["x"], "dialog.txt", { type: "text/plain" }));
		dialog.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
	});
	await app.keyboard.press("Escape");
	await expect(chips(app)).toHaveCount(0);

	// A file held over the Applets page is refused there: not left unseen in the chat, not opened instead of the app.
	await app.getByTestId("sidebar-applets").click();
	const refused = await app.locator(".applet-pane").evaluate((pane) => {
		const data = new DataTransfer();
		data.items.add(new File(["x"], "applet.txt", { type: "text/plain" }));
		const over = new DragEvent("dragover", { dataTransfer: data, bubbles: true, cancelable: true });
		pane.dispatchEvent(over);
		pane.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
		return over.defaultPrevented;
	});
	expect(refused).toBe(true);
	await newChat(app);
	await expect(chips(app)).toHaveCount(0);

	// Five files at most.
	await picker.setInputFiles(Array.from({ length: 6 }, (_, i) => ({ ...notes, name: `${i}.txt` })));
	await expect(chips(app)).toHaveCount(5);
	await expect(app.locator(".toasts")).toContainText("at most 5 files");
	for (let i = 4; i >= 0; i--) await app.getByRole("button", { name: `Remove ${i}.txt` }).click();
	await expect(input).toBeFocused();

	// While a file uploads the message waits, but a command does not; a file removed meanwhile is taken back from the server.
	let release = () => {};
	const gate = new Promise<void>((done) => (release = done));
	await app.route("**/api/attachments?*", async (route) => {
		await gate;
		await route.continue();
	});
	await picker.setInputFiles([notes]);
	await input.fill("wait for it");
	await expect(app.getByTestId("composer-send")).toBeDisabled();
	await input.fill("/help ");
	await expect(app.getByTestId("composer-send")).toBeEnabled();
	await input.press("Enter");
	await expect(app.getByRole("dialog")).toBeVisible();
	await app.keyboard.press("Escape");
	const discarded = app.waitForRequest((r) => r.method() === "DELETE" && r.url().includes("/api/attachments/"));
	await app.getByRole("button", { name: "Remove notes.txt" }).click();
	release();
	await discarded;
	await app.unroute("**/api/attachments?*");

	// A file the server no longer holds: the send says so, and Discard gives the typed text back.
	const uploading = app.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/api/attachments?"));
	await picker.setInputFiles([notes]);
	const { id } = (await (await uploading).json()) as { id: string };
	await app.evaluate((file) => fetch(`api/attachments/${file}`, { method: "DELETE" }), id);
	await input.fill("words I do not want to type twice");
	await app.getByTestId("composer-send").click();
	await expect(app.locator(".outgoing-error")).toContainText("attach the file again");
	await app.getByRole("button", { name: "Discard" }).click();
	await expect(input).toHaveValue("words I do not want to type twice");
});

test.describe("on a phone", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("the buttons are large enough to tap and nothing runs off the screen", async ({ app }) => {
		await newChat(app);
		await tapTarget(app.getByTestId("composer-attach"));
		await app.getByTestId("composer-file").setInputFiles([photo, { ...notes, name: "a-very-long-file-name-that-would-not-fit-on-any-phone-screen.txt" }]);
		await expect(chips(app)).toHaveCount(2);
		await tapTarget(app.getByRole("button", { name: "Remove photo.png" }));
		await expect(app.getByTestId("composer-send")).toBeEnabled();
		await app.getByTestId("composer-send").click();
		await expect(sent(app).getByRole("img", { name: "photo.png" })).toBeVisible();
		await tapTarget(sent(app).getByRole("link"));
		await sent(app).getByRole("button", { name: "Open picture photo.png" }).click();
		const dialog = app.getByRole("dialog", { name: "photo.png" });
		await tapTarget(dialog.getByRole("link", { name: "Save photo.png" }));
		await tapTarget(dialog.getByRole("button", { name: "Close" }));
		expect((await dialog.getByRole("img").boundingBox())!.width).toBeCloseTo(390, 0);
		await dialog.getByRole("button", { name: "Close" }).tap();
		expect(await app.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	});

	test("with the keyboard open, five files leave the input on screen", async ({ app }) => {
		await newChat(app);
		await app.getByTestId("composer-file").setInputFiles(Array.from({ length: 5 }, (_, i) => ({ ...notes, name: `a-rather-long-name-of-file-number-${i}.txt` })));
		await expect(chips(app)).toHaveCount(5);
		// What the keyboard leaves of an 844 px phone.
		await app.setViewportSize({ width: 390, height: 480 });
		await expect(app.locator(".composer-input")).toBeInViewport({ ratio: 1 });
		await expect(app.getByTestId("composer-send")).toBeInViewport({ ratio: 1 });
		// The files that do not show are a scroll away.
		await app.getByRole("button", { name: "Remove a-rather-long-name-of-file-number-4.txt" }).click();
		await expect(chips(app)).toHaveCount(4);
	});
});
