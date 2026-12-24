import type { ConversationSummary, ServerFrame } from "@jeffi/shared/protocol";
import { describe, expect, it, vi } from "vitest";
import { Controller } from "./controller.ts";

const chat = (id: string): ConversationSummary => ({ id, kind: "chat", title: id, status: "idle", updatedAt: 1 });
const hello = (ids: string[]): ServerFrame => ({ type: "hello", agent: { name: "a", version: "1", protocol: 1, modelReady: true, vault: "locked" }, hosts: [], conversations: ids.map(chat), rootConversationId: "1", serverTime: 1 });

/** A controller whose socket frames the test delivers itself. */
function controller(last: string | null) {
	let socket: { onmessage?: ((e: { data: string }) => void) | null; onopen?: (() => void) | null } = {};
	const ctl = new Controller({
		storage: { getItem: () => last, setItem: () => undefined },
		createSocket: () => (socket = { readyState: 1, send: () => undefined, close: () => undefined } as never),
	});
	ctl.start();
	socket.onopen?.();
	const deliver = (frame: ServerFrame) => socket.onmessage?.({ data: JSON.stringify(frame) });
	return { ctl, deliver };
}

const approvals: ServerFrame = { type: "approvals", approvals: [] };

describe("a chat a link asked for", () => {
	it("wins over the last opened chat and the applets when the list arrives after it, without taking the screen", () => {
		const { ctl, deliver } = controller("2");
		const show = vi.fn();
		ctl.applets.show({ kind: "list" });
		ctl.openLinked("3", show);
		deliver(hello(["1", "2", "3"]));
		expect(ctl.state.currentId).toBe("3");
		expect(ctl.state.applets.page).toBeUndefined();
		deliver(approvals);
		expect(show).not.toHaveBeenCalled();
		ctl.stop();
	});

	it("opens at once when it is in the list, with settings out of the way", () => {
		const { ctl, deliver } = controller("2");
		const show = vi.fn();
		deliver(hello(["1", "2", "3"]));
		ctl.settingsOpen("appearance");
		ctl.openLinked("3", show);
		expect(ctl.state.currentId).toBe("3");
		expect(ctl.state.settings).toBeUndefined();
		expect(show).toHaveBeenCalledTimes(1);
		deliver(approvals);
		expect(show).toHaveBeenCalledTimes(1);
		ctl.stop();
	});

	it("shows it once when the socket was down at the tap, at the bottom where a newer approval arrives", () => {
		const { ctl, deliver } = controller("2");
		const show = vi.fn();
		deliver(hello(["1", "2", "3"]));
		ctl.client.forceReconnect();
		ctl.openLinked("3", show);
		expect(ctl.state.conv?.restickSeq).toBe(1);
		ctl.client.reconnectNow();
		deliver(hello(["1", "2", "3"]));
		deliver(approvals);
		expect(show).toHaveBeenCalledTimes(1);
		ctl.stop();
	});

	it("moves nothing when this person does not have it", () => {
		const { ctl, deliver } = controller("2");
		const show = vi.fn();
		deliver(hello(["1", "2"]));
		ctl.settingsOpen("appearance");
		ctl.openLinked("9", show);
		expect(ctl.state.currentId).toBe("2");
		expect(ctl.state.settings).toBeDefined();
		deliver(hello(["1", "2"]));
		deliver(approvals);
		expect(ctl.state.currentId).toBe("2");
		expect(show).not.toHaveBeenCalled();
		ctl.stop();
	});

	it("is forgotten when the person picks a chat first", () => {
		const { ctl, deliver } = controller(null);
		const show = vi.fn();
		ctl.openLinked("3", show);
		ctl.select("2");
		deliver(hello(["1", "2", "3"]));
		deliver(approvals);
		expect(ctl.state.currentId).toBe("2");
		expect(show).not.toHaveBeenCalled();
		ctl.stop();
	});
});
