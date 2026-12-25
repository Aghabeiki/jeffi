import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import DrawingCard from "./Drawing.tsx";

/** A page of history that starts between a call and its result: the arguments come with the older page. */
it("waits, without an error, for a call's arguments that are not there yet", () => {
	const html = renderToStaticMarkup(createElement(DrawingCard, { args: {} }));
	expect(html).toContain("drawing-wait");
	expect(html).not.toContain("cannot be shown");
});
