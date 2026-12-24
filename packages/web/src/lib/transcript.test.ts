/** Virtuoso's `firstItemIndex` drops by exactly the rows a prepend adds above the old first row, however tool results merge. */
import type { Item, ServerFrame } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { emptyLive } from "../state/conv-state.ts";
import { type AppState, initialState, reduce } from "../state/store.ts";
import { buildRows, committedRowCount, emptyPagerStep, rowIndexOfApproval, showsWelcome, transcriptShowsList } from "./transcript.ts";

const user = (id: number): Item => ({ type: "user", id: String(id), at: 1, text: `u${id}`, source: "owner" });
const calls = (id: number, ...callIds: string[]): Item => ({ type: "assistant", id: String(id), at: 1, text: "", toolCalls: callIds.map((callId) => ({ callId, name: "bash", arguments: {} })), model: "m" });
const result = (id: number, callId: string, output = "ok"): Item => ({ type: "tool_result", id: String(id), at: 1, callId, name: "bash", arguments: {}, output, isError: false });
/** A turn of three entries that renders two rows: the user line and one tool row (the result merges into the call's row). */
const turn = (from: number): Item[] => [user(from), calls(from + 1, `c${from}`), result(from + 2, `c${from}`)];

const frame = (s: AppState, f: ServerFrame): AppState => reduce(s, { type: "frame", frame: f });
const open = (items: Item[]): AppState => frame(reduce(initialState(), { type: "select", conversationId: "c" }), { type: "snapshot", conversationId: "c", items, hasEarlier: true, live: emptyLive() });
const prepend = (s: AppState, items: Item[], hasEarlier = true): AppState => frame(reduce(s, { type: "earlier_requested", ticket: 1 }), { type: "earlier", conversationId: "c", items, hasEarlier });
/** Rows above the first row of the list as it was before `prev` (its first row key), in the list of `next`: what Virtuoso must shift by. */
const rowsAbove = (prev: AppState, next: AppState): number => {
	const key = buildRows(prev.conv!.items, undefined, [], [])[0]!.key;
	return buildRows(next.conv!.items, undefined, [], []).findIndex((r) => r.key === key);
};

describe("prependedRows", () => {
	it("adds the rows a page brings above the first row", () => {
		let s = open(turn(10));
		expect(s.conv?.prependedRows).toBe(0);
		s = prepend(s, turn(7));
		expect(s.conv?.prependedRows).toBe(2);
		expect(committedRowCount(s.conv!.items)).toBe(4);
	});

	it("counts a result that merges into an older call's row once, not as a moved first row", () => {
		let s = open([result(11, "c9"), user(12)]);
		const before = s;
		s = prepend(s, [user(8), calls(10, "c9")]);
		expect(buildRows(s.conv!.items, undefined, [], []).map((r) => r.key)).toEqual(["8", "tool:c9", "12"]);
		expect(s.conv?.prependedRows).toBe(1);
		expect(rowsAbove(before, s)).toBe(1);
	});

	it("parallel results written in completion order (the 3180-3183 shape) shift by the new rows only", () => {
		// Completion order D, A, B, C; the call page (3179: calls A..D) and K=2 older rows arrive together.
		let s = open([result(3180, "D"), result(3181, "A"), result(3182, "B"), result(3183, "C"), user(3184)]);
		const before = s;
		s = prepend(s, [user(3100), user(3101), calls(3179, "A", "B", "C", "D")]);
		const keys = buildRows(s.conv!.items, undefined, [], []).map((r) => r.key);
		expect(keys).toEqual(["3100", "3101", "tool:A", "tool:B", "tool:C", "tool:D", "3184"]);
		// Row lookup of the old first row (tool:D) would say 5; the rows below the four results moved by exactly 2.
		expect(rowsAbove(before, s)).toBe(5);
		expect(s.conv?.prependedRows).toBe(2);
		expect(keys.length - buildRows(before.conv!.items, undefined, [], []).length).toBe(2);
		// Only the call page, no older rows: the four result rows only reorder, the index does not move.
		const only = prepend(before, [calls(3179, "A", "B", "C", "D")]);
		expect(only.conv?.prependedRows).toBe(0);
		expect(only.conv?.emptyPages).toBe(1);
	});

	it("a duplicate result for one call renders one row", () => {
		let s = open([result(20, "x", "first"), result(21, "x", "second"), user(22)]);
		expect(committedRowCount(s.conv!.items)).toBe(2);
		s = prepend(s, [calls(19, "x")]);
		expect(s.conv?.prependedRows).toBe(0);
		expect(s.conv?.emptyPages).toBe(1);
	});

	it("never goes down: a page of more items than rows", () => {
		let s = open(turn(10));
		for (const from of [7, 4, 1]) {
			const before = s.conv!.prependedRows;
			s = prepend(s, turn(from));
			expect(s.conv!.prependedRows).toBeGreaterThanOrEqual(before);
		}
		expect(s.conv?.prependedRows).toBe(6);
	});

	it("a page without items changes nothing and does not ask again; the end of history clears the flag", () => {
		let s = open([user(12)]);
		s = prepend(s, []);
		expect(s.conv?.prependedRows).toBe(0);
		expect(s.conv?.emptyPages).toBe(0);
		expect(s.conv?.loadingEarlier).toBe(false);
		// Items without rows, but nothing older left: no further request.
		s = prepend(open([result(11, "c9"), user(12)]), [calls(10, "c9")], false);
		expect(s.conv?.emptyPages).toBe(0);
	});

	it("a failed load never counts as an empty page", () => {
		let s = open([user(12)]);
		s = reduce(s, { type: "earlier_requested", ticket: 1 });
		s = reduce(s, { type: "earlier_failed", conversationId: "c", ticket: 1 });
		expect(s.conv?.emptyPages).toBe(0);
		expect(s.conv?.loadingEarlier).toBe(false);
	});

	it("a reconnect snapshot after prepends keeps the count (the index never rises on a mounted list)", () => {
		let s = open(turn(10));
		s = prepend(s, turn(7));
		s = prepend(s, turn(4));
		expect(s.conv?.prependedRows).toBe(4);
		s = frame(s, { type: "snapshot", conversationId: "c", items: [...turn(10), user(13)], hasEarlier: true, live: emptyLive() });
		expect(s.conv?.prependedRows).toBe(4);
		expect(s.conv?.epoch).toBe(0);
		expect(s.conv?.items).toHaveLength(10);
		expect(s.conv?.hasEarlier).toBe(true);
	});
});

describe("a message typed before the conversation loaded", () => {
	const pending = { requestId: "r", reqId: "q", conversationId: "c", text: "hi", mode: "follow_up" as const, at: 1, state: "pending" as const, attempts: 0 };
	it("keeps the list (and its outgoing row) up instead of the loading skeleton", () => {
		const s = reduce(initialState(), { type: "select", conversationId: "c" });
		expect(s.conv?.loaded).toBe(false);
		expect(transcriptShowsList(s.conv, [])).toBe(false);
		expect(transcriptShowsList(s.conv, [pending])).toBe(true);
		expect(buildRows(s.conv!.items, s.conv!.live, [], [pending]).map((r) => r.kind)).toEqual(["outgoing"]);
	});
	it("shows nothing without a conversation", () => {
		expect(transcriptShowsList(undefined, [pending])).toBe(false);
	});
});

/**
 * The shape of a real conversation that once stopped paging (ids, item kinds and call ids only — no text): parallel tool
 * calls whose results arrive out of order and straddle every page boundary. When a page brings the call of the results the
 * list starts with, those few rows regroup under their call; every other row must keep its place (Virtuoso index =
 * firstItemIndex + position), so the shift is the number of rows the page added. Paging must reach the start.
 */
describe("a real long tool-heavy conversation (fixtures/long-tool-chat.json)", () => {
	type Shape = { type: string; id: string; callId?: string; name?: string; toolCalls?: { callId: string; name: string }[] };
	const toItem = (i: Shape): Item =>
		i.type === "assistant"
			? { type: "assistant", id: i.id, at: 1, text: "", toolCalls: (i.toolCalls ?? []).map((c) => ({ callId: c.callId, name: c.name, arguments: {} })), model: "m" }
			: i.type === "tool_result"
				? { type: "tool_result", id: i.id, at: 1, callId: i.callId!, name: i.name ?? "bash", arguments: {}, output: "", isError: false }
				: { type: "user", id: i.id, at: 1, text: "", source: "owner" };

	it("pages to the start, and every row after the regrouped boundary keeps its Virtuoso index", async () => {
		const { default: shape } = (await import("./fixtures/long-tool-chat.json")) as { default: { snapshot: { items: Shape[] }; pages: { hasEarlier: boolean; items: Shape[] }[] } };
		const keys = (st: AppState) => buildRows(st.conv!.items, undefined, [], []).map((r) => r.key);
		let s = open(shape.snapshot.items.map(toItem));
		for (const page of shape.pages) {
			const before = s;
			s = prepend(s, page.items.map(toItem), page.hasEarlier);
			const shift = s.conv!.prependedRows - before.conv!.prependedRows;
			expect(shift).toBe(committedRowCount(s.conv!.items) - committedRowCount(before.conv!.items));
			// Only the leading orphan results (their call was on this page) may move; everything from the first row with its call onward stays put.
			const orphans = before.conv!.items.findIndex((i) => i.type !== "tool_result");
			const [oldKeys, newKeys] = [keys(before), keys(s)];
			for (const [at, key] of oldKeys.entries()) if (at >= orphans) expect(newKeys.indexOf(key), key).toBe(at + shift);
		}
		expect(s.conv?.hasEarlier).toBe(false);
		expect(s.conv?.items[0]?.id).toBe(shape.pages.at(-1)!.items[0]!.id);
	});
});

describe("rowIndexOfApproval", () => {
	const approval = (id: string, callId: string) => ({ id, conversationId: "c", callId, tool: "bash", summary: "s", arguments: {}, verdict: { action: "ask", class: "write", rule: "r", reason: "r" }, createdAt: 1, expiresAt: 2 }) as never;
	it("finds a parked call's card row above trailing rows, and a card without a call", () => {
		const a1 = approval("a1", "c20");
		const rows = buildRows([user(1), calls(2, "c20"), user(3), user(4)], undefined, [a1], []);
		expect(rows[rowIndexOfApproval(rows, "a1")]?.kind).toBe("tool");
		const lone = approval("a2", "nope");
		const rows2 = buildRows([user(1)], undefined, [lone], []);
		expect(rows2[rowIndexOfApproval(rows2, "a2")]?.kind).toBe("approval");
		expect(rowIndexOfApproval(rows2, "zzz")).toBe(-1);
		expect(rowIndexOfApproval(rows2, undefined)).toBe(-1);
	});
});

describe("welcome panel", () => {
	it("an empty loaded page with older entries behind it is not an empty conversation", () => {
		expect(showsWelcome(0, false, true)).toBe(false);
		expect(showsWelcome(0, false, false)).toBe(true);
		expect(showsWelcome(0, true, false)).toBe(false);
		expect(showsWelcome(3, false, false)).toBe(false);
	});
});

describe("the zero-row pager", () => {
	it("asks again only when the same conversation gained an empty page while connected", () => {
		expect(emptyPagerStep({ id: "a", count: 0 }, "a", 1, true)).toEqual({ mark: { id: "a", count: 1 }, loadEarlier: true });
		expect(emptyPagerStep({ id: "a", count: 1 }, "a", 1, true).loadEarlier).toBe(false);
	});
	it("a chat switch (even from 2 to 0) only resets the mark", () => {
		expect(emptyPagerStep({ id: "a", count: 2 }, "b", 0, true)).toEqual({ mark: { id: "b", count: 0 }, loadEarlier: false });
		expect(emptyPagerStep({ id: "a", count: 0 }, "b", 3, true).loadEarlier).toBe(false);
	});
	it("offline keeps the mark, so the page is asked for once on reconnect", () => {
		const off = emptyPagerStep({ id: "a", count: 0 }, "a", 1, false);
		expect(off).toEqual({ mark: { id: "a", count: 0 }, loadEarlier: false });
		expect(emptyPagerStep(off.mark, "a", 1, true).loadEarlier).toBe(true);
	});
});
