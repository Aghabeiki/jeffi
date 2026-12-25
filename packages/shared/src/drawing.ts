/**
 * A drawing the agent shows in the chat (the `show` tool): its limits and what is refused. The server refuses with these
 * messages and the web app checks again before it renders (a transcript may come from an import). This is not a
 * sanitiser: what is shown and saved is isolated by the browser (an image, or a locked frame); what is refused here is
 * useless there, able to reach the network around the frame's policy, or too slow to draw (drawing-cost.ts).
 * An SVG holds no HTML: it is drawn on the app's own thread, and no list of CSS words bounds what HTML layout costs.
 */
import { costProblem, DRAWN_LIMIT, type RefUse, slowCss, type SvgNode } from "./drawing-cost.ts";
import { DRAWING_HEIGHT, isDrawingHeight } from "./drawing-size.ts";

/** The drawing stays in the call's arguments, so in the model's context until compaction. */
export const DRAWING_MAX_BYTES = 40_000;
const TITLE_MAX = 120;
const ALT_MAX = 1_000;

export interface Drawing {
	title: string;
	alt: string;
	kind: "svg" | "html";
	source: string;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const XHTML_NS = "http://www.w3.org/1999/xhtml";
const NO_HTML = "HTML is not allowed in an SVG (<foreignObject> or XHTML elements): use <text> with <tspan> lines, or send the drawing as html";
/** The prefixes XML declares by itself. */
const PREDECLARED: ReadonlyMap<string, string> = new Map([["xml", ""], ["xmlns", ""]]);
const NAME = String.raw`[\p{L}_:][\p{L}\p{M}\p{N}_.:\-]*`;
/** One piece of XML markup or text; the groups: comment, CDATA, processing instruction, DOCTYPE, end tag name, start tag name, text. */
const TOKEN = new RegExp(String.raw`<!--((?:[^-]|-(?!-))*)-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?([\s\S]*?)\?>|<(!)|</(${NAME})\s*>|<(${NAME})|([^<]+)`, "uy");
const ATTRIBUTE = new RegExp(String.raw`\s+(${NAME})\s*=\s*(?:"([^<"]*)"|'([^<']*)')`, "uy");
const TAG_END = /\s*(\/?)>/y;
const BAD_ENTITY = /&(?!(?:amp|lt|gt|quot|apos|#\d{1,7}|#x[\da-fA-F]{1,6});)/;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/; // eslint-disable-line no-control-regex

const SVG_BLOCKED = new Set(["script", "link", "meta", "iframe", "object", "embed"]);
const SVG_SLOW = new Set(["feturbulence", "femorphology", "feconvolvematrix"]);
const ANIMATION = new Set(["animate", "animatetransform", "animatemotion", "animatecolor", "set"]);
const NO_ANIMATION = "SVG animation elements are not allowed: use CSS animation";
/** A data: URL of anything but a raster image or a font may be an SVG, which hides what it costs to draw. */
const DATA_OK = String.raw`(?:image\/(?:png|jpe?g|gif|webp|avif)[;,]|font\/|application\/(?:x-)?font)`;
const OUTSIDE_URL = new RegExp(String.raw`@import|image-set\(|url\(\s*(?!["']?(?:#|data:${DATA_OK}))`, "i");
const OTHER_DATA = new RegExp(String.raw`data:(?!${DATA_OK})`, "i");
const NOT_LOADED = "nothing is loaded from outside: url() must be a #fragment, or a data: URL of an image or a font";
/** The CSS that hands a reference down to other elements, out of the count's sight. */
const HANDED_DOWN = /(?:^|[;{\s/])(?:all|filter|mask[\w-]*|clip-path|marker[\w-]*)\s*:(?:\s*inherit|[^;{}:]*var\()/i;
const FILTER_FUNCTION = /(?:blur|drop-shadow)\s*\(/i;
const NO_FILTER_FUNCTION = 'CSS filter functions are not allowed here: use an SVG <filter> with filter="url(#id)"';
const URL_REF = String.raw`url\(\s*(?:["']\s*)?#([^"')]*)`;
/** Each a `url(#id)` (its id in the second group), in a style also each property name (in the first). */
const URL_PART = new RegExp(`(?!)()|${URL_REF}`, "gi");
// A name is read only from its start, or a long one would be read again from each of its characters.
const STYLE_PART = new RegExp(String.raw`(?<![-a-z])([-a-z]+)(?:\s|\/\*[^*]*\*\/)*:|${URL_REF}`, "gi");
/** A blur of this share of the viewBox's larger side is the most a filter may do. */
const DEVIATION_SHARE = 0.025;

/** The named references that can spell CSS or a URL. */
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":", Tab: "\t", NewLine: "\n", sol: "/", ast: "*", bsol: "\\", lpar: "(" };
const REFERENCE = new RegExp(`&(?:#[xX]([\\da-fA-F]+);?|#(\\d+);?|(${Object.keys(ENTITIES).join("|")});)`, "g");
/** HTML also reads a numbered reference without its `;` (XML that has one is refused before). */
const decode = (value: string) =>
	value.replace(REFERENCE, (_m, hex?: string, decimal?: string, name?: string) =>
		name === undefined ? String.fromCodePoint(Math.min(Number.parseInt(hex ?? decimal!, hex ? 16 : 10), 0x10ffff)) : ENTITIES[name]!,
	);

/** The id a #fragment names, as the browser reads a URL: without tabs, line breaks and the spaces around. */
const fragment = (text: string) => text.replace(/[\t\n\r]/g, "").trim();

const refUse = (property: string): RefUse => (/^(?:filter|mask|clip-path)/i.test(property) ? "once" : /^marker/i.test(property) ? "marker" : "paint");

/** The references of one attribute, and how often each is drawn. */
function refsOf(element: string, name: string, value: string): SvgNode["refs"] {
	const local = name.slice(name.indexOf(":") + 1);
	const text = decode(value);
	if (local === "href") {
		const to = fragment(text);
		return to.startsWith("#") && /^(?:use|feImage|pattern|filter)$/.test(element) ? [{ id: to.slice(1), use: "copy" }] : [];
	}
	// In a style the property before the url() says how it is used; read in one pass, however many there are.
	let property = local;
	const refs: SvgNode["refs"] = [];
	for (const [, declared, id] of text.matchAll(local === "style" ? STYLE_PART : URL_PART)) {
		if (declared !== undefined) property = declared;
		else refs.push({ id: fragment(id!), use: refUse(property) });
	}
	return refs;
}

function attributeProblem(element: string, name: string, value: string): string | undefined {
	const local = name.slice(name.indexOf(":") + 1).toLowerCase();
	const decoded = decode(value);
	const text = decoded.replace(/\s/g, "").toLowerCase();
	if (/^on/i.test(name) || text.startsWith("javascript:")) return "scripts are not allowed: use CSS animation";
	if ((local === "href" || local === "src") && text !== "" && !text.startsWith("#") && !text.startsWith("data:") && element !== "a")
		return `nothing is loaded from outside: ${name} must be a #fragment or a data: URL`;
	if (["href", "src", "srcset", "poster", "background"].includes(local) && element !== "a" && OTHER_DATA.test(text)) return "a data: URL must be a PNG, JPEG, GIF, WebP or AVIF image";
	if (OUTSIDE_URL.test(decoded)) return NOT_LOADED;
	if (name === "xml:id") return "use id, not xml:id";
	if (local === "primitiveunits") return "primitiveUnits is not allowed";
	// A backslash escape would hide a url() or a property from these checks.
	if (decoded.includes("\\") && (local === "style" || decoded.includes("("))) return "CSS escapes are not allowed: write the character itself";
	if (/url\(\s*(?:["']\s*)?#[^"')(%]*%/i.test(decoded) || (local === "href" && text.startsWith("#") && text.includes("%"))) return "a #fragment must not be percent-encoded";
	if ((/^(?:filter|mask|clip-path)$/.test(local) && text === "inherit") || (local === "style" && HANDED_DOWN.test(decoded))) return "filter, mask, clip-path and marker take no inherit or var()";
	if (FILTER_FUNCTION.test(decoded) && (local === "style" || local === "filter")) return NO_FILTER_FUNCTION;
	return slowCss(local === "style" ? decoded : "");
}

/** What a <style> sheet may not hold: it applies to elements the count cannot tell. */
function sheetProblem(css: string): string | undefined {
	if (OUTSIDE_URL.test(css)) return NOT_LOADED;
	if (css.includes("\\")) return "CSS escapes are not allowed: write the character itself";
	if (/filter(?:\s|\/\*[^*]*\*\/)*:/i.test(css) || FILTER_FUNCTION.test(css)) return 'filters are not allowed in <style>: put filter="url(#id)" on the element';
	if (HANDED_DOWN.test(css)) return "filter, mask, clip-path and marker take no inherit or var()";
	return slowCss(css);
}

interface SvgScan {
	/** Where the root element's start tag ends (a style of the app's goes there). */
	rootEnd: number;
}

/** A well-formedness check of an SVG file (an image that is not well formed shows nothing), and of what it holds. */
export function scanSvg(source: string): SvgScan | string {
	const open: { name: string; namespaces: ReadonlyMap<string, string>; node: SvgNode }[] = [];
	const ids = new Map<string, SvgNode>();
	const sheets: string[] = [];
	let root: SvgNode | undefined;
	let rootEnd = -1;
	let count = 0;
	let deviationMax = 0;
	let at = source.startsWith("\ufeff") ? 1 : 0;
	const fail = (why: string) => `the SVG cannot be read (${why}, near character ${at})`;
	while (at < source.length) {
		TOKEN.lastIndex = at;
		const token = TOKEN.exec(source);
		if (token === null) return fail("broken markup");
		const [whole, , cdata, instruction, doctype, closing, opening, text] = token;
		at += whole.length;
		// A style sheet instruction would style the image from outside its elements.
		if (instruction !== undefined && !/^xml\s/.test(instruction)) return fail("only the <?xml ?> instruction");
		const parent = open.at(-1);
		const content = cdata ?? text;
		if (content !== undefined && parent !== undefined) {
			parent.node.chars += content.length;
			if (parent.node.name === "style") sheets[sheets.length - 1] += cdata ?? decode(content);
		}
		if (doctype !== undefined) return fail("a DOCTYPE or an unfinished comment");
		if (text !== undefined) {
			if (BAD_ENTITY.test(text)) return fail("an unknown entity or a bare &");
			if (open.length === 0 && text.trim() !== "") return fail("text outside <svg>");
		} else if (closing !== undefined) {
			if (open.pop()?.name !== closing) return fail(`</${closing}> closes nothing`);
		} else if (opening !== undefined) {
			if (open.length === 0 && rootEnd >= 0) return fail("more than one root element");
			const attributes = new Map<string, string>();
			for (;;) {
				ATTRIBUTE.lastIndex = at;
				const attribute = ATTRIBUTE.exec(source);
				if (attribute === null) break;
				const name = attribute[1]!;
				const value = attribute[2] ?? attribute[3] ?? "";
				if (attributes.has(name)) return fail(`${name} twice`);
				if (BAD_ENTITY.test(value)) return fail("an unknown entity or a bare &");
				attributes.set(name, value);
				at = ATTRIBUTE.lastIndex;
			}
			TAG_END.lastIndex = at;
			const end = TAG_END.exec(source);
			if (end === null) return fail(`<${opening}> is not finished`);
			at = TAG_END.lastIndex;
			const inherited = open.at(-1)?.namespaces ?? PREDECLARED;
			// `xmlns` declares the default, under the empty prefix.
			const declared = [...attributes].filter(([name]) => name === "xmlns" || name.startsWith("xmlns:")).map(([name, value]) => [name.slice(6), decode(value)] as const);
			const namespaces = declared.length === 0 ? inherited : new Map([...inherited, ...declared]);
			for (const name of [opening, ...attributes.keys()]) {
				const colon = name.indexOf(":");
				if (colon >= 0 && !namespaces.has(name.slice(0, colon))) return fail(`the prefix of ${name} is not declared`);
			}
			const colon = opening.indexOf(":");
			const element = opening.slice(colon + 1);
			const lower = element.toLowerCase();
			const namespace = namespaces.get(opening.slice(0, Math.max(colon, 0)));
			if (lower === "foreignobject" || namespace === XHTML_NS) return NO_HTML;
			if (SVG_BLOCKED.has(lower)) return `<${element}> is not allowed in a drawing`;
			if (ANIMATION.has(lower)) return NO_ANIMATION;
			if (SVG_SLOW.has(lower)) return `<${element}> is too slow to draw`;
			if (parent?.node.name === "style") return fail("an element inside <style>");
			// More than this cannot pass the count; no need to read on.
			if (++count > DRAWN_LIMIT) return `too much to draw: more than ${DRAWN_LIMIT} elements`;
			const node: SvgNode = { name: element, chars: 0, vertices: 1, children: [], refs: [] };
			parent?.node.children.push(node);
			if (element === "style") sheets.push("");
			for (const [name, value] of attributes) {
				node.chars += value.length;
				if (name === "d" || name === "points") node.vertices += Math.floor(value.length / 4);
				node.refs.push(...refsOf(element, name, value));
				const problem = attributeProblem(element, name, value);
				if (problem !== undefined) return problem;
			}
			// The first of two elements with one id is the one the browser takes.
			const id = attributes.get("id");
			if (id !== undefined && !ids.has(decode(id))) ids.set(decode(id), node);
			const deviation = attributes.get("stdDeviation");
			if (deviation !== undefined && decode(deviation).trim().split(/[\s,]+/).some((n) => !(Number(n) <= deviationMax)))
				return `stdDeviation is too large to draw: at most ${DEVIATION_SHARE * 100}% of the viewBox`;
			if (open.length === 0) {
				root = node;
				const [, , width = 0, height = 0] = decode(attributes.get("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
				deviationMax = (Math.max(width, height) || 300) * DEVIATION_SHARE;
				if (element !== "svg" || namespace !== SVG_NS) return `the root element must be <svg xmlns="${SVG_NS}">`;
				rootEnd = at;
			}
			if (end[1] !== "/") open.push({ name: opening, namespaces, node });
		}
	}
	if (root === undefined) return fail("no <svg> element");
	if (open.length > 0) return fail(`<${open.at(-1)!.name}> is never closed`);
	for (const css of sheets) {
		const problem = sheetProblem(css);
		if (problem !== undefined) return problem;
		for (const [, , id] of css.matchAll(URL_PART)) {
			const target = ids.get(fragment(id!));
			if (target !== undefined && !/gradient$/i.test(target.name)) return "a <style> may name only gradients in url(): put mask, pattern, marker or clip-path on the element";
		}
	}
	return costProblem(root, ids) ?? { rootEnd };
}

/** The elements of HTML that draw others again, or hold a document of their own; their cost cannot be counted there. */
const HTML_COPIES = /<(?:[\w-]+:)?(use|pattern|marker|mask|filter|feimage|clippath|iframe|frame|object|embed)[\s/>]/i;
const HTML_ANIMATION = /<(?:[\w-]+:)?(?:animate|animateTransform|animateMotion|animateColor|set)[\s/>]/i;
/** Only what reads as a data: URL, so that words like "data: 5" stay words. */
const HTML_DATA = new RegExp(String.raw`data:(?=\s*(?:[\w.+-]+\/[\w.+-]*)?[;,])(?!\s*${DATA_OK})`, "i");

function htmlProblem(source: string): string | undefined {
	const tags = source.match(/<[a-z]/gi)?.length ?? 0;
	if (!/<[a-z][^<]*>/i.test(source)) return "the HTML holds no element";
	if (tags > DRAWN_LIMIT) return `too much to draw: more than ${DRAWN_LIMIT} elements`;
	if (/<script[\s/>]/i.test(source)) return "scripts are not allowed: use CSS animation";
	// A preconnect or prefetch link reaches the network whatever the frame's policy says; a refresh leaves a saved file.
	if (/<link[\s/>]/i.test(source)) return "<link> is not allowed: put the CSS in a <style> element";
	if (/http-equiv/i.test(source)) return "<meta http-equiv> is not allowed";
	if (HTML_ANIMATION.test(source)) return NO_ANIMATION;
	const copies = HTML_COPIES.exec(source);
	if (copies) return `<${copies[1]}> is not allowed in HTML: draw it as svg`;
	const text = decode(source);
	if (text.includes("\\")) return "backslash escapes are not allowed: write the character itself";
	if (HTML_DATA.test(text.replace(/[\t\n\r]/g, ""))) return "a data: URL must be a PNG, JPEG, GIF, WebP or AVIF image";
	// A <style> is read as written, a style attribute decoded.
	return slowCss(source) ?? slowCss(text);
}

/** The drawing a `show` call describes, or why it is refused. */
export function drawingFrom(args: unknown): Drawing | { problem: string } {
	const { title, alt, svg, html, height } = (args !== null && typeof args === "object" ? args : {}) as Record<string, unknown>;
	const problem = (why: string) => ({ problem: why });
	if (typeof title !== "string" || title.trim() === "" || title.length > TITLE_MAX) return problem(`title is required (at most ${TITLE_MAX} characters)`);
	if (typeof alt !== "string" || alt.trim() === "" || alt.length > ALT_MAX) return problem(`alt is required: say in words what the drawing shows (at most ${ALT_MAX} characters)`);
	const hasSvg = typeof svg === "string" && svg.trim() !== "";
	const hasHtml = typeof html === "string" && html.trim() !== "";
	if (hasSvg === hasHtml) return problem("give exactly one of svg or html");
	const source = ((hasSvg ? svg : html) as string).trim();
	const bytes = new TextEncoder().encode(source).length;
	if (bytes > DRAWING_MAX_BYTES) return problem(`the drawing is ${Math.ceil(bytes / 1000)} KB; the limit is ${DRAWING_MAX_BYTES / 1000} KB. Draw it with fewer points or simpler shapes`);
	if (hasHtml && height !== undefined && !isDrawingHeight(height)) return problem(`height must be a whole number from ${DRAWING_HEIGHT.min} to ${DRAWING_HEIGHT.max}`);
	// A lone surrogate cannot go into a URL.
	if (CONTROL.test(source) || /\p{Surrogate}/u.test(source)) return problem("the drawing holds characters that are not text");
	const found = hasSvg ? scanSvg(source) : htmlProblem(source);
	if (typeof found === "string") return problem(found);
	return { title: title.trim(), alt: alt.trim(), kind: hasSvg ? "svg" : "html", source };
}
