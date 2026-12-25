/**
 * What a drawing costs to draw. An SVG image is drawn on the app's own thread, so a small file whose references multiply
 * (use, pattern, marker, mask...) freezes the app: what is drawn once every reference is expanded is counted, without
 * expanding anything. The limits were measured with the CPU slowed 6 times; at DRAWN_LIMIT the worst case blocks for
 * about half a second.
 */

/** Elements drawn, a long text or path counting as several. */
export const DRAWN_LIMIT = 5_000;
/** Filter steps painted: a shadow on one element is one or a few. */
const FILTER_LIMIT = 40;
/** Counts saturate here, so products of them stay ordinary numbers. */
const CAP = 1e9;

/** How often the browser draws what is referenced: a copy, once for the element, or for each element or vertex under it. */
export type RefUse = "copy" | "once" | "paint" | "marker";

export interface SvgNode {
	/** The local name. */
	name: string;
	/** Attribute values and text, in characters. */
	chars: number;
	/** Roughly the points of its own path, where markers are drawn. */
	vertices: number;
	children: SvgNode[];
	refs: { id: string; use: RefUse }[];
}

interface Cost {
	drawn: number;
	vertices: number;
	filters: number;
}

const add = (a: number, b: number) => Math.min(a + b, CAP);

/** Gradients draw nothing however often they are named. */
const targetsOf = (node: SvgNode, ids: ReadonlyMap<string, SvgNode>) =>
	node.refs.flatMap(({ id, use }) => {
		const target = ids.get(id);
		return target === undefined || /gradient$/i.test(target.name) ? [] : [{ target, use }];
	});

function costOf(node: SvgNode, ids: ReadonlyMap<string, SvgNode>, done: ReadonlyMap<SvgNode, Cost>): Cost {
	const own = /^fe(?!MergeNode$|Func|DistantLight$|PointLight$|SpotLight$)/.test(node.name) ? 1 : 0;
	const cost = { drawn: 1 + Math.floor(node.chars / 100), vertices: node.vertices, filters: own };
	const targets = targetsOf(node, ids);
	const copies = [...node.children, ...targets.filter((t) => t.use === "copy").map((t) => t.target)];
	for (const part of copies) {
		const inner = done.get(part)!;
		cost.drawn = add(cost.drawn, inner.drawn);
		cost.vertices = add(cost.vertices, inner.vertices);
		// A filter's steps are painted where it is used, not where it is written.
		if (part.name !== "filter") cost.filters = add(cost.filters, inner.filters);
	}
	const { drawn, vertices } = cost;
	for (const { target, use } of targets) {
		if (use === "copy") continue;
		const inner = done.get(target)!;
		const times = use === "once" ? 1 : use === "marker" ? vertices : drawn;
		cost.drawn = add(cost.drawn, times * inner.drawn);
		cost.filters = add(cost.filters, times * inner.filters);
	}
	return cost;
}

export function costProblem(root: SvgNode, ids: ReadonlyMap<string, SvgNode>): string | undefined {
	const done = new Map<SvgNode, Cost>();
	// Entered and not yet counted: the path from the root to the node at hand.
	const path = new Set<SvgNode>();
	const stack = [root];
	while (stack.length > 0) {
		const node = stack.at(-1)!;
		if (done.has(node)) {
			stack.pop();
		} else if (path.has(node)) {
			done.set(node, costOf(node, ids, done));
			path.delete(node);
			stack.pop();
		} else {
			path.add(node);
			for (const next of [...node.children, ...targetsOf(node, ids).map((t) => t.target)]) {
				if (path.has(next)) return "a reference leads back to itself";
				if (!done.has(next)) stack.push(next);
			}
		}
	}
	const { drawn, filters } = done.get(root)!;
	if (drawn > DRAWN_LIMIT) return `too much to draw: more than ${DRAWN_LIMIT} elements once every reference is expanded. Use fewer copies or simpler shapes`;
	if (filters > FILTER_LIMIT) return "too many filters to draw: filter fewer elements, or one group of them";
	return undefined;
}

/** The largest blur of an HTML element's filter, and of its box or text shadow, in px. */
const BLUR_MAX = 20;
const SHADOW_MAX = 100;
const SHADOWS = /(box-shadow|text-shadow)\s*:([^;{}"'<>]*)|(blur|drop-shadow)\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/gi;
/** What holds numbers but no length: colours and the names of variables. */
const NOT_LENGTHS = /#[\da-f]+|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\((?:[^()]|\([^()]*\))*\)|--[\w-]+/gi;

/** Where CSS takes a declaration, so that the same words in a text stay words. */
const DECLARATION = /[{};]|style\s*=\s*["']?|^/gi;
/**
 * Layout whose time multiplies with every level of nesting. A limit on the depth would not do: short chains side by side
 * are already too slow.
 */
const SLOW_LAYOUT = [
	// Every column property but the gap and the rule, so that a new one is covered.
	[/(?:-webkit-)?(?:columns|column-(?!gap|rule)[a-z-]+)/iy, "CSS columns are too slow to draw: use grid or flex"],
	[/position-try(?:-fallbacks)?/iy, "CSS position fallbacks are too slow to draw: give one position"],
] as const;

/**
 * For each position, where the blanks and finished comments that start there end. Read once, from the end: a pattern
 * would read to the end again from every place before an unfinished comment.
 */
function gapEnds(css: string): Int32Array {
	const ends = new Int32Array(css.length + 1);
	ends[css.length] = css.length;
	// The first "*/" that can close a comment opened at `at`.
	let close = -1;
	for (let at = css.length - 1; at >= 0; at--) {
		if (css.startsWith("*/", at + 2)) close = at + 2;
		if (/\s/.test(css[at]!)) ends[at] = ends[at + 1]!;
		else ends[at] = close >= 0 && css.startsWith("/*", at) ? ends[close + 2]! : at;
	}
	return ends;
}

/** Whether a property of that name is declared, with blanks or comments before it and before its colon. */
function declares(css: string, ends: Int32Array, property: RegExp): boolean {
	for (const before of css.matchAll(DECLARATION)) {
		property.lastIndex = ends[before.index + before[0].length]!;
		if (property.test(css) && css[ends[property.lastIndex]!] === ":") return true;
	}
	return false;
}

/** CSS that costs much to lay out or paint: columns, position fallbacks, large blurs and shadows. */
export function slowCss(css: string): string | undefined {
	if (/backdrop-filter/i.test(css)) return "backdrop-filter is too slow to draw";
	const ends = gapEnds(css);
	const layout = SLOW_LAYOUT.find(([property]) => declares(css, ends, property));
	if (layout) return layout[1];
	for (const [, , shadow, , blur] of css.matchAll(SHADOWS)) {
		const max = shadow === undefined ? BLUR_MAX : SHADOW_MAX;
		for (const [, number, unit] of (shadow ?? blur ?? "").replace(NOT_LENGTHS, " ").matchAll(/(\d*\.?\d+(?:e\+?\d+)?)([a-z%]*)/gi)) {
			// A unit that is not px is taken for a font size or more.
			if (Number(number) * (unit === "" || unit!.toLowerCase() === "px" ? 1 : 16) > max) return `a blur or shadow is too large to draw: at most ${BLUR_MAX}px for a blur, ${SHADOW_MAX}px for a shadow`;
		}
	}
	return undefined;
}
