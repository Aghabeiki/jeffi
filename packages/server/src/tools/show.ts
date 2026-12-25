/**
 * `show`: the agent puts a drawing into the chat (SVG, or HTML with CSS). The tool only checks it; the drawing stays in
 * the call's arguments, which is what the web app renders, and the result is one line. No scripts (src: @jeffi/shared
 * drawing.ts). Refused where nobody can see it: unattended runs, read-only sub-agents (they run as unattended), voice.
 */
import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { DRAWING_MAX_BYTES, drawingFrom } from "@jeffi/shared/drawing";
import { DRAWING_HEIGHT } from "@jeffi/shared/drawing-size";
import { ConversationMetaDoc } from "../harness/docs.ts";

export const SHOW_TOOL = "show";

const show = defineTool({
	name: SHOW_TOOL,
	description: `Show the user a drawing in the chat: a sketch, chart, diagram, styled table or small animation, with a button to see it large. Use it when a picture says more than text; draw real data only, never invented values. Give exactly one of \`svg\` or \`html\` (at most ${DRAWING_MAX_BYTES / 1000} KB). NO scripts. Animate with CSS only: SVG animation elements are refused. SVG takes no <foreignObject> or HTML elements: write text with <text> and <tspan> lines, or send the drawing as html. Nothing is loaded from outside (no links to images, fonts or stylesheets; data: URLs work). The app has light and dark themes: use currentColor for text and lines and mid-tone fills, or paint your own background. SVG needs xmlns="http://www.w3.org/2000/svg" and a viewBox, which sets the shape of its box: make it about 400 wide with text of at least 14 units, so that labels are readable on a phone. HTML is shown in a box \`height\` px high (what does not fit is cut off in the chat and scrolls only in the full view), so keep it compact and fluid: phones are narrow.`,
	parameters: obj({
		title: str({ description: "A short title" }),
		alt: str({ description: "What the drawing shows, in words (for people who cannot see it)" }),
		svg: opt(str({ description: "A complete <svg> element" })),
		html: opt(str({ description: "HTML with CSS in a <style> element" })),
		height: opt(num({ description: `HTML only: the height of its box in px, ${DRAWING_HEIGHT.min} to ${DRAWING_HEIGHT.max} (default ${DRAWING_HEIGHT.default})` })),
	}),
	replay: "safe",
	async execute(args, api, context) {
		const meta = await api.snapshot(ConversationMetaDoc, api.conversationId, context);
		if (meta?.origin !== "interactive") throw new Error("Nobody watches this run, so there is no one to show a drawing to. Put it in words in your report.");
		if (meta.source === "assist") throw new Error("A voice assistant cannot show a drawing. Say it in words.");
		const drawing = drawingFrom(args);
		if ("problem" in drawing) throw new Error(`Not shown: ${drawing.problem}.`);
		return { output: [{ type: "text" as const, text: `The user now sees “${drawing.title}” in the chat. Do not repeat its source.` }] };
	},
}) as unknown as ToolRegistration;

export function createShowExtension(): Extension {
	return defineExtension({ name: "jeffi-show", tools: [show] });
}
