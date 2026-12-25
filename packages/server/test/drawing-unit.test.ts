/** The `show` tool's checks (@jeffi/shared drawing.ts), who may call it (guard/actor.ts), and what of a call being written is sent. */
import { DRAWING_MAX_BYTES, drawingFrom, scanSvg } from "@jeffi/shared/drawing";
import { DRAWING_HEIGHT, drawingBox } from "@jeffi/shared/drawing-size";
import { describe, expect, it } from "vitest";
import { buildLive, CallIndex } from "../src/api/mapping.ts";
import { checkActor } from "../src/guard/actor.ts";
import { createShowExtension } from "../src/tools/show.ts";

const NS = "http://www.w3.org/2000/svg";
const svg = (body: string, root = "") => `<svg xmlns="${NS}" viewBox="0 0 10 10"${root}>${body}</svg>`;
const problem = (args: Record<string, unknown>) => {
	const found = drawingFrom({ title: "T", alt: "words", ...args });
	return "problem" in found ? found.problem : undefined;
};

describe("drawing checks", () => {
	it("takes an ordinary SVG and HTML", () => {
		const rich = `<?xml version="1.0"?><!-- c -->${svg(`<style>.a{fill:url(#g)}</style><defs><linearGradient id="g"/></defs><a href="https://example.com"><text x="1">1 &lt; 2 &#38; 3</text></a><use xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="#g"/><image href="data:image/png;base64,AA=="/><style><![CDATA[ text { fill: red; animation: a 1s } ]]></style>`)}`;
		expect(problem({ svg: rich })).toBeUndefined();
		expect(problem({ html: "<style>td{padding:2px}</style><table><tr><td>a &amp; b</td></tr></table>" })).toBeUndefined();
	});

	it("needs a title, a text alternative and exactly one source", () => {
		expect(problem({ svg: svg(""), title: " " })).toMatch(/title is required/);
		expect(problem({ svg: svg(""), alt: undefined })).toMatch(/alt is required/);
		expect(problem({})).toMatch(/exactly one/);
		expect(problem({ svg: svg(""), html: "<p>x</p>" })).toMatch(/exactly one/);
	});

	it("caps the title and the text alternative", () => {
		expect(problem({ svg: svg(""), title: "t".repeat(120) })).toBeUndefined();
		expect(problem({ svg: svg(""), title: "t".repeat(121) })).toMatch(/title is required \(at most 120/);
		expect(problem({ svg: svg(""), alt: "a".repeat(1_000) })).toBeUndefined();
		expect(problem({ svg: svg(""), alt: "a".repeat(1_001) })).toMatch(/alt is required.*at most 1000/);
	});

	it("caps the size in bytes, and refuses what is not text", () => {
		expect(DRAWING_MAX_BYTES).toBe(40_000);
		expect(problem({ html: `<p>${"é".repeat(DRAWING_MAX_BYTES / 2)}</p>` })).toMatch(/the limit is 40 KB. Draw it with fewer points or simpler shapes/);
		expect(problem({ html: `<p>${"x".repeat(DRAWING_MAX_BYTES - 7)}</p>` })).toBeUndefined();
		expect(problem({ html: "<p>\u0000</p>" })).toMatch(/not text/);
		expect(problem({ svg: svg("<text>\ud800</text>") })).toMatch(/not text/);
		expect(problem({ html: "just words" })).toMatch(/no element/);
	});

	it.each([
		["unclosed", `<svg xmlns="${NS}"><g>`, /never closed/],
		["crossed", svg("<g><a></g></a>"), /closes nothing/],
		["unquoted attribute", svg("<rect width=1/>"), /is not finished/],
		["attribute twice", svg('<rect x="1" x="2"/>'), /x twice/],
		["bare ampersand", svg("<text>a & b</text>"), /bare &/],
		["html entity", svg("<text>&nbsp;</text>"), /unknown entity/],
		["doctype", `<!DOCTYPE svg>${svg("")}`, /DOCTYPE/],
		["two roots", svg("") + svg(""), /more than one root/],
		["no namespace", "<svg><rect/></svg>", /the root element must be/],
		["not svg", `<div xmlns="${NS}"></div>`, /the root element must be/],
		["undeclared prefix", svg('<use xlink:href="#a"/>'), /not declared/],
		["script", svg("<script>alert(1)</script>"), /<script> is not allowed/],
		["prefixed script", svg('<s:script xmlns:s="http://www.w3.org/2000/svg"/>'), /is not allowed/],
		["handler", svg("", ' onload="x()"'), /scripts are not allowed/],
		["javascript link", svg('<a href="&#106;avascript:x()"><rect/></a>'), /scripts are not allowed/],
		["animation", svg('<rect><animate attributeName="x" dur="1s"/></rect>'), /use CSS animation/],
		["set", svg('<a><set attributeName="href" to="x"/></a>'), /use CSS animation/],
		["motion", svg('<s:animateMotion xmlns:s="http://www.w3.org/2000/svg"/>'), /use CSS animation/],
		["a stylesheet instruction", `<?xml-stylesheet href="data:text/css,x"?>${svg("")}`, /only the <\?xml/],
		["outside image", svg('<image href="https://x.example/a.png"/>'), /nothing is loaded from outside/],
		["outside use", svg('<use href="https://x.example/a.svg#i"/>'), /nothing is loaded from outside/],
		["outside url()", svg('<rect fill="url(https://x.example/a)"/>'), /nothing is loaded from outside/],
		["import", svg('<style>@import "https://x.example/a.css";</style>'), /nothing is loaded from outside/],
		["import in CDATA", svg('<style><![CDATA[@import "https://x.example/a.css";]]></style>'), /nothing is loaded from outside/],
		["a url() split by a comment", svg('<style>rect{fill:u<!---->rl(https://x.example/a)}</style>'), /nothing is loaded from outside/],
		["an SVG inside", svg('<image href="data:image/svg+xml,%3Csvg/%3E"/>'), /must be a PNG/],
		["an SVG inside CSS", svg('<rect style="mask:url(data:image/svg+xml,x)"/>'), /nothing is loaded from outside/],
		["foreignObject", svg("<foreignObject/>"), /use <text> with <tspan> lines, or send the drawing as html/],
		["foreignObject in another spelling", svg("<g><FOREIGNobject></FOREIGNobject></g>"), /HTML is not allowed/],
		["foreignObject with a prefix", svg(`<s:foreignObject xmlns:s="${NS}"/>`), /HTML is not allowed/],
		["an XHTML element", svg('<div xmlns="http://www.w3.org/1999/xhtml">x</div>'), /HTML is not allowed/],
		["an XHTML prefix", svg("<g><h:div/></g>", ' xmlns:h="http://www.w3.org/1999/xhtml"'), /HTML is not allowed/],
		["an XHTML namespace written as references", svg('<g xmlns="&#104;ttp://www.w3.org/1999/xhtml"><p/></g>'), /HTML is not allowed/],
		["an inherited XHTML namespace", svg('<h:g xmlns="http://www.w3.org/1999/xhtml" xmlns:h="http://www.w3.org/2000/svg"><p/></h:g>'), /HTML is not allowed/],
	])("refuses an SVG with %s", (_name, source, why) => {
		expect(problem({ svg: source })).toMatch(why);
	});

	it.each([
		["a script", "<p>x</p><SCRIPT>1</SCRIPT>", /scripts are not allowed/],
		["a preconnect link", '<link rel="preconnect" href="https://x.example"><p>x</p>', /<link> is not allowed/],
		["a refresh", '<meta content="0;url=https://x.example" HTTP-EQUIV=refresh><p>x</p>', /http-equiv/],
	])("refuses HTML with %s", (_name, source, why) => {
		expect(problem({ html: source })).toMatch(why);
	});

	it("reads a large flat SVG quickly and says where the root's start tag ends", () => {
		const source = svg('<path d="M0 0L1 1"/>'.repeat(4_900));
		const found = scanSvg(source);
		expect(typeof found).toBe("object");
		expect(source.slice(0, (found as { rootEnd: number }).rootEnd)).toMatch(/^<svg [^>]+>$/);
	});
});

/** `levels` groups, each `per` copies of the one below: per to the power of levels leaves. */
const bomb = (levels: number, per: number) => {
	let defs = '<g id="l0"><rect width="1" height="1"/></g>';
	for (let i = 1; i <= levels; i++) defs += `<g id="l${i}">${`<use href="#l${i - 1}"/>`.repeat(per)}</g>`;
	return `<defs>${defs}</defs><use href="#l${levels}"/>`;
};
/** The same through an effect each element names, from an attribute. */
const nested = (element: string, attribute: string, levels: number) => {
	let out = `<${element} id="p0"><rect/></${element}>`;
	for (let i = 1; i <= levels; i++) out += `<${element} id="p${i}">${`<rect ${attribute}="url(#p${i - 1})"/>`.repeat(10)}</${element}>`;
	return `${out}<rect ${attribute}="url(#p${levels})"/>`;
};
const many = (body: string, n: number) => body.repeat(n);
const TOO_MUCH = /too much to draw/;

describe("what a drawing costs to draw", () => {
	it.each([
		["nested use", bomb(6, 10), TOO_MUCH],
		["a billion copies and more, without overflow", bomb(400, 3), TOO_MUCH],
		["nested use by xlink:href", bomb(5, 10).replaceAll("href=", 'xmlns:x="http://www.w3.org/1999/xlink" x:href='), TOO_MUCH],
		["references written as entities", bomb(5, 10).replaceAll('href="#', 'href="&#35;'), TOO_MUCH],
		["nested masks", nested("mask", "mask", 5), TOO_MUCH],
		["nested patterns", nested("pattern", "fill", 5), TOO_MUCH],
		["nested patterns through style", nested("pattern", "style", 5).replace(/style="url\(#(p\d)\)"/g, 'style="fill: url(&quot;#$1&quot;)"'), TOO_MUCH],
		["nested clip paths", nested("clipPath", "clip-path", 5), TOO_MUCH],
		["nested markers", nested("marker", "marker-end", 5), TOO_MUCH],
		["a marker at every point of a long path", `<marker id="m">${many("<rect/>", 20)}</marker><path marker-mid="url(#m)" d="M0 0${many(" 9 9 1 1", 300)}"/>`, TOO_MUCH],
		["a pattern on a group of many", `<pattern id="p">${many("<rect/>", 99)}</pattern><g fill="url(#p)">${many("<rect/>", 99)}</g>`, TOO_MUCH],
		["a pattern inheriting another", `<pattern id="p">${many("<rect/>", 900)}</pattern><pattern id="q" href="#p"/>${many('<rect fill="url(#q)"/>', 9)}`, TOO_MUCH],
		["a long text, copied", `<text id="t">${many("word ", 2_000)}</text>${many('<use href="#t"/>', 99)}`, TOO_MUCH],
		["too many elements", many("<g/>", 5_001), TOO_MUCH],
		["a use of itself", '<g id="a"><use href="#a"/></g>', /leads back to itself/],
		["masks of each other", '<mask id="a"><rect mask="url(#b)"/></mask><mask id="b"><rect mask="url(#a)"/></mask>', /leads back to itself/],
		["a pattern handed out by a style sheet", '<style>rect{fill:url(#p)}</style><pattern id="p"/><rect/>', /may name only gradients/],
		["a mask inherited", '<mask id="m"/><g mask="url(#m)"><rect mask="inherit"/></g>', /no inherit or var/],
		["a mask in a variable", '<g style="--m:url(#m)"><style>rect{mask:var(--m)}</style></g>', /no inherit or var/],
		["a filter in a style sheet", "<style>rect{filter:url(#f)}</style>", /filters are not allowed in <style>/],
		["an escaped url()", '<rect mask="u\\72l(#m)"/>', /CSS escapes/],
		["a percent-encoded id", '<use href="#%61"/>', /percent-encoded/],
		["a CSS blur", '<rect style="filter:blur(500px)"/>', /CSS filter functions/],
		["a huge blur", '<filter id="f"><feGaussianBlur stdDeviation="90"/></filter>', /stdDeviation is too large/],
		["a blur by bounding box", '<filter id="f" primitiveUnits="objectBoundingBox"/>', /primitiveUnits/],
		["turbulence", "<filter><feTurbulence/></filter>", /too slow to draw/],
		["morphology", "<filter><feMorphology/></filter>", /too slow to draw/],
		["many filtered elements", `<filter id="f"><feOffset/><feGaussianBlur stdDeviation="0.1"/></filter>${many('<rect filter="url(#f)"/>', 21)}`, /too many filters/],
		["a filter with many steps", `<filter id="f">${many("<feOffset/>", 41)}</filter><rect filter="url(#f)"/>`, /too many filters/],
	])("refuses %s", (_name, body, why) => {
		const source = svg(body);
		expect(source.length).toBeLessThan(DRAWING_MAX_BYTES);
		expect(problem({ svg: source })).toMatch(why);
	});

	it("takes references in ordinary amounts", () => {
		const usual = `<style>.a{fill:url(#g)}</style><defs><linearGradient id="g"><stop offset="0"/></linearGradient><filter id="f"><feGaussianBlur stdDeviation="0.2"/><feOffset dx="1"/><feMerge><feMergeNode/><feMergeNode/></feMerge></filter><marker id="m"><path d="M0 0L5 5"/></marker><pattern id="p"><path d="M0 0L5 5"/></pattern><g id="dot"><circle r="1"/></g></defs>${many('<use href="#dot"/>', 400)}<g filter="url(#f)">${many('<rect fill="url(#g)"/>', 300)}</g>${many('<path fill="url(#p)" marker-end="url(#m)" d="M0 0L9 9"/>', 50)}`;
		expect(problem({ svg: svg(usual) })).toBeUndefined();
	});

	it("bounds HTML, where references cannot be followed", () => {
		for (const element of ["use", "pattern", "marker", "mask", "filter", "feImage", "clipPath", "iframe", "object", "embed"]) expect(problem({ html: `<svg><${element} id="a"></svg>` }), element).toMatch(/draw it as svg/);
		expect(problem({ html: "<svg><rect><ANIMATE attributeName=x></rect></svg>" })).toMatch(/use CSS animation/);
		expect(problem({ html: "<b>".repeat(5_001) })).toMatch(TOO_MUCH);
		expect(problem({ html: '<img src="data:image/svg+xml,x">' })).toMatch(/must be a PNG/);
		expect(problem({ html: '<img src="data&colon;image/s&#10;vg+xml,x">' })).toMatch(/must be a PNG/);
		expect(problem({ html: "<style>p{background:u\\72l(x)}</style><p>x</p>" })).toMatch(/backslash/);
		for (const css of ["box-shadow:0 0 500px red", "text-shadow:0 0 9em red", "filter:blur(21px)", "filter:drop-shadow(0 0 30px #000)", "backdrop-filter:blur(1px)"])
			expect(problem({ html: `<p style="${css}">x</p>` }), css).toMatch(/too (large|slow) to draw/);
		const usual = '<style>p{box-shadow:0 1px 3px rgba(200,200,200,.5), 0 0 0 1px #123456;text-shadow:0 0 var(--c900) color-mix(in srgb, currentColor 40%, transparent);filter:drop-shadow(0 4px 6px rgb(0 0 0 / 20%))}</style><p>data: 5, 900 kWh</p><img src="data:image/png;base64,AA==">';
		expect(problem({ html: usual })).toBeUndefined();
	});
});

describe("layout that multiplies with nesting", () => {
	const inDrawing = (css: string) => [
		{ html: `<div style="${css}">x</div>` },
		{ html: `<style>div{color:red;${css}}</style><div>x</div>` },
		{ svg: svg(`<g style="${css}"/>`) },
		{ svg: svg(`<style>div{${css}}</style>`) },
	];

	it.each(["columns:2", "column-count : 2", "COLUMN-WIDTH:9em", "column-height:20px", "column-wrap:wrap", "-webkit-columns:2", "-webkit-column-count:2", "columns/* a * b */:2"])("refuses %s", (css) => {
		for (const args of inDrawing(css)) expect(problem(args), JSON.stringify(args)).toMatch(/columns are too slow to draw: use grid or flex/);
	});

	it.each(["position-try:flip-block", "position-try-fallbacks:flip-block,flip-inline"])("refuses %s", (css) => {
		for (const args of inDrawing(css)) expect(problem(args), JSON.stringify(args)).toMatch(/position fallbacks are too slow/);
	});

	it("reads an HTML style as the browser does", () => {
		for (const html of ["<div style=columns:2>x</div>", '<div style="&#99olumns&#x3a 2">x</div>']) expect(problem({ html }), html).toMatch(/columns are too slow/);
	});

	it.each([
		'<div style="columns&Tab;:2">x</div>',
		'<div style="columns&NewLine;:2">x</div>',
		'<div style="columns&sol;&ast;&ast;&sol;:2">x</div>',
		"<style>div{--a:&amp;columns:2}</style><div>x</div>",
	])("is not hidden by a character reference: %s", (html) => {
		expect(problem({ html })).toMatch(/columns are too slow/);
	});

	it.each(['<div style="&#92;63 olumns:2">x</div>', '<div style="&bsol;63 olumns:2">x</div>'])("sees a backslash written as a reference: %s", (html) => {
		expect(problem({ html })).toMatch(/backslash escapes/);
	});

	it("sees a bracket written as a reference", () => {
		expect(problem({ html: '<p style="filter:blur&lpar;500px)">x</p>' })).toMatch(/too large to draw/);
	});

	it("is not hidden by a comment mark in the text of the page", () => {
		for (const html of ["a/* <style>div{columns:2}</style> */", '<p>a /* b</p><div style="columns:2">x</div>']) expect(problem({ html }), html).toMatch(/columns are too slow/);
	});

	it("takes cards, grids, tables and the same words in a text", () => {
		const html = `<style>.card{display:grid;grid-template-columns:1fr 1fr;column-gap:8px;column-rule-width:1px;-webkit-column-gap:8px;--columns:2}td{position:relative}</style><div class="card" style="grid-auto-columns:1fr"><p>Columns: 3</p><p>The columns: name, size</p><table><tr><td>column-count</td></tr></table></div>`;
		expect(problem({ html })).toBeUndefined();
	});
});

describe("the time the checks take", () => {
	const long = (piece: string) => piece.repeat(Math.ceil(39_000 / piece.length));

	it.each<[string, Record<string, unknown>]>([
		["unfinished comments where a declaration starts", { html: `<p>${long(";/*")}</p>` }],
		["unfinished comments after style=", { html: `<p>${long("style=/*")}</p>` }],
		["blanks after style=", { html: `<p>style=${long(" ")}</p>` }],
		["a long name in a style", { svg: svg(`<g style="${long("-")}"/>`) }],
		["blanks in url()", { svg: svg(`<g fill="url(${long(" ")}"/>`) }],
		["blanks after a property that hands down", { svg: svg(`<style>all:${long(" ")}</style>`) }],
	])("reads 39,000 characters of %s without delay", (_name, args) => {
		const started = performance.now();
		drawingFrom({ title: "T", alt: "words", ...args });
		expect(performance.now() - started).toBeLessThan(200);
	});
});

describe("a drawing while the call is written and where nobody sees it", () => {
	it("is not sent to the browser until it is whole", () => {
		const call = (name: string) => ({ type: "toolCall", id: name, name, arguments: { title: "T", svg: "<svg/>" } });
		const view = { entries: [], docs: { "pi.live": { generation: { message: { content: [call("show"), call("read")] } } } } } as unknown as Parameters<typeof buildLive>[0];
		const { streaming } = buildLive(view, { approvals: [], calls: new CallIndex(), guard: { redact: (text: string) => text } as never, firstSeen: new Map() });
		expect(streaming!.toolCalls.map((c) => c.arguments)).toEqual([{}, { title: "T", svg: "<svg/>" }]);
	});

	it("is refused in a voice chat", async () => {
		const [tool] = createShowExtension().tools as unknown as [{ execute(args: unknown, api: unknown, context: unknown): Promise<unknown> }];
		const api = { conversationId: 1, snapshot: async () => ({ origin: "interactive", source: "assist" }) };
		await expect(tool.execute({ title: "T", alt: "a", svg: svg("") }, api, {})).rejects.toThrow("A voice assistant cannot show a drawing");
	});
});

describe("a drawing's height and box", () => {
	it("takes a whole number within the limits for HTML, and no other", () => {
		for (const height of [undefined, DRAWING_HEIGHT.min, DRAWING_HEIGHT.max]) expect(problem({ html: "<p>x</p>", height })).toBeUndefined();
		for (const height of [DRAWING_HEIGHT.min - 1, DRAWING_HEIGHT.max + 1, 100.5, "300", null]) expect(problem({ html: "<p>x</p>", height })).toBe("height must be a whole number from 80 to 600");
		// An SVG's viewBox says it.
		expect(problem({ svg: svg(""), height: 5 })).toBeUndefined();
	});

	it("is the SVG's viewBox ratio, else the HTML's height or the default", () => {
		expect(drawingBox({ svg: svg("") })).toEqual({ ratio: 1 });
		expect(drawingBox({ svg: `<!-- <svg viewBox="0 0 9 1"> --><svg xmlns="${NS}" data-a="a>b" viewBox='-5, -5, 640 160'><svg viewBox="0 0 1 9"/></svg>` })).toEqual({ ratio: 4 });
		// The root has none: an inner one does not count.
		for (const source of [`<svg xmlns="${NS}"><svg viewBox="0 0 4 1"/></svg>`, `<svg xmlns="${NS}" viewBox="0 0 0 9"/>`]) expect(drawingBox({ svg: source })).toEqual({ height: 280 });
		expect(drawingBox({ html: "<p/>", height: 400 })).toEqual({ height: 400 });
		for (const args of [{ html: "<p/>" }, { html: "<p/>", height: 9_000 }, { svg: svg("").replace(" viewBox", " x"), height: 400 }, null]) expect(drawingBox(args)).toEqual({ height: 280 });
	});
});

describe("who may show a drawing", () => {
	const people = new Map([
		[1, { userId: 1, role: "admin" as const, allowedAreas: [] as string[], allowedDomains: [], canLocks: true, canAutomations: true }],
		[2, { userId: 2, role: "member" as const, allowedAreas: [], allowedDomains: ["light"], canLocks: false, canAutomations: false }],
		[3, { userId: 3, role: "restricted" as const, allowedAreas: [], allowedDomains: [], canLocks: false, canAutomations: false }],
	]);
	const lookups = { actor: (id: number) => people.get(id), entity: undefined };

	it("is every account, in private and household chats; other tools stay refused", () => {
		for (const userId of people.keys()) {
			for (const household of [false, true]) {
				const input = { tool: "show", arguments: {}, origin: "interactive" as const, conversationId: "1", callId: "c", userId, household };
				expect(checkActor(input, lookups)).toBeUndefined();
				if (userId !== 1 || household) expect(checkActor({ ...input, tool: "memory_search" }, lookups)).toHaveProperty("deny");
			}
		}
	});
});
