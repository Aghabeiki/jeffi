import type { Drawing } from "@jeffi/shared/drawing";
import { describe, expect, it } from "vitest";
import { FRAME_POLICY, frameDocument, imageUrl, savedFile } from "./drawing-document.ts";

const colors = { text: "#eeeeee", bg: "#111111", scheme: "dark" as const };
const svg: Drawing = { title: "Load: web/1!", alt: "a", kind: "svg", source: '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>' };
const image = (d: Drawing, reduced: boolean) => decodeURIComponent(imageUrl(d, colors, reduced).replace("data:image/svg+xml;charset=utf-8,", ""));

describe("drawing documents", () => {
	it("puts the policy ahead of everything the model wrote", () => {
		const doc = frameDocument("<p>hi</p>", colors, false);
		expect(doc.indexOf(`content="${FRAME_POLICY}"`)).toBeGreaterThan(0);
		expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf("<p>hi</p>"));
		expect(FRAME_POLICY).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'");
	});

	it("gives an SVG the theme's text colour and a clean font as a data: URL", () => {
		expect(image(svg, false)).toContain(":root{color:#eeeeee}:where(:root:not([font-family])){font-family:system-ui,sans-serif}</style><rect/>");
	});

	it("gives HTML a clean font", () => {
		expect(frameDocument("<p>x</p>", colors, false)).toContain("font:14px/1.45 system-ui,sans-serif");
	});

	it("ends CSS animations at once for reduced motion", () => {
		expect(image(svg, true)).toContain("animation-iteration-count:1!important");
		expect(frameDocument("<p/>", colors, true)).toContain("animation-iteration-count:1!important");
		expect(frameDocument("<p/>", colors, false)).not.toContain("animation-iteration-count");
	});

	it("opens a link elsewhere, which the sandbox refuses, so the frame keeps the drawing", () => {
		const doc = frameDocument('<a href="https://example.com">x</a>', colors, false);
		expect(doc).toContain('<base target="_blank">');
		expect(doc.indexOf('<base target="_blank">')).toBeLessThan(doc.indexOf("<a href"));
	});

	it("saves every drawing as a page behind the policy, an SVG as an image in it, under a safe name", () => {
		const file = savedFile({ ...svg, alt: 'say "a" & b' }, colors);
		expect(file.name).toBe("Load-web-1.html");
		expect(file.url.startsWith("data:text/html;")).toBe(true);
		const written = decodeURIComponent(file.url.slice(file.url.indexOf(",") + 1));
		expect(written).toContain(FRAME_POLICY);
		expect(written).toContain('alt="say &quot;a&quot; &amp; b"');
		expect(written).toContain(`src="${imageUrl(svg, colors, false)}">`);
		expect(written).not.toContain("<svg");
		const page = savedFile({ ...svg, kind: "html", source: "<p>x</p>", title: "..." }, colors);
		expect(page.name).toBe("drawing.html");
		expect(decodeURIComponent(page.url)).toContain("<p>x</p>");
	});
});
