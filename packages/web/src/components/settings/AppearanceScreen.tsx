/** Settings → Appearance: the theme and the text size, kept on this device (localStorage), applied at once and before first paint on the next load. */
import { useSyncExternalStore } from "react";
import { getTextScale, getThemePref, resolveTheme, setTextScale, setThemePref, subscribeTheme, TEXT_SCALE_LABELS, TEXT_SCALES, THEME_LABELS, THEME_PREFS, THEMES, type ThemePref } from "../../lib/theme.ts";
import { haFrame } from "../../lib/ha-frame.ts";
import { Pane } from "./Pane.tsx";
import "./appearance.css";

export function AppearanceScreen() {
	const pref = useSyncExternalStore(subscribeTheme, getThemePref, getThemePref);
	const scale = useSyncExternalStore(subscribeTheme, getTextScale, getTextScale);
	const inside = useSyncExternalStore(haFrame.subscribe, haFrame.inside, haFrame.inside);
	const full = useSyncExternalStore(haFrame.subscribe, haFrame.fullScreen, haFrame.fullScreen);
	return (
		<Pane testId="appearance-screen">
			<div className="settings-main">
				<section className="settings-section" aria-labelledby="sec-theme-h">
					<div className="settings-section-head">
						<h3 id="sec-theme-h">Theme</h3>
					</div>
					<p className="settings-hint">
						Colours for this device only. Auto follows your system's light or dark setting. Currently showing <b>{THEME_LABELS[resolveTheme(pref)]}</b>.
					</p>
					<div className="theme-grid" role="group" aria-label="Theme">
						{THEME_PREFS.map((name) => (
							<ThemeChoice key={name} name={name} active={pref === name} />
						))}
					</div>
				</section>
				<section className="settings-section" aria-labelledby="sec-text-h">
					<div className="settings-section-head">
						<h3 id="sec-text-h">Text size</h3>
					</div>
					<p className="settings-hint">Scales all text on this device.</p>
					<div className="text-scale-group" role="group" aria-label="Text size">
						{TEXT_SCALES.map((s) => (
							<button key={s} type="button" className={`text-scale-btn${scale === s ? " active" : ""}`} aria-pressed={scale === s} onClick={() => setTextScale(s)} data-testid={`text-scale-${s}`}>
								{TEXT_SCALE_LABELS[s]}
							</button>
						))}
					</div>
					<div className="text-scale-preview" data-testid="text-scale-preview">
						<p>Your porch light is on and the garage door is closed.</p>
						<p>
							Try <code>light.porch</code> or <code>cover.garage_door</code> next.
						</p>
					</div>
				</section>
				{inside && (
					<section className="settings-section" aria-labelledby="sec-full-h" data-testid="ha-full-screen">
						<div className="settings-section-head">
							<h3 id="sec-full-h">Full screen</h3>
						</div>
						<p className="settings-hint">Hides Home Assistant's header and menu on this device; to open that menu, use the Home Assistant button at the bottom of this app's menu.</p>
						<label className="owner-check">
							<input type="checkbox" checked={full} onChange={(e) => haFrame.setFullScreen(e.target.checked)} data-testid="ha-full-screen-toggle" />
							<span>Use the full screen in Home Assistant</span>
						</label>
					</section>
				)}
			</div>
		</Pane>
	);
}

function ThemeChoice({ name, active }: { name: ThemePref; active: boolean }) {
	const swatch = THEMES[name === "auto" ? "jeffi" : name];
	const auto = name === "auto";
	// Auto previews both schemes.
	const background = auto ? `linear-gradient(135deg, ${THEMES.light.bg} 0%, ${THEMES.light.bg} 49%, ${THEMES.tokyo.bg} 51%, ${THEMES.jeffi.bg} 100%)` : swatch.bg;
	const dots = auto
		? [THEMES.light.accent, THEMES.home.accent, THEMES.jeffi.accent]
		: [swatch.raised, swatch.accent, name === "tokyo" ? swatch.purple : swatch.teal];
	return (
		<button type="button" className={`theme-choice${active ? " active" : ""}`} aria-pressed={active} onClick={() => setThemePref(name)} style={{ background }} data-testid={`theme-${name}`}>
			<span className="theme-dots" aria-hidden="true">
				{dots.map((c, i) => (
					<span key={i} style={{ background: c, borderColor: i === 0 && !auto ? swatch.border : c }} />
				))}
			</span>
			<span className="theme-name" style={auto ? { background: THEMES.light.bg, color: THEMES.light.text, padding: "1px 8px", borderRadius: 999, alignSelf: "flex-start", boxShadow: "0 1px 2px rgba(0,0,0,0.18)" } : { color: swatch.text }}>
				{THEME_LABELS[name]}
			</span>
		</button>
	);
}
