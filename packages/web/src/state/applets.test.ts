import type { AppletSummary } from "@jeffi/shared/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockServer, parseMockOptions } from "../mock/server.ts";
import type { AckResult } from "./client.ts";
import { pageAbove } from "./applets-state.ts";
import { Controller } from "./controller.ts";

const applet = (id: number, name: string) => ({ id, name, on: true }) as AppletSummary;

/** A controller whose requests wait here until the test answers them. */
function waiting() {
	const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
	const asked: { type: string; id?: number; answer: (r: AckResult) => void }[] = [];
	vi.spyOn(ctl.client, "request").mockImplementation(((frame: { type: string; id?: number }) => new Promise((answer) => asked.push({ type: frame.type, id: frame.id, answer }))) as never);
	const answer = async (i: number, data: unknown) => {
		asked[i]!.answer({ ok: true, data } as AckResult);
		await Promise.resolve();
		await Promise.resolve();
	};
	const fail = async (i: number, error: string) => {
		asked[i]!.answer({ ok: false, error });
		await Promise.resolve();
		await Promise.resolve();
	};
	return { ctl, asked, answer, fail };
}

describe("where the app is among the applets", () => {
	it("goes one level up: run, applet, list, chat", () => {
		expect(pageAbove({ kind: "run", id: 2, runId: 9 })).toEqual({ kind: "applet", id: 2 });
		expect(pageAbove({ kind: "applet", id: 2 })).toEqual({ kind: "list" });
		expect(pageAbove({ kind: "list" })).toBeUndefined();
		const { ctl } = waiting();
		ctl.applets.show({ kind: "run", id: 2, runId: 9 });
		for (const kind of ["applet", "list", undefined]) {
			ctl.applets.up();
			expect(ctl.state.applets.page?.kind).toBe(kind);
		}
	});

	it("is left when a chat is chosen, and the chat stays the open one while the applets show", () => {
		const { ctl } = waiting();
		ctl.select("c1");
		ctl.applets.show({ kind: "list" });
		expect(ctl.state.currentId).toBe("c1");
		ctl.select("c1");
		expect(ctl.state.applets.page).toBeUndefined();
	});
});

describe("reading applets", () => {
	it("never replaces a newer list with a late one", async () => {
		const { ctl, answer, fail } = waiting();
		ctl.applets.refresh();
		ctl.applets.refresh();
		ctl.applets.refresh();
		await answer(1, [applet(1, "new")]);
		await answer(0, [applet(1, "old")]);
		expect(ctl.state.applets.list?.[0]?.name).toBe("new");
		await fail(2, "offline");
		expect(ctl.state.applets).toMatchObject({ listError: "offline", list: [{ name: "new" }] });
	});

	it("never shows one applet's answer or error on another's page, nor an older answer of the same", async () => {
		const { ctl, asked, answer, fail } = waiting();
		ctl.applets.show({ kind: "applet", id: 1 });
		ctl.applets.show({ kind: "applet", id: 2 });
		const reads = asked.flatMap((a, i) => (a.type === "applet_read" ? [i] : []));
		await fail(reads[0]!, "no");
		expect(ctl.state.applets.open).toEqual({ id: 2 });
		ctl.applets.show({ kind: "applet", id: 1 });
		ctl.applets.show({ kind: "applet", id: 2 });
		await answer(asked.findLastIndex((a) => a.type === "applet_read" && a.id === 1), applet(1, "one"));
		expect(ctl.state.applets.open).toEqual({ id: 2 });
		ctl.applets.refresh();
		const last = asked.length - 1;
		await answer(last, applet(2, "newer"));
		await answer(reads[1]!, applet(2, "older"));
		expect(ctl.state.applets.open?.detail?.name).toBe("newer");
	});
});

describe("against the mock daemon", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	async function connected(search = "") {
		const server = new MockServer(parseMockOptions(search));
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		await vi.advanceTimersByTimeAsync(500);
		return { server, ctl };
	}

	it("reads the list on connect and again when applets change, the open one with it", async () => {
		const { server, ctl } = await connected("?role=member");
		expect(ctl.state.applets.list?.map((a) => a.name)).toEqual(["Morning brief", "Bin day", "Cheapest power hours"]);
		ctl.applets.show({ kind: "applet", id: 5 });
		await vi.advanceTimersByTimeAsync(100);
		void ctl.applets.saveFields(5, { station: "Harbour Street" });
		await vi.advanceTimersByTimeAsync(200);
		expect(ctl.state.applets.open?.detail).toMatchObject({ fields: { station: "Harbour Street" } });
		expect(ctl.state.applets.list?.[0]).toMatchObject({ fields: { station: "Harbour Street" } });
		ctl.stop();
		server.dropAll(0);
	});

	it("keeps the person on the applets through a reconnect", async () => {
		const { server, ctl } = await connected();
		ctl.applets.show({ kind: "applet", id: 2 });
		server.dropAll(0);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(ctl.state.conn.phase).toBe("connected");
		expect(ctl.state.applets.page).toEqual({ kind: "applet", id: 2 });
		ctl.stop();
	});

	it("gives a restricted account only the applet with its own part, without sensors", async () => {
		const { ctl } = await connected("?role=restricted");
		expect(ctl.state.applets.list).toMatchObject([{ name: "Morning brief", sensors: [] }]);
		ctl.stop();
	});

	it("Create with agent opens a new chat with the prompt filled in and sends nothing", async () => {
		const { server, ctl } = await connected();
		ctl.applets.show({ kind: "list" });
		const made = ctl.applets.createWithAgent("Create an applet: brief me");
		await vi.advanceTimersByTimeAsync(200);
		expect(await made).toBeUndefined();
		const id = ctl.state.currentId!;
		expect(ctl.state.applets).toMatchObject({ page: undefined, prefill: { conversationId: id, text: "Create an applet: brief me" } });
		expect(server.convs.get(id)!.items).toEqual([]);
		expect(ctl.state.outbox).toEqual([]);
		ctl.stop();
	});

	it("says why no chat could be made for Create with agent, and stays on the applets", async () => {
		const { ctl } = await connected();
		ctl.applets.show({ kind: "list" });
		vi.spyOn(ctl.client, "request").mockResolvedValue({ ok: false, error: "disk full" });
		expect(await ctl.applets.createWithAgent("Create an applet that ")).toBe("disk full");
		expect(ctl.state.applets).toMatchObject({ page: { kind: "list" } });
		expect(ctl.state.applets.prefill).toBeUndefined();
		ctl.stop();
	});

	/** A new chat, open, with the applets shown over it. */
	async function behindApplets() {
		const at = await connected();
		void at.ctl.newConversation();
		await vi.advanceTimersByTimeAsync(200);
		at.ctl.applets.show({ kind: "list" });
		return { ...at, id: at.ctl.state.currentId! };
	}

	it("stays on the applets when the open chat is deleted elsewhere", async () => {
		const { server, ctl, id } = await behindApplets();
		const other = new Controller({ createSocket: () => server.connect() });
		other.start();
		await vi.advanceTimersByTimeAsync(500);
		void other.conversationDelete({ conversationId: id });
		await vi.advanceTimersByTimeAsync(200);
		expect(ctl.state.currentId).not.toBe(id);
		expect(ctl.state.applets.page).toEqual({ kind: "list" });
		ctl.stop();
		other.stop();
	});

	it("stays on the applets when the answer to a delete says the open chat went", async () => {
		const { ctl, id } = await behindApplets();
		// No `conversations` frame follows: only the answer moves the open chat.
		vi.spyOn(ctl.client, "request").mockResolvedValue({ ok: true, data: { deleted: [id] } });
		await ctl.conversationDelete({ conversationId: id });
		expect(ctl.state.currentId).not.toBe(id);
		expect(ctl.state.applets.page).toEqual({ kind: "list" });
		ctl.stop();
	});

	it("says when a version that waited was not started", async () => {
		const { server, ctl } = await connected();
		server.broadcast({ type: "applet_switch_failed", id: 1, name: "Bin day", message: "v3 did not start" });
		await vi.advanceTimersByTimeAsync(50);
		expect(ctl.state.applets.switchFailed).toEqual({ n: 1, text: "Bin day: v3 did not start" });
		ctl.stop();
	});

	it("a failed load says so and Retry reads again", async () => {
		const { ctl } = await connected("?failLoad=applets:1");
		expect(ctl.state.applets.listError).toContain("applets");
		ctl.applets.retry();
		await vi.advanceTimersByTimeAsync(100);
		expect(ctl.state.applets).toMatchObject({ listError: undefined });
		expect(ctl.state.applets.list).toHaveLength(5);
		ctl.stop();
	});
});
