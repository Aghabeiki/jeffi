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

test("a rich copy carries the text and the HTML", async () => {
	const write = vi.fn((_items: Array<{ parts: Record<string, Blob> }>) => Promise.resolve());
	vi.stubGlobal("ClipboardItem", class {
		readonly parts: Record<string, Blob>;
		constructor(parts: Record<string, Blob>) {
			this.parts = parts;
		}
	});
	vi.stubGlobal("navigator", { clipboard: { write } });
	expect(await copyText("| a |", "<table></table>")).toBe(true);
	const { parts } = write.mock.calls[0]![0][0]!;
	expect(await parts["text/plain"]!.text()).toBe("| a |");
	expect(await parts["text/html"]!.text()).toBe("<table></table>");
});

test("a rich copy without the Clipboard API (http:// LAN) still carries both", async () => {
	const data: Record<string, string> = {};
	let onCopy: ((e: unknown) => void) | undefined;
	const area = { style: {}, setAttribute: vi.fn(), select: vi.fn(), setSelectionRange: vi.fn(), remove: vi.fn(), addEventListener: (_: string, fn: (e: unknown) => void) => (onCopy = fn) };
	const execCommand = () => {
		onCopy?.({ clipboardData: { setData: (type: string, value: string) => (data[type] = value) }, preventDefault: vi.fn() });
		return true;
	};
	vi.stubGlobal("navigator", {});
	vi.stubGlobal("document", { createElement: () => area, body: { appendChild: vi.fn() }, execCommand });
	expect(await copyText("| a |", "<table></table>")).toBe(true);
	expect(data).toEqual({ "text/plain": "| a |", "text/html": "<table></table>" });
});
