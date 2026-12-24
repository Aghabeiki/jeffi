import { afterEach, expect, test, vi } from "vitest";
import { copyText, readClipboardText } from "./clipboard.ts";

afterEach(() => vi.unstubAllGlobals());

test("reading answers an empty string when the Clipboard API is missing (http:// LAN) so the paste box opens", async () => {
	vi.stubGlobal("navigator", {});
	expect(await readClipboardText()).toBe("");
});

test("reading answers an empty string when the browser refuses", async () => {
	vi.stubGlobal("navigator", { clipboard: { readText: () => Promise.reject(new Error("denied")) } });
	expect(await readClipboardText()).toBe("");
});

test("reading returns what is on the clipboard", async () => {
	vi.stubGlobal("navigator", { clipboard: { readText: () => Promise.resolve("code-123") } });
	expect(await readClipboardText()).toBe("code-123");
});

test("copy uses the Clipboard API when it works", async () => {
	const writeText = vi.fn(() => Promise.resolve());
	vi.stubGlobal("navigator", { clipboard: { writeText } });
	expect(await copyText("secret")).toBe(true);
	expect(writeText).toHaveBeenCalledWith("secret");
});

test("copy falls back to a hidden textarea and execCommand when the API is missing or refuses", async () => {
	const area = { value: "", style: {} as Record<string, string>, setAttribute: vi.fn(), select: vi.fn(), setSelectionRange: vi.fn(), remove: vi.fn() };
	const execCommand = vi.fn(() => true);
	vi.stubGlobal("document", { createElement: () => area, body: { appendChild: vi.fn() }, execCommand });
	for (const nav of [{}, { clipboard: { writeText: () => Promise.reject(new Error("denied")) } }]) {
		vi.stubGlobal("navigator", nav);
		expect(await copyText("one-time-secret")).toBe(true);
		expect(area.value).toBe("one-time-secret");
	}
	expect(execCommand).toHaveBeenCalledWith("copy");
	expect(area.remove).toHaveBeenCalledTimes(2);
});
