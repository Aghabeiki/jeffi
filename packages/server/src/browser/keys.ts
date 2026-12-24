/** Key names and combos (`Control+a`, `Enter`) as CDP `Input.dispatchKeyEvent` parameters. */

const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
	Enter: { code: "Enter", keyCode: 13, text: "\r" },
	Tab: { code: "Tab", keyCode: 9 },
	Escape: { code: "Escape", keyCode: 27 },
	Backspace: { code: "Backspace", keyCode: 8 },
	Delete: { code: "Delete", keyCode: 46 },
	ArrowUp: { code: "ArrowUp", keyCode: 38 },
	ArrowDown: { code: "ArrowDown", keyCode: 40 },
	ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
	ArrowRight: { code: "ArrowRight", keyCode: 39 },
	Home: { code: "Home", keyCode: 36 },
	End: { code: "End", keyCode: 35 },
	PageUp: { code: "PageUp", keyCode: 33 },
	PageDown: { code: "PageDown", keyCode: 34 },
	Space: { code: "Space", keyCode: 32, text: " " },
	" ": { code: "Space", keyCode: 32, text: " " },
};
const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8 };

/** The key event of a combo, or the reason it is not one. */
export function parseKeyCombo(combo: string): { modifiers: number; event: Record<string, unknown> } | string {
	const parts = combo.split("+").map((p) => p.trim()).filter(Boolean);
	const keyName = parts.pop() ?? "";
	let modifiers = 0;
	for (const m of parts) {
		const bit = MODIFIERS[m];
		if (bit === undefined) return `unknown modifier ${m} (use Control, Alt, Shift, Meta)`;
		modifiers |= bit;
	}
	const known = KEYS[keyName];
	if (known !== undefined) return { modifiers, event: { key: keyName === " " ? " " : keyName === "Space" ? " " : keyName, code: known.code, windowsVirtualKeyCode: known.keyCode, ...(known.text && modifiers === 0 ? { text: known.text } : {}) } };
	if ([...keyName].length === 1) {
		const upper = keyName.toUpperCase();
		return { modifiers, event: { key: keyName, code: /[a-z]/i.test(keyName) ? `Key${upper}` : undefined, windowsVirtualKeyCode: upper.charCodeAt(0), ...(modifiers === 0 || modifiers === 8 ? { text: keyName } : {}) } };
	}
	return `unknown key ${keyName} (use Enter, Tab, Escape, Backspace, ArrowDown, ..., or one character)`;
}
