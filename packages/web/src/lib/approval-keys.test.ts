import { describe, expect, it } from "vitest";
import { approvalKeyAction, type KeyContext } from "./approval-keys.ts";

/** A card with focus on the page (nothing typed), three choices, the first selected. */
const page: KeyContext = { live: true, taken: false, inside: false, nothingFocused: true, emptyComposer: false, textField: false, radio: false, box: false, option: false, noting: false, nums: [1, 2, 3], selected: 0 };
const inCard: KeyContext = { ...page, inside: true, nothingFocused: false };

describe("approval card keys", () => {
	it("digits pick the choice with that number (2 is absent without a standing approval), enter picks the selection, esc denies", () => {
		expect(approvalKeyAction("1", page)).toEqual({ kind: "pick", index: 0 });
		expect(approvalKeyAction("3", page)).toEqual({ kind: "pick", index: 2 });
		expect(approvalKeyAction("3", { ...page, nums: [1, 3] })).toEqual({ kind: "pick", index: 1 });
		expect(approvalKeyAction("2", { ...page, nums: [1, 3] })).toBeUndefined();
		expect(approvalKeyAction("Enter", { ...inCard, box: true, selected: 2 })).toEqual({ kind: "pick", index: 2 });
		expect(approvalKeyAction("Enter", page)).toBeUndefined(); // not with nothing focused: enter may be a click elsewhere
		expect(approvalKeyAction("Escape", page)).toEqual({ kind: "deny" });
	});

	it("never after the card expired, while it sends, or when another handler took the key", () => {
		for (const key of ["1", "Escape", "ArrowDown", "Enter"]) {
			expect(approvalKeyAction(key, { ...inCard, box: true, live: false }), key).toBeUndefined();
			expect(approvalKeyAction(key, { ...inCard, box: true, taken: true }), key).toBeUndefined();
		}
	});

	it("arrows move inside the card, except on a radio, which keeps them", () => {
		expect(approvalKeyAction("ArrowDown", inCard)).toEqual({ kind: "move", delta: 1 });
		expect(approvalKeyAction("ArrowUp", inCard)).toEqual({ kind: "move", delta: -1 });
		expect(approvalKeyAction("ArrowDown", { ...inCard, radio: true })).toBeUndefined();
		expect(approvalKeyAction("ArrowDown", page)).toBeUndefined();
		expect(approvalKeyAction("Enter", { ...inCard, radio: true, selected: 1 })).toEqual({ kind: "pick", index: 1 });
	});

	it("leaves typing alone: a field of the card, the composer (esc only when it is empty), another page element", () => {
		expect(approvalKeyAction("2", { ...inCard, textField: true })).toBeUndefined();
		expect(approvalKeyAction("Escape", { ...inCard, textField: true })).toBeUndefined();
		const composer = { ...page, nothingFocused: false, textField: true };
		expect(approvalKeyAction("1", { ...composer, emptyComposer: true })).toBeUndefined();
		expect(approvalKeyAction("Escape", { ...composer, emptyComposer: true })).toEqual({ kind: "deny" });
		expect(approvalKeyAction("Escape", composer)).toBeUndefined();
		expect(approvalKeyAction("1", { ...page, nothingFocused: false })).toBeUndefined();
	});

	it("while the deny note is open only esc counts, and it closes the note", () => {
		const noting = { ...inCard, noting: true, textField: true };
		expect(approvalKeyAction("Escape", noting)).toEqual({ kind: "end-note" });
		for (const key of ["1", "3", "Enter", "ArrowDown"]) expect(approvalKeyAction(key, noting), key).toBeUndefined();
	});

	it("enter on a focused choice button picks the highlighted choice, not the button's own", () => {
		expect(approvalKeyAction("Enter", { ...inCard, option: true, selected: 2 })).toEqual({ kind: "pick", index: 2 });
		expect(approvalKeyAction(" ", { ...inCard, option: true, selected: 2 })).toEqual({ kind: "pick", index: 2 });
		expect(approvalKeyAction(" ", inCard)).toBeUndefined(); // space elsewhere in the card stays the browser's
		expect(approvalKeyAction("ArrowDown", { ...inCard, option: true })).toEqual({ kind: "move", delta: 1 });
	});

	it("a toggle is never a decision: the caller marks it taken", () => {
		for (const key of ["1", "Escape", "ArrowDown", "Enter"]) expect(approvalKeyAction(key, { ...inCard, option: false, taken: true }), key).toBeUndefined();
	});
});
