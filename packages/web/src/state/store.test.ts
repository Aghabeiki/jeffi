import type { ApprovalRequest, Item, Live, ServerFrame } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { MockServer } from "../mock/server.ts";
import { Controller } from "./controller.ts";
import { emptyLive } from "./conv-state.ts";
import { type AppState, applyFrame, approvalsOffScreen, initialState, reduce, runAccess, approvalWait } from "./store.ts";

const user = (id: string, text = id): Item => ({ type: "user", id, at: 1, text, source: "owner" });

function frame(state: AppState, f: ServerFrame): AppState {
	return reduce(state, { type: "frame", frame: f });
}

function subscribed(id = "c1"): AppState {
	return reduce(initialState(), { type: "select", conversationId: id });
}

describe("reducer", () => {
	it("hello sets agent, hosts, conversations and root", () => {
		const s = frame(initialState(), {
			type: "hello",
			agent: { name: "jeffi", version: "1", protocol: 1, modelReady: true, vault: "absent" },
			hosts: [{ name: "web-1", target: "a@b:22", tier: "prod", tags: [], status: "connected" }],
			conversations: [{ id: "c1", kind: "chat", title: "t", status: "idle", updatedAt: 1 }],
			rootConversationId: "c1",
			serverTime: 10_000,
		});
		expect(s.rootConversationId).toBe("c1");
		expect(s.hosts).toHaveLength(1);
		expect(s.agent?.name).toBe("jeffi");
	});

	it("snapshot replaces items, hasEarlier and live wholesale", () => {
		let s = subscribed();
		s = frame(s, { type: "snapshot", conversationId: "c1", items: [user("1"), user("2")], hasEarlier: true, live: emptyLive() });
		const live: Live = { ...emptyLive(), status: "running" };
		s = frame(s, { type: "snapshot", conversationId: "c1", items: [user("2"), user("3")], hasEarlier: false, live });
		expect(s.conv?.items.map((i) => i.id)).toEqual(["2", "3"]);
		expect(s.conv?.hasEarlier).toBe(false);
		expect(s.conv?.live.status).toBe("running");
		expect(s.conv?.ids.has("1")).toBe(false);
	});

	it("items append and dedupe by id, including duplicates within one frame", () => {
		let s = subscribed();
		s = frame(s, { type: "snapshot", conversationId: "c1", items: [user("1")], hasEarlier: false, live: emptyLive() });
		s = frame(s, { type: "items", conversationId: "c1", items: [user("1"), user("2"), user("2"), user("3")] });
		expect(s.conv?.items.map((i) => i.id)).toEqual(["1", "2", "3"]);
		const before = s;
		s = frame(s, { type: "items", conversationId: "c1", items: [user("3")] });
		expect(s).toBe(before); // nothing new → same state object
	});

	it("ignores items before the snapshot arrives (the snapshot will contain them)", () => {
		let s = subscribed();
		s = frame(s, { type: "items", conversationId: "c1", items: [user("1")] });
		expect(s.conv?.items).toEqual([]);
	});

	it("earlier prepends, dedupes and clears loading", () => {
		let s = subscribed();
		s = frame(s, { type: "snapshot", conversationId: "c1", items: [user("5"), user("6")], hasEarlier: true, live: emptyLive() });
		s = reduce(s, { type: "earlier_requested" });
		expect(s.conv?.loadingEarlier).toBe(true);
		s = frame(s, { type: "earlier", conversationId: "c1", items: [user("3"), user("4"), user("5")], hasEarlier: false });
		expect(s.conv?.items.map((i) => i.id)).toEqual(["3", "4", "5", "6"]);
		expect(s.conv?.loadingEarlier).toBe(false);
		expect(s.conv?.hasEarlier).toBe(false);
		expect(s.conv?.prependedRows).toBe(2);
	});

	it("earlier_requested is a no-op when there is nothing earlier", () => {
		let s = subscribed();
		s = frame(s, { type: "snapshot", conversationId: "c1", items: [], hasEarlier: false, live: emptyLive() });
		expect(reduce(s, { type: "earlier_requested" })).toBe(s);
	});

	it("live replaces the whole live object", () => {
		let s = subscribed();
		s = frame(s, { type: "snapshot", conversationId: "c1", items: [], hasEarlier: false, live: emptyLive() });
		const l1: Live = { ...emptyLive(), status: "running", streaming: { text: "hel", toolCalls: [] }, queue: [{ id: "q", text: "x", mode: "follow_up" }] };
		s = frame(s, { type: "live", conversationId: "c1", live: l1 });
		const l2: Live = { ...emptyLive(), status: "running" };
		s = frame(s, { type: "live", conversationId: "c1", live: l2 });
		expect(s.conv?.live).toBe(l2);
		expect(s.conv?.live.queue).toEqual([]);
		expect(s.conv?.live.streaming).toBeUndefined();
	});

	it("drops frames for a conversation that is not the current one", () => {
		let s = subscribed("c1");
		s = frame(s, { type: "snapshot", conversationId: "c1", items: [user("1")], hasEarlier: false, live: emptyLive() });
		s = reduce(s, { type: "select", conversationId: "c2" });
		const stale = [
			frame(s, { type: "snapshot", conversationId: "c1", items: [user("9")], hasEarlier: false, live: emptyLive() }),
			frame(s, { type: "items", conversationId: "c1", items: [user("9")] }),
			frame(s, { type: "live", conversationId: "c1", live: { ...emptyLive(), status: "running" } }),
			frame(s, { type: "earlier", conversationId: "c1", items: [user("0")], hasEarlier: false }),
		];
		for (const t of stale) expect(t).toBe(s);
		expect(s.conv?.id).toBe("c2");
		expect(s.conv?.loaded).toBe(false);
	});

	it("re-snapshot keeps the older items the reader paged in; it remounts only when it cannot", () => {
		let s = subscribed();
		s = frame(s, { type: "snapshot", conversationId: "c1", items: [user("5"), user("6")], hasEarlier: true, live: emptyLive() });
		s = reduce(s, { type: "earlier_requested" });
		s = frame(s, { type: "earlier", conversationId: "c1", items: [user("3"), user("4")], hasEarlier: true });
		expect(s.conv?.prependedRows).toBe(2);
		// A reconnect snapshot of the latest page: the paged-in items stay, the first index does not move back up.
		s = frame(s, { type: "snapshot", conversationId: "c1", items: [user("5"), user("6"), user("7")], hasEarlier: true, live: emptyLive() });
		expect(s.conv?.items.map((i) => i.id)).toEqual(["3", "4", "5", "6", "7"]);
		expect(s.conv?.prependedRows).toBe(2);
		expect(s.conv?.epoch).toBe(0);
		// A snapshot that starts past what is loaded cannot join it: remount, from index zero.
		s = frame(s, { type: "snapshot", conversationId: "c1", items: [user("70")], hasEarlier: true, live: emptyLive() });
		expect(s.conv?.items.map((i) => i.id)).toEqual(["70"]);
		expect(s.conv?.prependedRows).toBe(0);
		expect(s.conv?.epoch).toBe(1);
	});

	it("approvals and hosts frames replace their lists", () => {
		let s = frame(initialState(), { type: "hosts", hosts: [] });
		s = frame(s, {
			type: "approvals",
			approvals: [
				{
					id: "a1",
					conversationId: "c1",
					callId: "k",
					tool: "bash",
					summary: "rm -rf /tmp/x",
					arguments: {},
					verdict: { action: "ask", class: "destructive", rule: "r", reason: "why" },
					createdAt: 1,
					expiresAt: 2,
				},
			],
		});
		expect(s.approvals).toHaveLength(1);
		s = frame(s, { type: "approvals", approvals: [] });
		expect(s.approvals).toHaveLength(0);
	});

	it("tracks the server clock offset from hello and heartbeat, ignoring jitter", () => {
		let s = applyFrame(initialState(), { type: "heartbeat", serverTime: 100_000 }, 40_000);
		expect(s.clockOffset).toBe(60_000);
		const same = applyFrame(s, { type: "heartbeat", serverTime: 100_100 }, 40_000);
		expect(same).toBe(s);
		s = applyFrame(s, { type: "heartbeat", serverTime: 50_000 }, 50_000);
		expect(s.clockOffset).toBe(0);
	});
});

describe("Controller conversation deletion", () => {
	const connect = async (server: MockServer) => {
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		for (let i = 0; i < 100 && ctl.state.conversations.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
		return ctl;
	};

	it("deleting the open chat moves back to Main at once", async () => {
		const server = new MockServer({ speed: 0.01 });
		const ctl = await connect(server);
		expect(ctl.state.currentId).toBe("main");
		const ack = await ctl.newConversation("temp");
		expect(ack.ok).toBe(true);
		const id = ack.ok ? (ack.data as { conversationId: string }).conversationId : "";
		// The ack selected the new chat even though its `conversations` broadcast is asynchronous.
		expect(ctl.state.currentId).toBe(id);
		expect((await ctl.conversationDelete({ conversationId: id })).ok).toBe(true);
		expect(ctl.state.currentId).toBe("main");
		ctl.stop();
	});

	it("a deletion from another client moves the open chat back to Main", async () => {
		const server = new MockServer({ speed: 0.01 });
		const ctlA = await connect(server);
		const ctlB = await connect(server);
		const ack = await ctlA.newConversation("temp");
		const id = ack.ok ? (ack.data as { conversationId: string }).conversationId : "";
		expect(ctlA.state.currentId).toBe(id);
		expect(ctlB.state.currentId).toBe("main");
		expect((await ctlB.conversationDelete({ conversationId: id })).ok).toBe(true);
		// The `conversations` broadcast moves ctlA's open chat back to Main.
		for (let i = 0; i < 100 && ctlA.state.currentId !== "main"; i++) await new Promise((r) => setTimeout(r, 20));
		expect(ctlA.state.currentId).toBe("main");
		ctlA.stop();
		ctlB.stop();
	});
});

describe("approvalWait", () => {
	it("says whose approval a waiting run needs", () => {
		expect(approvalWait([{ id: "1" } as never])).toEqual({ text: "Waiting for your approval", answerable: true });
		expect(approvalWait([])).toEqual({ text: "Waiting for someone else's approval", answerable: false });
	});
});

describe("runAccess (mirrors Jeffi's assertRunIsTheirs)", () => {
	it("lets the starter stop and steer, an admin only stop, anyone else neither", () => {
		expect(runAccess("self", "member")).toEqual({ stop: true, steer: true });
		expect(runAccess("other", "admin")).toEqual({ stop: true, steer: false });
		expect(runAccess("other", "member")).toEqual({ stop: false, steer: false });
	});

	it("allows everything while the starter is unknown", () => {
		expect(runAccess(undefined, "member")).toEqual({ stop: true, steer: true });
	});
});

describe("Reload this chat", () => {
	it("drops the paged-in older pages: the next snapshot replaces the list instead of keeping them above it", () => {
		let s = subscribed();
		s = frame(s, { type: "snapshot", conversationId: "c1", items: [user("5"), user("6")], hasEarlier: true, live: emptyLive() });
		s = reduce(s, { type: "earlier_requested" });
		s = frame(s, { type: "earlier", conversationId: "c1", items: [user("3"), user("4")], hasEarlier: true });
		expect(s.conv?.prependedRows).toBe(2);
		const resnap: ServerFrame = { type: "snapshot", conversationId: "c1", items: [user("6"), user("7")], hasEarlier: true, live: emptyLive() };
		// Without the drop, the older pages stay (a crash caused by them would then recur).
		expect(frame(s, resnap).conv?.items.map((i) => i.id)).toEqual(["3", "4", "5", "6", "7"]);
		const dropped = reduce(s, { type: "drop_paged_window" });
		const after = frame(dropped, resnap);
		expect(after.conv?.items.map((i) => i.id)).toEqual(["6", "7"]);
		expect(after.conv?.prependedRows).toBe(0);
		expect(after.conv?.epoch).toBe((s.conv?.epoch ?? 0) + 1);
	});

	it("resets the chat to a fresh not-loaded state with a new epoch: in-flight frames are ignored until the snapshot", () => {
		let s = subscribed();
		s = frame(s, { type: "snapshot", conversationId: "c1", items: [user("5"), user("6")], hasEarlier: true, live: emptyLive() });
		s = reduce(s, { type: "earlier_requested" });
		const epoch = s.conv?.epoch ?? 0;
		const dropped = reduce(s, { type: "drop_paged_window" });
		expect(dropped.conv).toMatchObject({ id: "c1", items: [], loaded: false, loadingEarlier: false, prependedRows: 0, epoch: epoch + 1 });
		// A page that was already on its way must not land on the empty chat, and must not raise prependedRows.
		const late = frame(dropped, { type: "earlier", conversationId: "c1", items: [user("3"), user("4")], hasEarlier: true });
		expect(late.conv?.items).toEqual([]);
		expect(late.conv?.prependedRows).toBe(0);
		// With no page paged in the window is still dropped (an offline reload shows the loading state, not the old items).
		const fresh = reduce(subscribed(), { type: "drop_paged_window" });
		expect(fresh.conv?.loaded).toBe(false);
	});
});

describe("approvals no open screen shows", () => {
	const mine = { id: "a1", conversationId: "c1" } as ApprovalRequest;
	const other = { id: "a2", conversationId: "c2" } as ApprovalRequest;

	it("in the chat, only the other conversations' approvals are off screen (the chat shows its own)", () => {
		expect(approvalsOffScreen([mine, other], "c1")).toEqual([other]);
	});
});
