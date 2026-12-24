/**
 * The browser live view's phone keyboard without the DOM or noVNC (live-view.test.ts covers it): X11 keysyms as RFB sends
 * them, the IME-safe sentinel text diff, and sticky modifiers.
 */

export const KEYSYM = {
	BackSpace: 0xff08,
	Tab: 0xff09,
	Return: 0xff0d,
	Escape: 0xff1b,
	Delete: 0xffff,
	Home: 0xff50,
	Left: 0xff51,
	Up: 0xff52,
	Right: 0xff53,
	Down: 0xff54,
	PageUp: 0xff55,
	PageDown: 0xff56,
	End: 0xff57,
	Control_L: 0xffe3,
	Alt_L: 0xffe9,
	Shift_L: 0xffe1,
	Super_L: 0xffeb,
	F1: 0xffbe, // F1..F12 are consecutive
} as const;
export const fKey = (n: number): number => KEYSYM.F1 + n - 1;

/** The keysym of one character: Latin-1 as is, anything else as a Unicode keysym (0x01000000 + code point). */
export function keysymFor(ch: string): number {
	if (ch === "\n" || ch === "\r") return KEYSYM.Return;
	if (ch === "\t") return KEYSYM.Tab;
	const cp = ch.codePointAt(0) ?? 0;
	return cp < 0x100 ? cp : 0x01000000 + cp;
}

/** Physical/soft key names we forward from keydown (Android soft keyboards send "Unidentified" instead,
 * which the text diff handles). */
export const KEYDOWN_MAP: Record<string, number> = {
	Backspace: KEYSYM.BackSpace,
	Enter: KEYSYM.Return,
	Tab: KEYSYM.Tab,
	Escape: KEYSYM.Escape,
	ArrowLeft: KEYSYM.Left,
	ArrowRight: KEYSYM.Right,
	ArrowUp: KEYSYM.Up,
	ArrowDown: KEYSYM.Down,
	Delete: KEYSYM.Delete,
	Home: KEYSYM.Home,
	End: KEYSYM.End,
	PageUp: KEYSYM.PageUp,
	PageDown: KEYSYM.PageDown,
};

/** The hidden text field always holds this, so Android's backspace has something to delete (an empty
 * field makes it send nothing). Two chars so a double-delete before we reset still registers. */
export const SENTINEL = "\u200b\u200b";

/** What the user did to the field: `back` backspaces, then type `text` (caret assumed at the end). */
export function diffInput(prev: string, next: string): { back: number; text: string } {
	let p = 0;
	const max = Math.min(prev.length, next.length);
	while (p < max && prev[p] === next[p]) p++;
	return { back: prev.length - p, text: next.slice(p).replace(/\u200b/g, "") };
}

export type ModName = "ctrl" | "alt" | "super" | "shift";
export const MOD_KEYSYM: Record<ModName, number> = { ctrl: KEYSYM.Control_L, alt: KEYSYM.Alt_L, super: KEYSYM.Super_L, shift: KEYSYM.Shift_L };
export type ModState = "off" | "once" | "lock";
export type Mods = Record<ModName, ModState> & { at: Partial<Record<ModName, number>> };
export const NO_MODS: Mods = { ctrl: "off", alt: "off", super: "off", shift: "off", at: {} };
export const LOCK_MS = 350;

/** Modifier key tap: off -> once (next key only); a quick second tap -> locked; tap again -> off. */
export function tapMod(m: Mods, k: ModName, t: number): Mods {
	const cur = m[k];
	const next: ModState = cur === "off" ? "once" : cur === "once" && t - (m.at[k] ?? -Infinity) < LOCK_MS ? "lock" : "off";
	return { ...m, [k]: next, at: { ...m.at, [k]: t } };
}
/** The modifiers to hold for the next key, and the state after it (one-shot ones released). */
export function consumeMods(m: Mods): { held: ModName[]; after: Mods } {
	const names: ModName[] = ["ctrl", "alt", "super", "shift"];
	const held = names.filter((k) => m[k] !== "off");
	const after = { ...m, at: { ...m.at } } as Mods;
	for (const k of names) if (after[k] === "once") after[k] = "off";
	return { held, after };
}

export interface BarKey {
	label: string;
	title: string;
	keysym: number;
}

/** The phone key bar: keys a phone keyboard lacks. */
export const KEYBAR: BarKey[] = [
	{ label: "Esc", title: "Escape", keysym: KEYSYM.Escape },
	{ label: "Tab", title: "Tab", keysym: KEYSYM.Tab },
	{ label: "↑", title: "Arrow up", keysym: KEYSYM.Up },
	{ label: "↓", title: "Arrow down", keysym: KEYSYM.Down },
	{ label: "←", title: "Arrow left", keysym: KEYSYM.Left },
	{ label: "→", title: "Arrow right", keysym: KEYSYM.Right },
	{ label: "⌫", title: "Backspace", keysym: KEYSYM.BackSpace },
	{ label: "Del", title: "Delete", keysym: KEYSYM.Delete },
	{ label: "Enter", title: "Enter", keysym: KEYSYM.Return },
	{ label: "PgUp", title: "Page up", keysym: KEYSYM.PageUp },
	{ label: "PgDn", title: "Page down", keysym: KEYSYM.PageDown },
	{ label: "Home", title: "Home", keysym: KEYSYM.Home },
	{ label: "End", title: "End", keysym: KEYSYM.End },
];
/** Second key-bar page: combos (modifier keysyms + key) and F-keys. */
export const COMBOS: [string, number[]][] = [
	["Ctrl+C", [KEYSYM.Control_L, 0x63]],
	["Ctrl+V", [KEYSYM.Control_L, 0x76]],
	["Ctrl+X", [KEYSYM.Control_L, 0x78]],
	["Ctrl+Z", [KEYSYM.Control_L, 0x7a]],
	["Ctrl+A", [KEYSYM.Control_L, 0x61]],
	["Ctrl+L", [KEYSYM.Control_L, 0x6c]],
	["Ctrl+F", [KEYSYM.Control_L, 0x66]],
	["Alt+Tab", [KEYSYM.Alt_L, KEYSYM.Tab]],
	["Alt+F4", [KEYSYM.Alt_L, fKey(4)]],
	["Ctrl+Alt+T", [KEYSYM.Control_L, KEYSYM.Alt_L, 0x74]],
	...Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, [fKey(i + 1)]] as [string, number[]]),
];
