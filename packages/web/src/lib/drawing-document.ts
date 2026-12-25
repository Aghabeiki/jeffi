/**
 * What the browser is given for a drawing. SVG becomes a data: URL of an image (nothing in an image runs or loads, and a
 * data: URL opened on its own has no origin). HTML becomes the srcdoc of a frame with an empty sandbox, behind a policy
 * that allows inline style and data: images and nothing else; navigating that frame is stopped by the app page's own
 * `frame-src 'none'` (index.html).
 */
import { type Drawing, scanSvg } from "@jeffi/shared/drawing";

export interface DrawingColors {
	text: string;
	bg: string;
	scheme: "dark" | "light";
}

export const FRAME_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

/** CSS animations end at once, in the state their own fill mode leaves them; a loop rests in its base style. */
const STILL = "*,*::before,*::after{animation-duration:1ms!important;animation-delay:0s!important;animation-iteration-count:1!important;transition:none!important}";

/** For text that names no font; `:where` gives way to any rule of the drawing's own. */
const SVG_FONT = ":where(:root:not([font-family])){font-family:system-ui,sans-serif}";

/** A link opens "elsewhere", which the empty sandbox refuses: followed inside the frame it would wipe the drawing. */
export function frameDocument(source: string, colors: DrawingColors, reduced: boolean): string {
	const style = `:root{color-scheme:${colors.scheme};--text:${colors.text};--bg:${colors.bg}}html{background:var(--bg);color:var(--text)}body{margin:0;padding:16px;font:14px/1.45 system-ui,sans-serif}@media (max-width:560px){body{padding:12px}}img,svg{max-width:100%}`;
	return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="viewport" content="width=device-width,initial-scale=1"><base target="_blank"><style>${style}${reduced ? STILL : ""}</style>${source}`;
}

/** The SVG with a style of the app's ahead of its own. */
function styledSvg(source: string, css: string): string {
	const scan = scanSvg(source);
	if (typeof scan === "string") return source;
	// A self-closing root draws nothing and can hold no style.
	const root = source.slice(0, scan.rootEnd);
	return root.endsWith("/>") ? source : `${root}<style xmlns="http://www.w3.org/2000/svg">${css}</style>${source.slice(scan.rootEnd)}`;
}

const dataUrl = (type: string, text: string) => `data:${type};charset=utf-8,${encodeURIComponent(text)}`;

export function imageUrl(drawing: Drawing, colors: DrawingColors, reduced: boolean): string {
	const style = `:root{color:${colors.text}}${SVG_FONT}${reduced ? STILL : ""}`;
	return dataUrl("image/svg+xml", styledSvg(drawing.source, style));
}

/**
 * The file Save writes: a page behind the same policy the drawing was shown with. An SVG stays an image in it: opened as
 * a file of its own it could run and load.
 */
export function savedFile(drawing: Drawing, colors: DrawingColors): { name: string; url: string } {
	const stem = drawing.title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "drawing";
	const alt = drawing.alt.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
	const body = drawing.kind === "svg" ? `<img style="width:100%" alt="${alt}" src="${imageUrl(drawing, colors, false)}">` : drawing.source;
	return { name: `${stem}.html`, url: dataUrl("text/html", frameDocument(body, colors, false)) };
}
