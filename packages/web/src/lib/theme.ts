/**
 * App themes: home, clay, tokyo, light, nord and solarized, plus "auto" (follows the OS light/dark setting). A theme is
 * a set of colours; `themeVars()` maps it onto the app's CSS variables (styles.css `:root`), applied as inline custom
 * properties on <html> together with `color-scheme` and <meta name="theme-color">. "jeffi" ("Ember") is the default.
 *
 * The choice is per device: localStorage (`jeffi.theme`), applied before first paint (index.html sets the background and
 * scheme, main.tsx applies the full variable set before React renders).
 */
export type ThemeName = "jeffi" | "home" | "clay" | "tokyo" | "light" | "nord" | "solarized";
export type ThemePref = ThemeName | "auto";

export const THEME_STORAGE_KEY = "jeffi.theme";
export const DEFAULT_THEME: ThemeName = "jeffi";

export interface ThemeColors {
	bg: string;
	raised: string;
	sunken: string;
	hover: string;
	active: string;
	border: string;
	borderStrong: string;
	/** A focused input's border: lighter than borderStrong. */
	borderFocus: string;
	text: string;
	/** Bright text for emphasis (bold, commands). */
	textStrong: string;
	dim: string;
	faint: string;
	accent: string;
	accentHover: string;
	green: string;
	red: string;
	amber: string;
	blue: string;
	teal: string;
	purple: string;
	/** Text on a solid accent / red / amber fill. */
	onAccent: string;
	onRed: string;
	onAmber: string;
	prod: string;
	staging: string;
	lab: string;
	scheme: "dark" | "light";
	/** Terminal palette; derived from the colours above unless a theme pins it. */
	ansi?: Record<string, string>;
}

// ------------------------------------------------------------------ colour maths

type Rgb = [number, number, number];

function parse(hex: string): Rgb {
	const h = hex.replace("#", "");
	return [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16)) as Rgb;
}

function toHex(c: Rgb): string {
	return `#${c.map((x) => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, "0")).join("")}`;
}

/** `t` of `b` mixed into `a` (0 = a, 1 = b). */
export function mix(a: string, b: string, t: number): string {
	const [x, y] = [parse(a), parse(b)];
	return toHex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}

/** WCAG 2.x relative luminance. */
function luminance(hex: string): number {
	const c = parse(hex).map((v) => v / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
	return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}

/** WCAG 2.x contrast ratio between two opaque colours. */
export function contrast(a: string, b: string): number {
	const [hi, lo] = [luminance(a), luminance(b)].sort((p, q) => q - p);
	return (hi! + 0.05) / (lo! + 0.05);
}

/** A translucent colour composited over an opaque background, like the browser does. */
export function over(fg: string, alpha: number, bg: string): string {
	return mix(bg, fg, alpha);
}

// ------------------------------------------------------------------ the themes

/** The core colors of a theme. */
interface Core {
	bg: string;
	panel: string;
	panelHover: string;
	border: string;
	fg: string;
	muted: string;
	accent: string;
	success: string;
	danger: string;
	warning: string;
	blue: string;
	teal: string;
	purple: string;
	/** Text on solid accent / danger / warning fills. */
	accentFg: string;
	dangerContrast: string;
	warningFg: string;
	scheme: "dark" | "light";
}

/** `border` mixed toward `fg` just far enough to reach `min`:1 contrast on every surface (WCAG 1.4.11 asks 3:1 for the edge of a control). */
export function strongBorder(border: string, fg: string, surfaces: string[], min = 3): string {
	for (let t = 0.22; t < 1; t += 0.02) {
		const c = mix(border, fg, t);
		if (surfaces.every((s) => contrast(c, s) >= min + 0.05)) return c;
	}
	return fg;
}

function fromCore(c: Core): ThemeColors {
	const dark = c.scheme === "dark";
	const sunken = dark ? mix(c.bg, "#000000", 0.28) : mix(c.bg, c.fg, 0.045);
	const borderStrong = strongBorder(c.border, c.fg, [c.bg, c.panel, sunken]);
	return {
		bg: c.bg,
		raised: c.panel,
		sunken,
		hover: c.panelHover,
		active: mix(c.panelHover, c.fg, 0.07),
		border: c.border,
		borderStrong,
		borderFocus: mix(borderStrong, c.fg, 0.3),
		text: c.fg,
		textStrong: dark ? mix(c.fg, "#ffffff", 0.6) : mix(c.fg, "#000000", 0.5),
		dim: c.muted,
		faint: mix(c.muted, c.bg, 0.04),
		accent: c.accent,
		accentHover: dark ? mix(c.accent, "#ffffff", 0.2) : mix(c.accent, "#000000", 0.15),
		green: c.success,
		red: c.danger,
		amber: c.warning,
		blue: c.blue,
		teal: c.teal,
		purple: c.purple,
		onAccent: c.accentFg,
		onRed: c.dangerContrast,
		onAmber: c.warningFg,
		prod: c.danger,
		staging: c.warning,
		lab: c.teal,
		scheme: c.scheme,
	};
}

export const THEMES: Record<ThemeName, ThemeColors> = {
	// Jeffi's original palette (styles.css :root): the default.
	jeffi: {
		bg: "#141413",
		raised: "#1b1b19",
		sunken: "#10100f",
		hover: "#232320",
		active: "#2a2926",
		border: "#2e2d2a",
		borderStrong: "#6a6863",
		borderFocus: "#908e87",
		text: "#e8e5dc",
		textStrong: "#fffaf0",
		dim: "#9c988d",
		faint: "#8e897e",
		accent: "#df8e5e",
		accentHover: "#e9a075",
		green: "#8cc47a",
		red: "#ec7a72",
		amber: "#e9b75a",
		blue: "#84a9d9",
		teal: "#6fbfb1",
		purple: "#c895d6",
		onAccent: "#1c0f07",
		onRed: "#1a0705",
		onAmber: "#1e1505",
		prod: "#ff6b62",
		staging: "#e9b75a",
		lab: "#6fbfb1",
		scheme: "dark",
		ansi: {
			"--ansi-black": "#4a4844", "--ansi-red": "#ec7a72", "--ansi-green": "#8cc47a", "--ansi-yellow": "#e9b75a", "--ansi-blue": "#84a9d9", "--ansi-magenta": "#c895d6", "--ansi-cyan": "#6fbfb1", "--ansi-white": "#d6d2c8",
			"--ansi-bright-black": "#75726b", "--ansi-bright-red": "#ff8f86", "--ansi-bright-green": "#a7dc93", "--ansi-bright-yellow": "#f6cd7a", "--ansi-bright-blue": "#a2c2ee", "--ansi-bright-magenta": "#ddb0e9", "--ansi-bright-cyan": "#8ad8ca", "--ansi-bright-white": "#f4f1e8",
		},
	},
	// Home Assistant's slate and sky blue.
	home: fromCore({
		bg: "#111822", panel: "#18212e", panelHover: "#1f2a3a", border: "#2a3547", fg: "#e6edf5", muted: "#9aa9bc", accent: "#4bbef7",
		success: "#6fcf97", danger: "#f27c7c", warning: "#f2c94c", blue: "#7db4f5", teal: "#5fd0c4", purple: "#c4a0f0",
		accentFg: "#0a1220", dangerContrast: "#0a1220", warningFg: "#0a1220", scheme: "dark",
	}),
	// Warm stone charcoal with terracotta accent.
	clay: fromCore({
		bg: "#1f1e1d", panel: "#262624", panelHover: "#2c2b28", border: "#3a3935", fg: "#e8e6dc", muted: "#9c9a92", accent: "#d97757",
		success: "#7fae6b", danger: "#ef6b62", warning: "#e0b84c", blue: "#61afef", teal: "#56b6c2", purple: "#cd88e1",
		accentFg: "#1f1e1d", dangerContrast: "#1f1e1d", warningFg: "#1f1e1d", scheme: "dark",
	}),
	// Tokyo Night Storm: a mid-tone indigo dusk, lighter than Ember.
	tokyo: fromCore({
		bg: "#24283b", panel: "#2d334d", panelHover: "#363e5c", border: "#444c6e", fg: "#e2e7ff", muted: "#a8b3db", accent: "#7aa2f7",
		success: "#9ece6a", danger: "#f7768e", warning: "#e0af68", blue: "#7aa2f7", teal: "#7dcfff", purple: "#bb9af7",
		accentFg: "#1a1b26", dangerContrast: "#1a1b26", warningFg: "#1a1b26", scheme: "dark",
	}),
	light: fromCore({
		bg: "#faf9f5", panel: "#ffffff", panelHover: "#f0efe9", border: "#e3e1d9", fg: "#2b2a27", muted: "#66645d", accent: "#9c4322",
		success: "#467535", danger: "#b5332a", warning: "#7d5c12", blue: "#1166ac", teal: "#2a6d75", purple: "#9a2fba",
		accentFg: "#ffffff", dangerContrast: "#ffffff", warningFg: "#ffffff", scheme: "light",
	}),
	nord: fromCore({
		bg: "#2e3440", panel: "#3b4252", panelHover: "#434c5e", border: "#4c566a", fg: "#e5e9f0", muted: "#b0b9c9", accent: "#88c0d0",
		success: "#a3be8c", danger: "#eda6ac", warning: "#ebcb8b", blue: "#a7d3f6", teal: "#9fd6dd", purple: "#e5c1ef",
		accentFg: "#2e3440", dangerContrast: "#2e3440", warningFg: "#2e3440", scheme: "dark",
	}),
	solarized: fromCore({
		bg: "#002b36", panel: "#073642", panelHover: "#0a4552", border: "#0f5766", fg: "#eee8d5", muted: "#93a1a1", accent: "#f0763a",
		success: "#9cb000", danger: "#f47470", warning: "#d6a712", blue: "#72b7f1", teal: "#68bec8", purple: "#d499e5",
		accentFg: "#002b36", dangerContrast: "#002b36", warningFg: "#002b36", scheme: "dark",
	}),
};

export const THEME_ORDER: ThemeName[] = ["jeffi", "home", "clay", "tokyo", "nord", "solarized", "light"];
export const THEME_PREFS: ThemePref[] = ["auto", ...THEME_ORDER];

export const THEME_LABELS: Record<ThemePref, string> = {
	auto: "Auto",
	jeffi: "Ember",
	home: "Home",
	clay: "Clay",
	tokyo: "Tokyo Night",
	light: "Light",
	nord: "Nord",
	solarized: "Solarized",
};

export function isThemePref(v: unknown): v is ThemePref {
	return v === "auto" || (typeof v === "string" && Object.hasOwn(THEMES, v));
}

/** "auto" follows the OS: light, or Jeffi's dark. */
function resolveAuto(): ThemeName {
	return typeof matchMedia !== "undefined" && matchMedia("(prefers-color-scheme: light)").matches ? "light" : DEFAULT_THEME;
}

export function resolveTheme(pref: ThemePref): ThemeName {
	if (pref === "auto") return resolveAuto();
	return Object.hasOwn(THEMES, pref) ? pref : DEFAULT_THEME; // a stale or corrupt stored name must not blank the app
}

export function isLightTheme(pref: ThemePref): boolean {
	return THEMES[resolveTheme(pref)].scheme === "light";
}

// ------------------------------------------------------------------ text size

export type TextScale = "s" | "m" | "l" | "xl";
export const TEXT_SCALE_STORAGE_KEY = "jeffi.textScale";
export const DEFAULT_TEXT_SCALE: TextScale = "m";
export const TEXT_SCALES: readonly TextScale[] = ["s", "m", "l", "xl"];
export const TEXT_SCALE_LABELS: Record<TextScale, string> = { s: "S", m: "M", l: "L", xl: "XL" };
/**
 * The root font size: every font-size in the CSS is in rem, so this scales all text. Percentages of the browser's own
 * font-size preference (14.5 / 16 / 17.5 / 19.5px at the usual 16px), so a larger system or browser text setting still
 * counts. index.html repeats these before first paint.
 */
export const TEXT_SCALE_ROOT: Record<TextScale, string> = { s: "90.625%", m: "100%", l: "109.375%", xl: "121.875%" };

export function isTextScale(v: unknown): v is TextScale {
	return typeof v === "string" && (TEXT_SCALES as readonly string[]).includes(v);
}

// ------------------------------------------------------------------ CSS variables

function ansi(t: ThemeColors): Record<string, string> {
	if (t.ansi) return t.ansi;
	const dark = t.scheme === "dark";
	const brighten = (c: string) => (dark ? mix(c, "#ffffff", 0.25) : mix(c, "#000000", 0.2));
	const white = dark ? mix(t.text, t.bg, 0.08) : t.dim;
	const black = dark ? mix(t.bg, t.text, 0.22) : mix(t.bg, t.text, 0.35);
	return {
		"--ansi-black": black,
		"--ansi-red": t.red,
		"--ansi-green": t.green,
		"--ansi-yellow": t.amber,
		"--ansi-blue": t.blue,
		"--ansi-magenta": t.purple,
		"--ansi-cyan": t.teal,
		"--ansi-white": white,
		"--ansi-bright-black": dark ? mix(t.bg, t.text, 0.42) : mix(t.bg, t.text, 0.5),
		"--ansi-bright-red": brighten(t.red),
		"--ansi-bright-green": brighten(t.green),
		"--ansi-bright-yellow": brighten(t.amber),
		"--ansi-bright-blue": brighten(t.blue),
		"--ansi-bright-magenta": brighten(t.purple),
		"--ansi-bright-cyan": brighten(t.teal),
		"--ansi-bright-white": dark ? t.textStrong : t.text,
	};
}

/** Jeffi's CSS custom properties for a theme. */
export function themeVars(name: ThemeName): Record<string, string> {
	const t = THEMES[name];
	const vars: Record<string, string> = {
		"--bg": t.bg,
		"--bg-raised": t.raised,
		"--bg-sunken": t.sunken,
		"--bg-hover": t.hover,
		"--bg-active": t.active,
		"--border": t.border,
		"--border-strong": t.borderStrong,
		"--border-focus": t.borderFocus,
		"--text": t.text,
		"--text-strong": t.textStrong,
		"--text-dim": t.dim,
		"--text-faint": t.faint,
		"--accent": t.accent,
		"--accent-hover": t.accentHover,
		"--green": t.green,
		"--red": t.red,
		"--amber": t.amber,
		"--blue": t.blue,
		"--teal": t.teal,
		"--on-accent": t.onAccent,
		"--on-red": t.onRed,
		"--on-amber": t.onAmber,
		"--prod": t.prod,
		"--staging": t.staging,
		"--lab": t.lab,
		...ansi(t),
	};
	return vars;
}

/** The xterm.js colour set for a theme: the terminal follows the app's tokens (background, text, accent, ANSI palette). */
export function xtermTheme(name: ThemeName): Record<string, string> {
	const v = themeVars(name);
	const t = THEMES[name];
	const pick = (...keys: string[]) => Object.fromEntries(keys.map((k) => [k.replace("--ansi-", "").replace(/-(\w)/g, (_m, c: string) => c.toUpperCase()), v[k]!]));
	return {
		background: t.sunken,
		foreground: t.text,
		cursor: t.accent,
		cursorAccent: t.sunken,
		selectionBackground: over(t.accent, 0.35, t.sunken),
		...pick("--ansi-black", "--ansi-red", "--ansi-green", "--ansi-yellow", "--ansi-blue", "--ansi-magenta", "--ansi-cyan", "--ansi-white", "--ansi-bright-black", "--ansi-bright-red", "--ansi-bright-green", "--ansi-bright-yellow", "--ansi-bright-blue", "--ansi-bright-magenta", "--ansi-bright-cyan", "--ansi-bright-white"),
	};
}

// ------------------------------------------------------------------ persistence and applying

export function readThemePref(): ThemePref {
	try {
		const v = typeof localStorage === "undefined" ? null : localStorage.getItem(THEME_STORAGE_KEY);
		return isThemePref(v) ? v : DEFAULT_THEME;
	} catch {
		return DEFAULT_THEME;
	}
}

const listeners = new Set<() => void>();
let current: ThemePref | undefined;
let currentScale: TextScale | undefined;

function readTextScale(): TextScale {
	try {
		const v = typeof localStorage === "undefined" ? null : localStorage.getItem(TEXT_SCALE_STORAGE_KEY);
		return isTextScale(v) ? v : DEFAULT_TEXT_SCALE;
	} catch {
		return DEFAULT_TEXT_SCALE;
	}
}

export function getTextScale(): TextScale {
	return (currentScale ??= readTextScale());
}

export function getThemePref(): ThemePref {
	return (current ??= readThemePref());
}

export function subscribeTheme(fn: () => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

/** Set the theme on <html>: variables, color-scheme, meta theme-color. */
export function applyTheme(pref: ThemePref): void {
	const name = resolveTheme(pref);
	const t = THEMES[name];
	const root = document.documentElement;
	for (const [k, v] of Object.entries(themeVars(name))) root.style.setProperty(k, v);
	root.style.colorScheme = t.scheme;
	root.style.background = t.bg;
	root.dataset.theme = name;
	let meta = document.querySelector('meta[name="theme-color"]');
	if (!meta) {
		meta = document.createElement("meta");
		meta.setAttribute("name", "theme-color");
		document.head.appendChild(meta);
	}
	meta.setAttribute("content", t.bg);
	document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", t.scheme);
}

/** Set the root font size on <html>. */
export function applyTextScale(scale: TextScale): void {
	const root = document.documentElement;
	root.style.fontSize = TEXT_SCALE_ROOT[scale];
	root.dataset.textScale = scale;
}

/** Choose a text size: remember it on this device and apply it. */
export function setTextScale(scale: TextScale): void {
	currentScale = scale;
	try {
		localStorage.setItem(TEXT_SCALE_STORAGE_KEY, scale);
	} catch {
		// storage blocked: the choice lasts for this page load
	}
	applyTextScale(scale);
	for (const fn of listeners) fn();
}

/** Choose a theme: remember it on this device and apply it. */
export function setThemePref(pref: ThemePref): void {
	current = pref;
	try {
		localStorage.setItem(THEME_STORAGE_KEY, pref);
	} catch {
		// storage blocked: the choice lasts for this page load
	}
	applyTheme(pref);
	for (const fn of listeners) fn();
}

export const LAST_DARK_STORAGE_KEY = "jeffi.theme.lastDark";

/** The dark choice to go back to: a dark theme or "auto", as long as it would show dark right now; else Ember. */
function readLastDark(): ThemePref {
	try {
		const v = typeof localStorage === "undefined" ? null : localStorage.getItem(LAST_DARK_STORAGE_KEY);
		return isThemePref(v) && !isLightTheme(v) ? v : DEFAULT_THEME;
	} catch {
		return DEFAULT_THEME;
	}
}

/**
 * The one-tap Light / Dark switch (a member's sidebar footer): from whatever shows dark now (Tokyo, Nord, "auto" on a dark
 * OS…) to Light, remembering that choice; from Light back to the remembered choice, Ember when there is none.
 */
export function toggleLightDark(): ThemePref {
	const pref = getThemePref();
	const next = isLightTheme(pref) ? readLastDark() : "light";
	if (next === "light") {
		try {
			localStorage.setItem(LAST_DARK_STORAGE_KEY, pref);
		} catch {
			// storage blocked: Ember is the way back
		}
	}
	setThemePref(next);
	return next;
}

/** Apply the stored theme now, and again when the OS scheme flips while the choice is "auto". Call once, before render. */
export function initTheme(): void {
	applyTheme(getThemePref());
	applyTextScale(getTextScale());
	if (typeof matchMedia === "undefined") return;
	matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
		if (getThemePref() !== "auto") return;
		applyTheme("auto");
		for (const fn of listeners) fn();
	});
}
