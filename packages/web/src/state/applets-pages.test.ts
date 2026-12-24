import type { AppletRunSummary, AppletRunView } from "@jeffi/shared/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockApplets } from "../mock/applets-data.ts";
import { MockServer, parseMockOptions } from "../mock/server.ts";
import { Controller } from "./controller.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function connected(search = "") {
	const server = new MockServer(parseMockOptions(search));
	const ctl = new Controller({ createSocket: () => server.connect() });
	ctl.start();
	await vi.advanceTimersByTimeAsync(500);
	const sent: { type: string; id?: number; before?: number; runId?: number }[] = [];
	const request = ctl.client.request.bind(ctl.client);
	vi.spyOn(ctl.client, "request").mockImplementation((frame) => {
		sent.push(frame as never);
		return request(frame);
	});
	const step = () => vi.advanceTimersByTimeAsync(600);
	return { server, ctl, sent, step };
}

/** A controller whose requests wait until the test answers them. */
function held() {
	const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
	const asked: { type: string; before?: number; answer: (data: unknown, error?: string) => Promise<unknown> }[] = [];
	vi.spyOn(ctl.client, "request").mockImplementation(((frame: { type: string; before?: number }) =>
		new Promise((resolve) =>
			asked.push({
				type: frame.type,
				before: frame.before,
				answer: (data, error) => {
					resolve(error === undefined ? { ok: true, data } : { ok: false, error });
					return vi.advanceTimersByTimeAsync(0);
				},
			}),
		)) as never);
	const last = (type: string) => asked.findLast((a) => a.type === type)!;
	return { ctl, asked, last };
}

const ids = (runs: readonly { id: number }[] | undefined) => runs?.map((r) => r.id);

describe("an applet's runs", () => {
	it("reads them for the open applet, and the last run in full for the overview", async () => {
		const { ctl, step } = await connected();
		ctl.applets.show({ kind: "applet", id: 2 });
		await step();
		expect(ctl.state.applets.open?.runs?.runs).toHaveLength(6);
		expect(ctl.state.applets.open?.run?.view?.id).toBe(206);
		ctl.stop();
	});

	it("keeps older pages through applets_changed, with no run missing or twice", async () => {
		const { server, ctl, step } = await connected();
		ctl.applets.show({ kind: "applet", id: 1, tab: "runs" });
		await step();
		const first = ids(ctl.state.applets.open?.runs?.runs)!;
		expect(first).toHaveLength(30);
		void ctl.applets.loadOlder();
		await step();
		const all = ids(ctl.state.applets.open?.runs?.runs)!;
		expect(all).toEqual(ids(mockApplets()[0]!.runs));
		expect(ctl.state.applets.open?.runs?.more).toBe(false);
		// More new runs than one page since the last read.
		const mine = server.applets;
		for (let i = 0; i < 35; i++) mine.handle({ type: "applet_test", id: 2, version: 2 }, 1);
		ctl.applets.show({ kind: "applet", id: 2, tab: "runs" });
		await step();
		for (let i = 0; i < 40; i++) mine.handle({ type: "applet_test", id: 2, version: 2 }, 1);
		server.broadcast({ type: "applets_changed" });
		await step();
		const after = ids(ctl.state.applets.open?.runs?.runs)!;
		expect(new Set(after).size).toBe(after.length);
		expect(after).toEqual(after.toSorted((a, b) => b - a));
		expect(after).toHaveLength(30 + 40);
		ctl.stop();
	});

	it("keeps an older page that arrives before a refresh asked for earlier", () => {
		const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
		const dispatch = (action: Parameters<typeof ctl.store.dispatch>[0]) => ctl.store.dispatch(action);
		const run = (id: number) => ({ id }) as AppletRunSummary;
		ctl.applets.show({ kind: "applet", id: 1 });
		dispatch({ type: "applets", action: { type: "runs", id: 1, runs: { runs: [run(9), run(8)], more: true } } });
		dispatch({ type: "applets", action: { type: "runs_older", id: 1, before: 8, runs: { runs: [run(7)], more: false } } });
		dispatch({ type: "applets", action: { type: "runs", id: 1, floor: 8, runs: { runs: [run(10), run(9), run(8)], more: true } } });
		expect(ids(ctl.state.applets.open?.runs?.runs)).toEqual([10, 9, 8, 7]);
		expect(ctl.state.applets.open?.runs?.more).toBe(false);
		// A page that does not continue what is there is left out.
		dispatch({ type: "applets", action: { type: "runs_older", id: 1, before: 8, runs: { runs: [run(7)], more: true } } });
		expect(ids(ctl.state.applets.open?.runs?.runs)).toEqual([10, 9, 8, 7]);
	});

	it("never replaces a newer read of the runs with a late one", async () => {
		const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
		const asked: { type: string; answer: (data: unknown) => void }[] = [];
		vi.spyOn(ctl.client, "request").mockImplementation(((frame: { type: string }) => new Promise((resolve) => asked.push({ type: frame.type, answer: (data) => resolve({ ok: true, data }) }))) as never);
		const settle = () => vi.advanceTimersByTimeAsync(0);
		const detail = mockApplets()[1]!.detail;
		const answerReads = async () => {
			for (const a of asked.filter((x) => x.type === "applet_read")) a.answer(detail);
			await settle();
		};
		ctl.applets.show({ kind: "applet", id: 2, tab: "runs" });
		await answerReads();
		ctl.applets.refresh();
		await answerReads();
		const [first, second] = asked.filter((a) => a.type === "applet_runs");
		const page = (id: number) => ({ runs: [{ id, trigger: { kind: "schedule", data: null } }], more: false });
		second!.answer(page(2));
		await settle();
		first!.answer(page(1));
		await settle();
		expect(ids(ctl.state.applets.open?.runs?.runs)).toEqual([2]);
	});

	it("never shows the run of another page, nor how it was while it went once it ended", () => {
		const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
		const dispatch = (action: Parameters<typeof ctl.store.dispatch>[0]) => ctl.store.dispatch(action);
		const view = (id: number, finishedAt?: number) => ({ id, finishedAt }) as AppletRunView;
		ctl.applets.show({ kind: "run", id: 1, runId: 2 });
		dispatch({ type: "applets", action: { type: "run_wanted", id: 1, runId: 2 } });
		dispatch({ type: "applets", action: { type: "run", id: 1, view: view(1) } });
		dispatch({ type: "applets", action: { type: "run", id: 3, view: view(2) } });
		dispatch({ type: "applets", action: { type: "run_failed", id: 1, runId: 1, error: "late" } });
		expect(ctl.state.applets.open?.run).toEqual({ runId: 2 });
		dispatch({ type: "applets", action: { type: "run", id: 1, view: view(2, 10) } });
		dispatch({ type: "applets", action: { type: "run", id: 1, view: view(2) } });
		expect(ctl.state.applets.open?.run?.view?.finishedAt).toBe(10);
	});

	it("reads an ended run once, and one that goes again on each change", async () => {
		const { server, ctl, sent, step } = await connected();
		const reads = () => sent.filter((f) => f.type === "applet_run").map((f) => f.runId);
		ctl.applets.show({ kind: "run", id: 2, runId: 206 });
		await step();
		server.broadcast({ type: "applets_changed" });
		await step();
		expect(reads()).toEqual([206]);
		ctl.applets.show({ kind: "run", id: 1, runId: 150 });
		await step();
		server.broadcast({ type: "applets_changed" });
		await step();
		expect(reads().filter((id) => id === 150)).toHaveLength(2);
		ctl.stop();
	});

	it("reads for the overview the last run that ended, while one goes", async () => {
		const { ctl, step } = await connected();
		ctl.applets.show({ kind: "applet", id: 1 });
		await step();
		const [going, ended] = ctl.state.applets.open!.runs!.runs;
		expect(going!.finishedAt).toBeUndefined();
		expect(ctl.state.applets.open?.run?.view?.id).toBe(ended!.id);
		ctl.stop();
	});

	it("does not read the runs list for a run's page", async () => {
		const { ctl, sent, step } = await connected();
		ctl.applets.show({ kind: "run", id: 2, runId: 206 });
		await step();
		expect(sent.map((f) => f.type)).toContain("applet_run");
		expect(sent.map((f) => f.type)).not.toContain("applet_runs");
		ctl.stop();
	});

	it("looks further back when the newest runs are all people's follow-ups", async () => {
		const { ctl, last } = held();
		ctl.applets.show({ kind: "applet", id: 2 });
		await last("applet_read").answer(mockApplets()[1]!.detail);
		await last("applet_runs").answer({ runs: [{ id: 9, finishedAt: 1, trigger: { kind: "follow_up", data: { followUp: "x" } } }], more: true });
		expect(last("applet_runs").before).toBe(9);
	});

	it("goes back from a run to the tab it was opened from", async () => {
		const { ctl, step } = await connected();
		ctl.applets.show({ kind: "run", id: 2, runId: 206, tab: "runs" });
		await step();
		ctl.applets.up();
		expect(ctl.state.applets.page).toEqual({ kind: "applet", id: 2, tab: "runs" });
		ctl.stop();
	});
});

describe("acting on an applet", () => {
	it("sends one request for a double tap", async () => {
		const { ctl, sent, step } = await connected();
		ctl.applets.show({ kind: "applet", id: 2 });
		await step();
		void ctl.applets.testRun(2, 2);
		void ctl.applets.testRun(2, 2);
		await step();
		expect(sent.filter((f) => f.type === "applet_test")).toHaveLength(1);
		expect(ctl.state.applets.busy).toEqual([]);
		ctl.stop();
	});

	it("shows a refused start, switches, and says the waiting runs are dropped", async () => {
		const { ctl, step } = await connected("?applets=waiting");
		ctl.applets.show({ kind: "applet", id: 5 });
		await step();
		void ctl.applets.start(5, 3);
		await step();
		expect(ctl.state.applets.open?.notice).toEqual({ text: "v2 is running now. Wait for it to finish, then start v3.", after: 3 });
		void ctl.applets.switchTo(5, 3);
		await step();
		expect(ctl.state.applets.open).toMatchObject({ notice: undefined, droppedWaiting: true, detail: { nextVersion: 3, waiting: 0 } });
		ctl.stop();
	});

	it("does not bring a refusal back when the next run goes", async () => {
		const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
		const detail = mockApplets("running")[4]!.detail;
		const read = (running: boolean) => ctl.store.dispatch({ type: "applets", action: { type: "detail", id: 5, detail: { ...detail, running } } });
		ctl.applets.show({ kind: "applet", id: 5 });
		read(true);
		ctl.store.dispatch({ type: "applets", action: { type: "notice", id: 5, notice: { text: "v2 is running now.", after: 3 } } });
		read(true);
		expect(ctl.state.applets.open?.notice).toBeDefined();
		read(false);
		read(true);
		expect(ctl.state.applets.open?.notice).toBeUndefined();
	});

	const refusal = "v2 is running now. Wait for it to finish, then start v3.";
	/** A start that is refused on a page that still shows the applet idle. */
	async function refusedStart() {
		const h = held();
		const detail = { ...mockApplets("running")[4]!.detail, running: false };
		h.ctl.applets.show({ kind: "applet", id: 5 });
		await h.last("applet_read").answer(detail);
		void h.ctl.applets.start(5, 3);
		await h.last("applet_start").answer(undefined, refusal);
		return { ...h, detail };
	}

	it("judges a refused start by the applet as it is now, before its runs are read", async () => {
		const { ctl, last, detail } = await refusedStart();
		await last("applet_read").answer({ ...detail, running: true });
		expect(ctl.state.applets.open?.notice).toEqual({ text: refusal, after: 3 });
		expect(ctl.state.applets.busy).toEqual([5]);
	});

	it("says why a start was refused also when the applet cannot be read again", async () => {
		const { ctl, last } = await refusedStart();
		await last("applet_read").answer(undefined, "disconnected");
		expect(ctl.state.applets.open?.notice).toEqual({ text: refusal });
		expect(ctl.state.applets.busy).toEqual([]);
	});

	it("never puts the refusal of one applet on another's page", async () => {
		const { ctl, step } = await connected("?applets=running");
		ctl.applets.show({ kind: "applet", id: 5 });
		await step();
		void ctl.applets.start(5, 3);
		ctl.applets.show({ kind: "applet", id: 2 });
		await step();
		expect(ctl.state.applets.open?.id).toBe(2);
		expect(ctl.state.applets.open?.notice).toBeUndefined();
		ctl.stop();
	});

	it("goes to the list after a delete, and stays with the reason when it is refused", async () => {
		const { ctl, step } = await connected();
		ctl.applets.show({ kind: "applet", id: 1 });
		await step();
		const refused = ctl.applets.remove(1);
		await step();
		expect((await refused)?.ok).toBe(false);
		expect(ctl.state.applets.page).toMatchObject({ kind: "applet", id: 1 });
		ctl.applets.show({ kind: "applet", id: 2 });
		await step();
		void ctl.applets.remove(2);
		await step();
		expect(ctl.state.applets.page).toEqual({ kind: "list" });
		expect(ctl.state.applets.list?.map((a) => a.id)).not.toContain(2);
		ctl.stop();
	});
});
