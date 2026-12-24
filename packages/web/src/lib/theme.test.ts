import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { applyTextScale, contrast, DEFAULT_TEXT_SCALE, getThemePref, getTextScale, isLightTheme, LAST_DARK_STORAGE_KEY, over, resolveTheme, setTextScale, setThemePref, TEXT_SCALE_LABELS, TEXT_SCALE_ROOT, TEXT_SCALES, THEME_LABELS, THEME_ORDER, THEMES, themeVars, toggleLightDark, xtermTheme } from "./theme.ts";

// Theme contrast, on Jeffi's tokens.
for (const name of THEME_ORDER) {
	const t = THEMES[name];
	describe(name, () => {
		test("text colours meet WCAG AA (4.5:1) on bg, raised and sunken", () => {
			for (const key of ["text", "dim", "accent", "green", "red", "amber", "blue", "teal"] as const) {
				for (const surface of [t.bg, t.raised, t.sunken]) {
					expect({ key, ok: contrast(t[key], surface) >= 4.5 }).toEqual({ key, ok: true });
				}
			}
		});
		test("bg text on accent, warning on its 10% tint, switch off-track separation", () => {
			expect(contrast(t.bg, t.accent)).toBeGreaterThanOrEqual(4.5);
			for (const s of [t.bg, t.raised]) expect(contrast(t.amber, over(t.amber, 0.1, s))).toBeGreaterThanOrEqual(4.5);
			expect(contrast(t.dim, t.raised)).toBeGreaterThanOrEqual(3);
		});
		test("faint text (hints, timestamps) stays readable (3:1) on bg and raised", () => {
			for (const surface of [t.bg, t.raised]) expect(contrast(t.faint, surface)).toBeGreaterThanOrEqual(3);
		});
		test("text on accent / red / amber fills meets AA", () => {
			expect(contrast(t.onAccent, t.accent)).toBeGreaterThanOrEqual(4.5);
			expect(contrast(t.onAccent, t.accentHover)).toBeGreaterThanOrEqual(4.5);
			expect(contrast(t.onRed, t.red)).toBeGreaterThanOrEqual(4.5);
			expect(contrast(t.onRed, t.prod)).toBeGreaterThanOrEqual(4.5);
			expect(contrast(t.onAmber, t.amber)).toBeGreaterThanOrEqual(4.5);
		});
		test("status text keeps 3.5:1 on its own 15% tint (chips, diff and alert rows)", () => {
			for (const key of ["green", "red", "amber"] as const) {
				for (const s of [t.bg, t.raised]) expect({ key, ok: contrast(t[key], over(t[key], 0.15, s)) >= 3.5 }).toEqual({ key, ok: true });
			}
		});
		test("borders are visible against the surface, and strong borders more so", () => {
			expect(contrast(t.borderStrong, t.bg)).toBeGreaterThan(contrast(t.border, t.bg));
		});
		test("strong borders (inputs, buttons, cards) meet WCAG 1.4.11 non-text contrast (3:1) on every surface", () => {
			for (const [surfaceName, surface] of [["bg", t.bg], ["raised", t.raised], ["sunken", t.sunken]] as const) {
				expect({ surfaceName, ratio: Math.round(contrast(t.borderStrong, surface) * 100) / 100 >= 3 }).toEqual({ surfaceName, ratio: true });
			}
		});
		test("exports every variable styles.css reads", () => {
			const vars = themeVars(name);
			for (const k of ["--bg", "--text", "--accent", "--green", "--red", "--amber", "--on-accent", "--ansi-red", "--ansi-bright-white"]) expect(vars[k]).toMatch(/^#[0-9a-f]{6}$/);
		});
	});
}

test("an unknown stored theme name falls back to the default theme", () => {
	for (const bad of ["nope", "", "__proto__", "toString"]) {
		expect(resolveTheme(bad as never)).toBe("jeffi");
		expect(isLightTheme(bad as never)).toBe(false);
	}
	expect(resolveTheme("nord")).toBe("nord");
	expect(resolveTheme("oled" as never)).toBe("jeffi");
});

test("light is the only light theme", () => {
	expect(THEME_ORDER.filter((n) => THEMES[n].scheme === "light")).toEqual(["light"]);
});

test("the default theme is what styles/base.css :root says, and index.html knows every background", () => {
	const css = readFileSync(join(__dirname, "../styles/base.css"), "utf8");
	for (const [k, v] of Object.entries(themeVars("jeffi"))) {
		if (k.startsWith("--ansi") || k === "--border-focus" || k === "--accent-hover" || k === "--text-strong" || k === "--on-accent" || k === "--on-red" || k === "--on-amber") continue;
		expect(css.toLowerCase()).toContain(`${k}: ${v};`);
	}
	const html = readFileSync(join(__dirname, "../../index.html"), "utf8");
	for (const name of THEME_ORDER) {
		expect(html).toContain(`${name}:"${THEMES[name].bg}"`);
		expect(html).toContain(`${name}:"${THEMES[name].text}"`);
	}
});

// Theme tokens: no colour literals in component source; the CSS files may only keep them where
// they are theme-neutral (scrims, shadows) or inside a var() fallback.
function sources(dir: string): string[] {
	return readdirSync(dir).flatMap((n) => {
		const p = join(dir, n);
		if (statSync(p).isDirectory()) return n === "mock" ? [] : sources(p);
		return /\.(tsx|css)$/.test(n) ? [p] : [];
	});
}
describe("theme tokens", () => {
	test("no hex colour literals outside :root and var() fallbacks", () => {
		const offenders: string[] = [];
		for (const file of sources(join(__dirname, ".."))) {
			const text = readFileSync(file, "utf8").replace(/var\([^)]*\)/g, "");
			const body = file.endsWith("styles/base.css") ? text.replace(/:root \{[\s\S]*?\n\}/, "") : text;
			const hits = body.match(/#[0-9a-fA-F]{3,8}\b/g);
			if (hits) offenders.push(`${file.split("/src/")[1]}: ${hits.join(" ")}`);
		}
		expect(offenders).toEqual([]);
	});
});

test("the Home theme is dark, selectable, and the default keeps its internal name", () => {
	expect(THEME_ORDER).toEqual(["jeffi", "home", "clay", "tokyo", "nord", "solarized", "light"]);
	expect(THEME_LABELS.home).toBe("Home");
	expect(THEME_LABELS.jeffi).toBe("Ember");
	expect(THEME_LABELS.clay).toBe("Clay");
	expect(resolveTheme("home")).toBe("home");
	expect(THEMES.home.scheme).toBe("dark");
	expect(THEME_LABELS.tokyo).toBe("Tokyo Night");
	expect(THEMES.tokyo.scheme).toBe("dark");
});

describe("text scale", () => {
	test("S / M / L / XL map to percentages of the browser's font size (14.5 / 16 / 17.5 / 19.5px at 16px), M is the default", () => {
		expect(TEXT_SCALES).toEqual(["s", "m", "l", "xl"]);
		expect(TEXT_SCALES.map((s) => TEXT_SCALE_LABELS[s])).toEqual(["S", "M", "L", "XL"]);
		expect(TEXT_SCALES.map((s) => TEXT_SCALE_ROOT[s])).toEqual(["90.625%", "100%", "109.375%", "121.875%"]);
		for (const s of TEXT_SCALES) expect(TEXT_SCALE_ROOT[s]).toMatch(/^\d+(\.\d+)?%$/);
		expect(TEXT_SCALES.map((s) => (Number.parseFloat(TEXT_SCALE_ROOT[s]) / 100) * 16)).toEqual([14.5, 16, 17.5, 19.5]);
		expect(DEFAULT_TEXT_SCALE).toBe("m");
		expect(getTextScale()).toBe("m");
	});
	test("applyTextScale and setTextScale set the root font size and data attribute", () => {
		const root = { style: { fontSize: "" }, dataset: {} as Record<string, string> };
		const stored: Record<string, string> = {};
		vi.stubGlobal("document", { documentElement: root });
		vi.stubGlobal("localStorage", { setItem: (k: string, v: string) => (stored[k] = v), getItem: (k: string) => stored[k] ?? null });
		applyTextScale("xl");
		expect(root.style.fontSize).toBe("121.875%");
		expect(root.dataset.textScale).toBe("xl");
		setTextScale("s");
		expect(root.style.fontSize).toBe("90.625%");
		expect(stored["jeffi.textScale"]).toBe("s");
		expect(getTextScale()).toBe("s");
		vi.unstubAllGlobals();
	});
	test("index.html applies the stored text size before first paint", () => {
		const html = readFileSync(join(__dirname, "../../index.html"), "utf8");
		expect(html).toContain('localStorage.getItem("jeffi.textScale")');
		for (const s of TEXT_SCALES) expect(html).toContain(`${s}:"${TEXT_SCALE_ROOT[s]}"`);
		expect(html).not.toMatch(/fontSize = [^;]*px/);
	});
});

describe("Light / Dark toggle (member footer)", () => {
	function stubDom() {
		const stored: Record<string, string> = {};
		const style = { setProperty: () => undefined, colorScheme: "", background: "" };
		vi.stubGlobal("document", { documentElement: { style, dataset: {} }, querySelector: () => ({ setAttribute: () => undefined }), head: { appendChild: () => undefined } });
		vi.stubGlobal("localStorage", { setItem: (k: string, v: string) => (stored[k] = v), getItem: (k: string) => stored[k] ?? null });
		return stored;
	}
	test("goes to Light and back to the dark theme the person had, never resetting it to Ember", () => {
		const stored = stubDom();
		for (const dark of ["tokyo", "nord", "auto"] as const) {
			setThemePref(dark);
			expect(toggleLightDark()).toBe("light");
			expect(getThemePref()).toBe("light");
			expect(stored[LAST_DARK_STORAGE_KEY]).toBe(dark);
			expect(toggleLightDark()).toBe(dark);
			expect(stored["jeffi.theme"]).toBe(dark);
		}
		vi.unstubAllGlobals();
	});
	test("from Light with nothing remembered (or a light/corrupt memory) it goes to Ember", () => {
		const stored = stubDom();
		setThemePref("light");
		expect(toggleLightDark()).toBe("jeffi");
		setThemePref("light");
		stored[LAST_DARK_STORAGE_KEY] = "light";
		expect(toggleLightDark()).toBe("jeffi");
		setThemePref("light");
		stored[LAST_DARK_STORAGE_KEY] = "__proto__";
		expect(toggleLightDark()).toBe("jeffi");
		vi.unstubAllGlobals();
	});
});

// Every var(--x) must name a custom property that is defined somewhere: in a stylesheet, by themeVars(), or inline in TSX.
// (`var(--line, #444)` once fell back to a fixed dark grey in every theme, Light included.)
describe("CSS custom properties", () => {
	test("no var() names an undefined custom property", () => {
		const files = sources(join(__dirname, ".."));
		const defined = new Set(Object.keys(themeVars("jeffi")));
		for (const file of files) {
			const text = readFileSync(file, "utf8");
			for (const m of text.matchAll(/(--[a-zA-Z][\w-]*)\s*:/g)) defined.add(m[1]!);
			for (const m of text.matchAll(/"(--[a-zA-Z][\w-]*)"\s*:/g)) defined.add(m[1]!);
		}
		const undefinedUses: string[] = [];
		for (const file of files) {
			const rel = file.split("/src/")[1]!;
			for (const m of readFileSync(file, "utf8").matchAll(/var\((--[a-zA-Z][\w-]*)/g)) {
				const name = m[1]!;
				if (name.endsWith("-") || defined.has(name)) continue;
				undefinedUses.push(`${rel}: ${name}`);
			}
		}
		expect([...new Set(undefinedUses)]).toEqual([]);
	});
});

// Semantic/test locator class names intentionally carrying no stylesheet rule of their own.
const LOCATOR_CLASSES = new Set(["delete-error", "hosts-editor", "menu-btn", "row-assistant", "row-failure", "settings-back", "tool"]);

describe("UI design hygiene", () => {
	test("every TSX className resolves to a real CSS rule or known locator, and avoids missing-font glyphs", () => {
		const root = join(__dirname, "..");
		const all = sources(root);
		const defined = new Set<string>(LOCATOR_CLASSES);
		for (const file of all.filter((f) => f.endsWith(".css"))) {
			for (const m of readFileSync(file, "utf8").matchAll(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g)) defined.add(m[1]!);
		}
		const missing: string[] = [];
		const badGlyphs: string[] = [];
		for (const file of all.filter((f) => f.endsWith(".tsx"))) {
			const rel = file.split("/src/")[1]!;
			const txt = readFileSync(file, "utf8");
			if (/[\u23f5\u21e2]/.test(txt)) badGlyphs.push(rel);
			for (const m of txt.matchAll(/className=(?:"([^"]+)"|\{`([^`]+)`\})/g)) {
				const raw = (m[1] ?? m[2] ?? "").replace(/\$\{[^}]*\}/g, " ");
				for (const tok of raw.split(/\s+/).filter(Boolean)) {
					if (/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(tok) && !tok.endsWith("-") && !defined.has(tok)) missing.push(`${rel}: .${tok}`);
				}
			}
		}
		expect(badGlyphs).toEqual([]);
		expect([...new Set(missing)]).toEqual([]);
	});
});


test("the terminal takes the active theme's background, text and ANSI palette", () => {
	for (const name of THEME_ORDER) {
		const x = xtermTheme(name);
		expect(x.background).toBe(THEMES[name].sunken);
		expect(x.foreground).toBe(THEMES[name].text);
		expect(x.red).toBe(themeVars(name)["--ansi-red"]);
		expect(x.brightWhite).toBe(themeVars(name)["--ansi-bright-white"]);
		expect(contrast(x.foreground!, x.background!)).toBeGreaterThanOrEqual(4.5);
	}
});
