/** Episodes on the primary timeline: reducers, rows, /fold, jumps, the minimap's layout and the pinned primary chat. */
import type { ClientFrame, ConversationSummary, EpisodeFoldItem, EpisodeLandmark, Item, ServerFrame } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { GENERAL_MEMORY_KINDS, validateMemoryForm } from "./settings/memory-lib.ts";
import { foldConversation, seedEpisodeTimeline } from "../mock/episodes.ts";
import { composerSendable, foldHelpNote, foldToast, slashCommandsFor, SLASH_COMMANDS } from "../lib/slash.ts";
import { activeEpisodes, buildRows, episodeTicks, nearestTick, rowIndexOfItem, visibleEntryRange } from "../lib/transcript.ts";
import type { SocketLike } from "../state/client.ts";
import { Controller } from "../state/controller.ts";
import { emptyLive, episodeTarget } from "../state/conv-state.ts";
import { type AppState, initialState, isCurrentPrimary, primaryConvId, reduce } from "../state/store.ts";

const user = (id: string | number): Item => ({ type: "user", id: String(id), at: 1, text: `u${id}`, source: "owner" });
const range = (from: number, to: number): Item[] => Array.from({ length: to - from + 1 }, (_, i) => user(from + i));
const landmark = (id: string, first: number, last: number, at = first): EpisodeLandmark => ({ id, at, category: "change", hint: `hint ${id}`, summary: "", subjects: [], firstEntryId: first, lastEntryId: last });
const foldItem = (id: string, episodeId: string, first: number, last: number, kept = true): EpisodeFoldItem => ({ type: "episode", id, at: 5, kept, episodeId, category: "diagnosis", hint: "Zigbee channel clash", summary: "moved to 25", firstEntryId: first, lastEntryId: last });

const frame = (s: AppState, f: ServerFrame): AppState => reduce(s, { type: "frame", frame: f });
function loaded(items: Item[], extra: Partial<Extract<ServerFrame, { type: "snapshot" }>> = {}): AppState {
	const s = reduce(initialState(), { type: "select", conversationId: "main" });
	return frame(s, { type: "snapshot", conversationId: "main", items, hasEarlier: true, live: emptyLive(), ...extra });
}

describe("store: episodes", () => {
	it("a snapshot carries the episodes (none when absent), an episodes frame replaces them, other chats are ignored", () => {
		const eps = [landmark("ep-1", 1, 10)];
		let s = loaded(range(1, 3), { episodes: eps });
		expect(s.conv?.episodes).toEqual(eps);
		s = frame(s, { type: "episodes", conversationId: "main", episodes: [...eps, landmark("ep-2", 11, 20)] });
		expect(s.conv?.episodes.map((e) => e.id)).toEqual(["ep-1", "ep-2"]);
		expect(frame(s, { type: "episodes", conversationId: "other", episodes: [] })).toBe(s);
		expect(loaded(range(1, 3)).conv?.episodes).toEqual([]);
	});

	it("earlier with around replaces the window, anchors on the jump target and remounts the list", () => {
		let s = loaded(range(300, 320));
		s = reduce(s, { type: "jump", itemId: "50" });
		s = frame(s, { type: "earlier", conversationId: "main", items: range(40, 99), hasEarlier: true, around: true });
		const conv = s.conv!;
		expect(conv.items.map((i) => i.id)).toEqual(range(40, 99).map((i) => i.id));
		expect(conv.ids.has("300")).toBe(false);
		expect(conv.prependedRows).toBe(0);
		expect(conv.epoch).toBe(1);
		expect(conv.jumpTo).toMatchObject({ itemId: "50", mount: true });
		expect(conv.detached).toBe(true);
		expect(conv.hasEarlier).toBe(true);
		// Scrolling up from the new window loads normally, older than its first item.
		s = reduce(s, { type: "earlier_requested" });
		s = frame(s, { type: "earlier", conversationId: "main", items: range(1, 39), hasEarlier: false });
		expect(s.conv?.items[0]?.id).toBe("1");
		expect(s.conv?.items).toHaveLength(99);
		// A snapshot (back to latest) clears the jump and detached flag, and bumps epoch even when the anchor overlaps.
		const epochBefore = s.conv!.epoch;
		s = frame(s, { type: "snapshot", conversationId: "main", items: range(40, 321), hasEarlier: true, live: emptyLive() });
		expect(s.conv?.jumpTo).toBeUndefined();
		expect(s.conv?.detached).toBe(false);
		expect(s.conv?.epoch).toBe(epochBefore + 1);
	});

	it("stays detached across consecutive jumps and drops live items until back to latest", () => {
		let s = loaded(range(300, 320));
		s = reduce(s, { type: "jump", itemId: "50" });
		s = frame(s, { type: "earlier", conversationId: "main", items: range(40, 99), hasEarlier: true, around: true });
		// The next episode's window overlaps the first window's tail (item 99): still not the latest.
		s = reduce(s, { type: "jump", itemId: "120" });
		s = frame(s, { type: "earlier", conversationId: "main", items: range(95, 150), hasEarlier: true, around: true });
		expect(s.conv?.detached).toBe(true);
		expect(frame(s, { type: "items", conversationId: "main", items: [user(321)] })).toBe(s);
	});

	it("an around window lands on the first item after the target when it does not hold the target itself", () => {
		let s = loaded(range(300, 320));
		s = reduce(s, { type: "jump", itemId: "45" });
		s = frame(s, { type: "earlier", conversationId: "main", items: [user(40), user(47), user(48)], hasEarlier: true, around: true });
		expect(s.conv?.prependedRows).toBe(0);
		expect(s.conv?.jumpTo?.itemId).toBe("47");
	});

	it("drops a plain earlier answer the list no longer waits for (a jump replaced the window)", () => {
		const s = loaded(range(10, 20));
		expect(frame(s, { type: "earlier", conversationId: "main", items: range(1, 9), hasEarlier: false })).toBe(s);
	});

	it("episodeTarget: prefers firstEntryId, then first entry in range, then closing divider, and forces around load when straddling", () => {
		const items = [...range(100, 110), foldItem("111", "ep-9", 95, 110)];
		expect(episodeTarget(items, landmark("ep-x", 105, 108))).toBe("105");
		// Entry-range match (100) beats the closing fold divider (111) when hasEarlier is false.
		expect(episodeTarget(items, landmark("ep-9", 95, 110), false)).toBe("100");
		// When hasEarlier is true and the episode started before the oldest loaded item (95 < 100), return undefined so aroundId loads 95!
		expect(episodeTarget(items, landmark("ep-9", 95, 110), true)).toBeUndefined();
		// Fallback to the closing fold divider when all raw entries of the range were compacted out.
		expect(episodeTarget([user(50), foldItem("111", "ep-compacted", 60, 70)], landmark("ep-compacted", 60, 70), true)).toBe("111");
		expect(episodeTarget(items, landmark("ep-z", 1, 50))).toBeUndefined();
		// Detached window: the episode's closing divider must be loaded, else the window around it is requested.
		expect(episodeTarget(items, landmark("ep-9", 95, 110), false, true)).toBe("100");
		expect(episodeTarget(range(100, 110), landmark("ep-9", 100, 110), false, true)).toBeUndefined();
		expect(episodeTarget(range(100, 110), landmark("ep-9", 100, 110), false, false)).toBe("100");
	});

	it("correlates concurrent around jumps and ignores stale around responses after an in-place jump or snapshot", () => {
		let s = loaded(range(300, 320));
		s = reduce(s, { type: "around_requested", conversationId: "main", itemId: "40", seq: 1 });
		s = reduce(s, { type: "around_requested", conversationId: "main", itemId: "140", seq: 2 });
		// First response arrives for seq 1: dropped while seq 2 is still queued.
		s = frame(s, { type: "earlier", conversationId: "main", items: range(30, 89), hasEarlier: true, around: true });
		expect(s.conv?.items[0]?.id).toBe("300");
		// Second response arrives for seq 2: applied and anchored on 140.
		s = frame(s, { type: "earlier", conversationId: "main", items: range(130, 189), hasEarlier: true, around: true });
		expect(s.conv?.prependedRows).toBe(0);
		// Now another around request starts, then an in-place jump cancels it: the late around frame is dropped.
		s = reduce(s, { type: "around_requested", conversationId: "main", itemId: "40", seq: 3 });
		s = reduce(s, { type: "jump", itemId: "150" });
		s = frame(s, { type: "earlier", conversationId: "main", items: range(30, 89), hasEarlier: true, around: true });
		expect(s.conv?.items[0]?.id).toBe("130");
		expect(s.conv?.jumpTo?.itemId).toBe("150");
	});
});

describe("rows", () => {
	it("maps an episode fold item to an episode row keyed ep:<id>", () => {
		const it = foldItem("42", "ep-1", 1, 41);
		const rows = buildRows([user(41), it], undefined, [], []);
		expect(rows[1]).toEqual({ kind: "episode", key: "ep:42", item: it, itemId: "42" });
		expect(rowIndexOfItem(rows, "42")).toBe(1);
	});
});

describe("/fold", () => {
	it("is offered to admins and members on a primary chat only (never by default on non-primary chats)", () => {
		expect(slashCommandsFor(true, true)).toBe(SLASH_COMMANDS);
		expect(slashCommandsFor(true).some((c) => c.name === "fold")).toBe(false);
		expect(slashCommandsFor(true, false).some((c) => c.name === "fold")).toBe(false);
		expect(slashCommandsFor(false).map((c) => c.name)).toEqual(["new", "approvals", "help"]);
		expect(slashCommandsFor(false, true).map((c) => c.name)).toEqual(["new", "fold", "approvals", "help"]);
	});

	it("Help lists /fold for anyone with a primary chat and says where it works when another chat is open", () => {
		expect(slashCommandsFor(false, true).some((c) => c.name === "fold")).toBe(true);
		expect(foldHelpNote(false, true)).toBeUndefined();
		expect(foldHelpNote(false, false)).toBe("in Home");
		expect(foldHelpNote(true, false)).toBe("in Main");
		// The primary chat's real title when it has been renamed; the default when it has none.
		expect(foldHelpNote(false, false, "Kitchen things")).toBe("in Kitchen things");
		expect(foldHelpNote(true, false, "  ")).toBe("in Main");
	});

	it("a locked composer (someone else's run) still sends a known slash command, never a message", () => {
		const commands = slashCommandsFor(false, false);
		expect(composerSendable("hello", true, commands)).toBe(false);
		expect(composerSendable("/new Kitchen", true, commands)).toBe(true);
		expect(composerSendable("/nope", true, commands)).toBe(false);
		expect(composerSendable("   ", false, commands)).toBe(false);
		expect(composerSendable("hello", false, commands)).toBe(true);
		expect(SLASH_COMMANDS.find((c) => c.name === "fold")?.description).toBe("Seal finished work into an episode and clear context");
	});

	it("says what the fold did", () => {
		expect(foldToast({ folded: true, kept: true, hint: "Zigbee channel clash" })).toBe("Saved episode: Zigbee channel clash");
		expect(foldToast({ folded: true, kept: false })).toBe("Folded routine session.");
		expect(foldToast({ folded: false, reason: "Too short" })).toBe("Too short");
		expect(foldToast(undefined)).toBe("Nothing to fold yet.");
	});
});

describe("primary chat & memory editor isolation", () => {
	it("picks the primary chat by its explicit isPrimary flag", () => {
		const c = (id: string, isPrimary?: boolean, updatedAt = 1): ConversationSummary => ({ id, kind: "chat", title: id, status: "idle", updatedAt, ...(isPrimary === undefined ? {} : { isPrimary }) });
		expect(primaryConvId({ conversations: [c("side", false), c("home-7", true)], rootConversationId: "side" })).toBe("home-7");
		expect(isCurrentPrimary({ currentId: "side", conversations: [c("side", false), c("home-7", true)], rootConversationId: "side" })).toBe(false);
		expect(isCurrentPrimary({ currentId: "home-7", conversations: [c("side", false), c("home-7", true)], rootConversationId: "side" })).toBe(true);
	});

	it("keeps Main as an admin's primary chat even when members' Homes are updated more recently", () => {
		const homeA: ConversationSummary = { id: "12", kind: "chat", title: "Home", status: "idle", updatedAt: 3_000, isPrimary: true, ownerUserId: 2, visibility: "private" };
		const homeB: ConversationSummary = { id: "15", kind: "chat", title: "Home", status: "idle", updatedAt: 2_000, isPrimary: true, ownerUserId: 3, visibility: "private" };
		const main: ConversationSummary = { id: "1", kind: "chat", title: "Main", status: "idle", updatedAt: 1_000, isPrimary: true };
		// Server sends conversations sorted by updatedAt DESC, so both members' Homes precede Main.
		const adminState = { conversations: [homeA, homeB, main], rootConversationId: "1" };
		expect(primaryConvId(adminState)).toBe("1");
		expect(isCurrentPrimary({ ...adminState, currentId: "1" })).toBe(true);
		expect(isCurrentPrimary({ ...adminState, currentId: "12" })).toBe(false);
		expect(isCurrentPrimary({ ...adminState, currentId: "15" })).toBe(false);
		// Member view: their own Home is rootConversationId and only their chats are present.
		const memberState = { conversations: [homeA], rootConversationId: "12" };
		expect(primaryConvId(memberState)).toBe("12");
		expect(isCurrentPrimary({ ...memberState, currentId: "12" })).toBe(true);
	});

	it("hides episode from general memory choices and form validation", () => {
		expect(GENERAL_MEMORY_KINDS).not.toContain("episode");
		const limits = { titleMax: 120, bodyMaxBytes: 4096, subjectsMax: 10, subjectMax: 200, maxEntries: 2000 };
		expect(validateMemoryForm({ kind: "episode", title: "t", body: "b", subjects: "" }, limits).kind).toBe("pick a kind");
	});
});

describe("minimap layout", () => {
	it("orders ticks top to bottom, keeps at least 8px between clustered ones and stays on the track", () => {
		const ats = [0, 1, 2, 3, 1_000_000];
		const tops = episodeTicks(ats, 300);
		expect(tops).toHaveLength(5);
		for (let i = 1; i < tops.length; i++) expect(tops[i]! - tops[i - 1]!).toBeGreaterThanOrEqual(8 - 1e-9);
		expect(tops[0]).toBeGreaterThanOrEqual(0);
		expect(tops[4]).toBeLessThanOrEqual(300);
		expect(episodeTicks([5], 100)).toEqual([50]);
		// More ticks than 8px each can hold: evenly squeezed, still inside the track.
		const tight = episodeTicks(Array.from({ length: 11 }, () => 1), 40);
		expect(tight[10]).toBeLessThanOrEqual(40);
		expect(tight[1]! - tight[0]!).toBeCloseTo(4);
	});

	it("finds the nearest tick and the visible entry range (episode divider rows count their own itemId, not the whole folded span)", () => {
		expect(nearestTick([10, 50, 90], 62)).toBe(1);
		expect(nearestTick([], 5)).toBe(-1);
		const rows = buildRows([user("e1"), user(20), foldItem("31", "ep-1", 1, 30), user(32)], undefined, [], []);
		expect(visibleEntryRange(rows, 0, 0)).toBeNull();
		expect(visibleEntryRange(rows, 2, 3)).toEqual({ lo: 31, hi: 32 });
	});

	it("highlights the episodes on screen, else the nearest one", () => {
		const eps = [landmark("a", 1, 80), landmark("b", 101, 180), landmark("c", 201, 280)];
		expect([...activeEpisodes(eps, { lo: 150, hi: 210 })]).toEqual(["b", "c"]);
		expect([...activeEpisodes(eps, { lo: 185, hi: 190 })]).toEqual(["b"]);
		expect([...activeEpisodes(eps, { lo: 400, hi: 420 })]).toEqual(["c"]);
		expect(activeEpisodes(eps, null).size).toBe(0);
	});
});

class FakeSocket implements SocketLike {
	sent: ClientFrame[] = [];
	onopen: (() => void) | null = null;
	onclose: ((ev?: { code?: number; reason?: string }) => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((ev: { data: unknown }) => void) | null = null;
	send(data: string) {
		this.sent.push(JSON.parse(data) as ClientFrame);
	}
	close() {}
	deliver(f: ServerFrame) {
		this.onmessage?.({ data: JSON.stringify(f) });
	}
	last(): ClientFrame & { reqId?: string } {
		return this.sent[this.sent.length - 1]!;
	}
	ack(data?: unknown) {
		this.deliver({ type: "ack", reqId: this.last().reqId!, ok: true, ...(data === undefined ? {} : { data: data as never }) });
	}
}

describe("controller: fold and episode jumps", () => {
	let ctl: Controller | undefined;
	afterEach(() => ctl?.stop());

	function connect(items: Item[]): { ctl: Controller; sock: FakeSocket } {
		const sock = new FakeSocket();
		ctl = new Controller({ createSocket: () => sock });
		ctl.start();
		sock.onopen?.();
		sock.deliver({ type: "hello", agent: { name: "jeffi", version: "1", protocol: 1, modelReady: true, vault: "absent" }, hosts: [], conversations: [{ id: "main", kind: "chat", title: "Main", status: "idle", updatedAt: 1, isPrimary: true }], rootConversationId: "main", serverTime: 0 });
		sock.deliver({ type: "snapshot", conversationId: "main", items, hasEarlier: true, live: emptyLive(), episodes: [landmark("old", 40, 60), landmark("new", 305, 310)] });
		return { ctl, sock };
	}

	it("fold sends a fold frame for the open chat and resolves with its ack", async () => {
		const { ctl, sock } = connect(range(300, 320));
		const done = ctl.fold();
		expect(sock.last()).toMatchObject({ type: "fold", conversationId: "main" });
		sock.ack({ folded: true, kept: true, hint: "Zigbee" });
		const r = await done;
		expect(r.ok && foldToast(r.data as never)).toBe("Saved episode: Zigbee");
	});

	it("jumps straight to an episode inside the loaded window (no request)", async () => {
		const { ctl, sock } = connect(range(300, 320));
		const before = sock.sent.length;
		await ctl.jumpToEpisode(ctl.state.conv!.episodes[1]!);
		expect(sock.sent.length).toBe(before);
		expect(ctl.state.conv?.jumpTo).toMatchObject({ itemId: "305" });
		expect(ctl.state.conv?.jumpTo?.mount).toBeUndefined();
	});

	it("loads the window around an older episode, lands on it, then loads earlier from the new oldest item", async () => {
		const { ctl, sock } = connect(range(300, 320));
		const jumping = ctl.jumpToEpisode(ctl.state.conv!.episodes[0]!);
		expect(sock.last()).toMatchObject({ type: "load_earlier", conversationId: "main", aroundId: "40", endId: "61", limit: 60 });
		sock.deliver({ type: "earlier", conversationId: "main", items: range(30, 89), hasEarlier: true, around: true });
		sock.ack();
		await jumping;
		const conv = ctl.state.conv!;
		expect(conv.items[0]?.id).toBe("30");
		expect(conv.prependedRows).toBe(0);
		expect(conv.jumpTo).toMatchObject({ itemId: "40", mount: true });
		expect(conv.detached).toBe(true);
		ctl.loadEarlier();
		expect(sock.last()).toMatchObject({ type: "load_earlier", conversationId: "main", beforeId: "30", limit: 100 });
		// Back to latest: subscribing again brings a fresh snapshot.
		ctl.latest();
		expect(sock.last()).toMatchObject({ type: "subscribe", conversationId: "main" });
	});

	it("forgets the pending jump when the window cannot be loaded", async () => {
		const { ctl, sock } = connect(range(300, 320));
		const jumping = ctl.jumpToEpisode(ctl.state.conv!.episodes[0]!);
		sock.deliver({ type: "ack", reqId: sock.last().reqId!, ok: false, error: "not_found" });
		await jumping;
		expect(ctl.state.conv?.jumpTo).toBeUndefined();
	});
});

describe("mock episodes", () => {
	it("seeds a primary timeline with numeric ids, four kept episodes and their dividers", () => {
		const { items, episodes } = seedEpisodeTimeline(1_000_000_000_000);
		expect(episodes.map((e) => e.category)).toEqual(["diagnosis", "change", "setup", "decision"]);
		expect(items.every((i) => Number.isFinite(Number(i.id)))).toBe(true);
		const folds = items.filter((i): i is EpisodeFoldItem => i.type === "episode");
		expect(folds.filter((f) => f.kept).map((f) => f.episodeId)).toEqual(["ep-1", "ep-2", "ep-3", "ep-4"]);
		expect(folds.filter((f) => !f.kept)).toHaveLength(4);
		for (const e of episodes) expect(episodeTarget(items, e)).toBe(String(e.firstEntryId));
	});

	it("fold seals what came since the last fold, or says there is nothing to fold", () => {
		const { items } = seedEpisodeTimeline(1_000_000_000_000);
		const r = foldConversation(items, 5);
		expect(r.ack).toMatchObject({ folded: true, kept: true });
		expect(r.item).toMatchObject({ type: "episode", id: "461", firstEntryId: 401, lastEntryId: 460, episodeId: r.episode?.id });
		expect(foldConversation([...items, r.item!], 6).ack).toEqual({ folded: false, reason: "Nothing to fold yet: too little since the last episode." });
	});
});
