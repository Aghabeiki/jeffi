import type { Item } from "@jeffi/shared/protocol";
import { describe, expect, it, vi } from "vitest";
import { Controller } from "./controller.ts";
import { emptyLive } from "./conv-state.ts";

function controllerAt(snapshotItems: Item[], hasEarlier: boolean) {
	const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
	ctl.store.dispatch({ type: "select", conversationId: "c1" });
	ctl.store.dispatch({ type: "frame", frame: frameOf(snapshotItems, hasEarlier) });
	const request = vi.spyOn(ctl.client, "request").mockResolvedValue({ ok: true });
	return { ctl, request };
}

const frameOf = (items: Item[], hasEarlier: boolean) =>
	({ type: "snapshot", conversationId: "c1", items, hasEarlier, live: emptyLive() }) as const;

describe("Controller.loadEarlier", () => {
	it("pages from the oldest loaded item", () => {
		const { ctl, request } = controllerAt([{ type: "user", id: "7", at: 1, text: "x", source: "owner" }], true);
		ctl.loadEarlier();
		expect(request).toHaveBeenCalledWith({ type: "load_earlier", conversationId: "c1", beforeId: "7", limit: 100 });
	});

	it("still pages when the loaded window has no items (all hidden) but older entries exist", () => {
		const { ctl, request } = controllerAt([], true);
		expect(ctl.state.conv?.loaded).toBe(true);
		ctl.loadEarlier();
		expect(request).toHaveBeenCalledTimes(1);
		expect(request.mock.calls[0]?.[0]).toMatchObject({ type: "load_earlier", conversationId: "c1", beforeId: String(Number.MAX_SAFE_INTEGER) });
		expect(ctl.state.conv?.loadingEarlier).toBe(true);
	});

	it("goes on from the cursor of a page the server cut short with no items, one request per trigger", () => {
		const { ctl, request } = controllerAt([{ type: "user", id: "700", at: 1, text: "x", source: "owner" }], true);
		ctl.loadEarlier();
		ctl.loadEarlier(); // still waiting for the answer: no second request
		expect(request).toHaveBeenCalledTimes(1);
		ctl.store.dispatch({ type: "frame", frame: { type: "earlier", conversationId: "c1", items: [], hasEarlier: true, beforeId: "300" } });
		expect(ctl.state.conv).toMatchObject({ hasEarlier: true, loadingEarlier: false, earlierBefore: "300", emptyPages: 1 });
		ctl.loadEarlier();
		expect(request).toHaveBeenCalledTimes(2);
		expect(request.mock.calls[1]?.[0]).toMatchObject({ beforeId: "300" });
		// A page with items moves the list's own first item again.
		ctl.store.dispatch({ type: "frame", frame: { type: "earlier", conversationId: "c1", items: [{ type: "user", id: "200", at: 1, text: "old", source: "owner" }], hasEarlier: true } });
		expect(ctl.state.conv?.earlierBefore).toBeUndefined();
		ctl.loadEarlier();
		expect(request.mock.calls[2]?.[0]).toMatchObject({ beforeId: "200" });
	});

	it("does nothing without older entries", () => {
		const { ctl, request } = controllerAt([], false);
		ctl.loadEarlier();
		expect(request).not.toHaveBeenCalled();
	});
});
