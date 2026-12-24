import { describe, expect, it, test, vi } from "vitest";
import { consumeKey, FOCUSABLE, isChoiceInput, keyConsumed, isTextField, nextTabIndex, overlayOpen, tabTarget } from "./focus.ts";

test("the focus trap reaches selects and textareas and skips disabled controls", () => {
	for (const sel of ["select:not([disabled])", "textarea:not([disabled])", "button:not([disabled])", "input:not([disabled])"]) expect(FOCUSABLE).toContain(sel);
});

test("tab keys wrap and Home/End jump; other keys do nothing", () => {
	expect(nextTabIndex("ArrowRight", 2, 3)).toBe(0);
	expect(nextTabIndex("ArrowLeft", 0, 3)).toBe(2);
	expect(nextTabIndex("ArrowDown", 0, 3)).toBe(1);
	expect(nextTabIndex("Home", 2, 3)).toBe(0);
	expect(nextTabIndex("End", 0, 3)).toBe(2);
	expect(nextTabIndex("a", 0, 3)).toBeUndefined();
	expect(nextTabIndex("ArrowRight", 0, 0)).toBeUndefined();
});

test("radios and checkboxes are choices, not text fields; other inputs and textareas are", () => {
	const input = (type: string) => ({ tagName: "INPUT", type }) as unknown as Element;
	expect(isChoiceInput(input("radio"))).toBe(true);
	expect(isChoiceInput(input("checkbox"))).toBe(true);
	expect(isChoiceInput(input("text"))).toBe(false);
	expect(isTextField(input("radio"))).toBe(false);
	expect(isTextField(input("checkbox"))).toBe(false);
	expect(isTextField(input("button"))).toBe(false);
	expect(isTextField(input("text"))).toBe(true);
	expect(isTextField(input("password"))).toBe(true);
	expect(isTextField({ tagName: "TEXTAREA" } as unknown as Element)).toBe(true);
	expect(isTextField(null)).toBe(false);
});

test("an overlay consumes Escape so the approval card behind it ignores it; an unconsumed Escape still reaches the card", () => {
	const key = () => {
		const e = { defaultPrevented: false, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
		e.preventDefault.mockImplementation(() => {
			e.defaultPrevented = true;
		});
		return e;
	};
	const open = key();
	consumeKey(open as unknown as KeyboardEvent);
	expect(open.stopImmediatePropagation).toHaveBeenCalledTimes(1);
	expect(keyConsumed(open)).toBe(true);
	expect(keyConsumed(key())).toBe(false);
});

test("overlayOpen: any dialog, menu, drawer backdrop or full-screen live view counts; nothing open does not", () => {
	const doc = (match: string | null, fullscreen: Element | null = null) => ({
		fullscreenElement: fullscreen,
		querySelector: (sel: string) => (match !== null && sel.includes(match) ? ({} as Element) : null),
	});
	expect(overlayOpen(doc(null))).toBe(false);
	for (const m of ['[role="dialog"]', '[role="menu"]', ".backdrop", ".live-overlay", ".live-full"]) expect(overlayOpen(doc(m)), m).toBe(true);
	expect(overlayOpen(doc(null, {} as Element))).toBe(true);
});

test("overlayOpen skips anything inside an inert (closed) drawer", () => {
	let asked = "";
	overlayOpen({ fullscreenElement: null, querySelector: (sel: string) => ((asked = sel), null) });
	expect(asked).toContain(":not([inert] *)");
});

describe("tabTarget (the focus trap of every modal)", () => {
	const [a, b, c] = ["a", "b", "c"];
	const box = { contains: (n: unknown) => [a, b, c, "box"].includes(n as string) };
	it("wraps at both ends, pulls stray focus in, and lets the browser move inside", () => {
		expect(tabTarget([a, b, c], c, box, false)).toBe(a);
		expect(tabTarget([a, b, c], a, box, true)).toBe(c);
		expect(tabTarget([a, b, c], b, box, false)).toBeUndefined();
		expect(tabTarget([a, b, c], b, box, true)).toBeUndefined();
		expect(tabTarget([a, b, c], "outside", box, false)).toBe(a);
		expect(tabTarget([a, b, c], "outside", box, true)).toBe(c);
	});
	it("Shift+Tab from the dialog itself wraps to the last control; with nothing to land on the key is swallowed", () => {
		const dialog = { contains: () => true };
		expect(tabTarget([a, b, c], dialog, dialog, true)).toBe(c);
		expect(tabTarget([], a, box, false)).toBeNull();
	});
});
