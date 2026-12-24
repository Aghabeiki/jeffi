import type { ConversationSummary, UserItem } from "@jeffi/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControllerContext } from "../hooks.ts";
import { MockServer } from "../mock/server.ts";
import { Controller } from "../state/controller.ts";
import { RowView } from "./TranscriptRows.tsx";

const render = (item: UserItem, conversation?: Partial<ConversationSummary>) => {
	const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
	if (conversation) {
		ctl.store.dispatch({ type: "frame", frame: { type: "conversations", conversations: [{ id: "c1", kind: "chat", title: "Kitchen", status: "idle", updatedAt: 1, ...conversation }] } });
		ctl.store.dispatch({ type: "select", conversationId: "c1" });
	}
	return renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, createElement(RowView, { row: { kind: "user", item } as never, onRewind: () => undefined })));
};
const base: UserItem = { type: "user", id: "1", at: 1, text: "turn off the kitchen lights", source: "owner" };

describe("who is talking in a household chat", () => {
	it("every message with an author shows the name above it in the existing label (your own too); the text stays as typed", () => {
		const html = render({ ...base, author: { userId: 2, name: "Robin" } });
		expect(html).toContain('<div class="user-source user-author">Robin</div>');
		expect(html).toContain("turn off the kitchen lights");
		expect(html.indexOf("user-author")).toBeLessThan(html.indexOf("prompt-box"));
	});

	it("a private chat's message has no label, and an Assist message keeps its source label", () => {
		expect(render(base)).not.toContain("user-source");
		const html = render({ ...base, source: "assist" });
		expect(html).toContain('<div class="user-source">assist</div>');
		expect(html).not.toContain("user-author");
	});

	it("one's own message carries Rewind, another person's does not", () => {
		expect(render(base, {})).toContain('data-testid="rewind"');
		expect(render(base, { ownerUserId: 2 })).not.toContain('data-testid="rewind"');
		expect(render({ ...base, source: "assist" }, {})).not.toContain('data-testid="rewind"');
	});

	it("the mock has a household chat with two people", () => {
		const items = new MockServer({}).convs.get("chat-family")!.items.filter((i): i is UserItem => i.type === "user");
		expect(items.map((i) => i.author?.name)).toEqual(["Robin", "admin"]);
	});
});
