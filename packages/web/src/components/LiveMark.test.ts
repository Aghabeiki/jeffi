import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControllerContext } from "../hooks.ts";
import type { Mood } from "../lib/mood.ts";
import { MockServer } from "../mock/server.ts";
import { Controller } from "../state/controller.ts";
import { LiveMark, MoodMark } from "./LiveMark.tsx";

const draw = (mood: Mood) => renderToStaticMarkup(createElement(MoodMark, { mood }));
const layers = (mood: Mood) => [...draw(mood).matchAll(/class="lm-([a-z]+)/g)].map((m) => m[1]);

describe("the icon's drawing", () => {
	it("has the parts of each mood", () => {
		const base = ["body", "shell", "teal", "ink", "window"];
		const eyes = ["fire", "eyes", "ink"];
		expect(layers("idle")).toEqual([...base, ...eyes, "dot"]);
		expect(layers("working")).toEqual([...base, ...eyes, "puff", "puff"]);
		expect(layers("long")).toEqual(layers("working"));
		expect(layers("waiting")).toEqual([...base, ...eyes, "call"]);
		expect(layers("done")).toEqual([...base, "fire", "eyes", "line", "tick"]);
		expect(layers("failed")).toEqual([...base, "eyes", "line"]);
	});

	it("is decoration: a screen reader hears nothing of it", () => {
		expect(draw("waiting")).toMatch(/^<span class="live-mark" data-mood="waiting" aria-hidden="true">/);
		expect(draw("waiting")).not.toMatch(/<title|aria-label|role=/);
	});

	it("takes the open chat's state", () => {
		const server = new MockServer({});
		const ctl = new Controller({ createSocket: () => server.connect() });
		const html = () => renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, createElement(LiveMark)));
		expect(html()).toContain('data-mood="idle"');
		ctl.store.dispatch({ type: "select", conversationId: "a" });
		const live = { status: "failed" as const, tools: [], approvals: [], queue: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } };
		ctl.store.dispatch({ type: "frame", frame: { type: "snapshot", conversationId: "a", items: [], hasEarlier: false, live } });
		expect(html()).toContain('data-mood="failed"');
	});
});
