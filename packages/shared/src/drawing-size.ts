/**
 * The size of a drawing's box in the chat, read from the call's arguments. Apart from the checks (drawing.ts), so the app
 * reserves the box before the card's code loads and the chat never jumps.
 */

/** The `height` an HTML drawing may ask for, in px: the locked frame cannot be measured from outside. */
export const DRAWING_HEIGHT = { min: 80, default: 280, max: 600 } as const;

/** An SVG's width to height ratio, or a fixed height in px. */
export type DrawingBox = { ratio: number } | { height: number };

export const isDrawingHeight = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= DRAWING_HEIGHT.min && value <= DRAWING_HEIGHT.max;

/** The attributes of the first `<svg>` start tag, and one of them. */
const ROOT_TAG = /<(?:[\w.-]+:)?svg((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)/;
const ATTRIBUTE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export function drawingBox(args: unknown): DrawingBox {
	const { svg, html, height } = (args !== null && typeof args === "object" ? args : {}) as Record<string, unknown>;
	if (typeof svg === "string") {
		const root = ROOT_TAG.exec(svg.replace(/<!--[\s\S]*?(?:-->|$)/g, ""))?.[1] ?? "";
		const found = [...root.matchAll(ATTRIBUTE)].find((attribute) => attribute[1] === "viewBox");
		const viewBox = found?.[2] ?? found?.[3] ?? "";
		const [, , width = 0, tall = 0] = viewBox.trim().split(/[\s,]+/).map(Number);
		if (width > 0 && tall > 0) return { ratio: width / tall };
	}
	return { height: typeof html === "string" && isDrawingHeight(height) ? height : DRAWING_HEIGHT.default };
}
