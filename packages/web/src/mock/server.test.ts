import { describe, expect, it } from "vitest";
import { MockServer } from "./server.ts";
import { emptyMockLive, type MockConversation } from "./world.ts";

const conv = (id: string): MockConversation => ({ summary: { id, title: id, status: "idle", updatedAt: 1, kind: "chat" } as MockConversation["summary"], items: [], live: emptyMockLive() });

describe("the mock server's conversations", () => {
	it("leave order and the map together, so the list never meets a deleted one", () => {
		const server = new MockServer({} as never);
		server.addConv(conv("a"));
		server.addConv(conv("b"));
		server.removeConv("a");
		expect(server.order).not.toContain("a");
		expect(server.order).toContain("b");
		expect(server.summaries().map((s) => s.id)).toEqual(server.order);
	});
});
