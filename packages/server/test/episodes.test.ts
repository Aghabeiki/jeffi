/**
 * Episodic folding of primary chats (src/harness/episodes.ts) and its wiring: primary-slot stamping and protection,
 * prompt-cache safety, the adaptive idle thresholds, curator deferral, keep/merge, manual fold, the fold item and
 * `load_earlier` around an entry. Hermetic: an in-memory pi-durable Harness with the faux provider, a fake memory port
 * and a fake clock (only `Date` is faked; timers stay real).
 */
import type { ConversationSummary, EpisodeLandmark, MemoryEntryView } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { type Conversation, type ConversationId, createRegistry, type EntryRecord, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteConversations } from "../src/api/conversation-delete.ts";
import { loadEarlier } from "../src/api/transcript-page.ts";
import { foldConversation, frameFor, homeConversationId, mayDeleteConversation, MEMBER_FRAMES, runStarterUserIdAt } from "../src/api/frames.ts";
import { buildLive, CallIndex, entryToItem, USER_ENTRY_KIND } from "../src/api/mapping.ts";
import { updateConversation } from "../src/api/conversation-update.ts";
import { type ConversationMeta, ConversationMetaDoc, isPrimaryConversation, LastSessionDoc, sandboxOf, writeMeta } from "../src/harness/docs.ts";
import type { Curation } from "../src/harness/episode-curator.ts";
import { type Curate, EpisodeService } from "../src/harness/episodes.ts";
import { createPromptExtension, EPISODE_RULE } from "../src/harness/prompt.ts";
import type { AgentRuntime } from "../src/harness/runtime.ts";
import type { Guard } from "../src/guard/types.ts";
import type { EpisodeMemoryPort } from "../src/memory/episodes-store.ts";

const ctx = BACKGROUND_CONTEXT;
const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);
const guard = { redact: (text: string) => text.replace(/hunter2/g, "[REDACTED]") } as unknown as Guard;

type Stored = EpisodeLandmark & { conversationId: string; ownerUserId: number | undefined };

function fakePort() {
	const episodes = new Map<string, Stored>();
	const calls = { save: 0, update: [] as string[] };
	let next = 0;
	const view = ({ conversationId: _c, ownerUserId: _o, ...landmark }: Stored): EpisodeLandmark => landmark;
	const port: EpisodeMemoryPort = {
		saveEpisode(input) {
			calls.save++;
			const id = `ep-${++next}`;
			episodes.set(id, { id, at: input.now ?? Date.now(), category: input.category, hint: input.hint, summary: input.summary, subjects: input.subjects, firstEntryId: input.firstEntryId, lastEntryId: input.lastEntryId, conversationId: input.conversationId, ownerUserId: input.ownerUserId });
			return { id } as MemoryEntryView;
		},
		updateEpisode(id, input) {
			calls.update.push(id);
			const found = episodes.get(id);
			if (found === undefined || found.conversationId !== input.conversationId || found.ownerUserId !== input.ownerUserId) throw new Error("archived");
			Object.assign(found, { category: input.category, hint: input.hint, summary: input.summary, subjects: input.subjects, lastEntryId: input.lastEntryId, at: input.now ?? found.at });
			return { id } as MemoryEntryView;
		},
		listEpisodes: (scope) => [...episodes.values()].filter((e) => e.conversationId === scope.conversationId && e.ownerUserId === scope.ownerUserId).sort((a, b) => b.at - a.at).slice(0, scope.limit ?? 50).map(view),
		searchEpisodes: () => [],
		getEpisode: (id, scope) => {
			const found = episodes.get(id);
			return found === undefined || found.conversationId !== scope.conversationId || found.ownerUserId !== scope.ownerUserId ? undefined : view(found);
		},
	};
	return { port, episodes, calls };
}

const kept = (over: Partial<Curation> = {}): Curation => ({ complete: true, continuesPrevious: false, keep: true, category: "diagnosis", hint: "Fixed the zigbee coordinator dropping off", summary: "Zigbee2MQTT lost the coordinator; replugged it.", subjects: ["zigbee2mqtt"], ...over });

let harness: Harness;
let faux: ReturnType<typeof fauxProvider>;
let store: ReturnType<typeof fakePort>;
let service: EpisodeService;
let curate: ReturnType<typeof vi.fn<Curate>>;
let pending: number;
/** The primary ids the background tick checks (the runtime derives them from `listConversations`). */
let primaryIds: string[];
const track = (c: Conversation) => primaryIds.push(String(c.id));

const PRIMARY: ConversationMeta = { kind: "chat", title: "Main", origin: "interactive", createdAt: T0, updatedAt: T0, source: "owner", slot: "primary" };

async function chat(meta: ConversationMeta = PRIMARY): Promise<Conversation> {
	return harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" } }, init: async (tx, id) => writeMeta(await tx.doc(ConversationMetaDoc, id), meta) }, ctx);
}

async function turn(conversation: Conversation, text: string, reply = "Done."): Promise<void> {
	faux.appendResponses([fauxAssistantMessage([fauxText(reply)])]);
	await conversation.submit({ type: "input", content: text }, ctx);
	await conversation.waitForIdle(ctx);
}

const at = (ms: number) => vi.setSystemTime(T0 + ms);
const active = async (c: Conversation) => (await c.context(ctx)).entries;
const systems = async (c: Conversation) => (await active(c)).filter((e) => e.kind === "pi.system");
const episodesSection = (entry: EntryRecord | undefined) => ((entry?.model?.[0] as { sections?: Record<string, string | null> } | undefined)?.sections ?? {}).episodes;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	at(0);
	faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	store = fakePort();
	pending = 0;
	curate = vi.fn<Curate>(async () => kept());
	const registry = createRegistry();
	const live: { service?: EpisodeService } = {};
	registry.install(createPromptExtension({ hosts: () => [], episodes: async (meta, id, context) => live.service?.renderPromptSection(id, meta, context) }));
	harness = await Harness.open(new MemoryStorage(), { models, registry, identity: { attribution: null }, onReport: () => undefined }, ctx);
	primaryIds = [];
	service = live.service = new EpisodeService({
		harness,
		memory: store.port,
		approvals: { list: () => Array.from({ length: pending }) },
		modelSetup: { models, ref: { provider: "faux", modelId: "faux-1" } },
		redact: (text) => guard.redact(text),
		primaryIds: async () => primaryIds,
		curate,
	});
});

afterEach(async () => {
	service.stop();
	await harness.close(ctx);
	vi.useRealTimers();
});

describe("primary slot", () => {
	it("marks the admins' Main and a member's private Home primary, never a household or voice chat", () => {
		const admin = { role: "admin" as const, canAutomations: false };
		const member = { role: "member" as const, canAutomations: false };
		const home: ConversationMeta = { ...PRIMARY, title: "Home", ownerUserId: 7, visibility: "private" };
		expect(sandboxOf(PRIMARY)).toEqual({ member: false, automations: false, primary: true });
		expect(sandboxOf({ ...PRIMARY, ownerUserId: 1 }, () => admin)).toEqual({ member: false, automations: false, primary: true });
		expect(sandboxOf(home, () => member)).toEqual({ member: true, automations: false, primary: true });
		expect(sandboxOf({ ...home, visibility: "household" }, () => member)).toEqual({ member: true, automations: false });
		expect(sandboxOf({ ...home, source: "assist" }, () => member)).toEqual({ member: true, automations: false });
		expect(sandboxOf({ ...home, slot: undefined }, () => member)).toEqual({ member: true, automations: false });
		expect(isPrimaryConversation({ ...PRIMARY, kind: "subagent" })).toBe(false);
		expect(MEMBER_FRAMES.has("fold")).toBe(true);
	});

	it("refuses deleting a primary chat for admins and members, and skips it when deleting every archived chat", async () => {
		const main: ConversationSummary = { id: "1", kind: "chat", title: "Main", status: "idle", updatedAt: 0, isPrimary: true };
		const home: ConversationSummary = { id: "5", kind: "chat", title: "Home", status: "idle", updatedAt: 0, ownerUserId: 7, visibility: "private", isPrimary: true, archived: true };
		const scratch: ConversationSummary = { ...home, id: "6", title: "scratch", isPrimary: undefined, archived: undefined };
		const admin = { userId: 1, role: "admin" as const };
		const member = { userId: 7, role: "member" as const };
		expect(mayDeleteConversation(home, admin, "1")).toBe(false);
		expect(mayDeleteConversation(home, member, "1")).toBe(false);
		expect(mayDeleteConversation(main, admin, "1")).toBe(false);
		expect(mayDeleteConversation(scratch, member, "1")).toBe(true);
		const runtime = { rootId: 1, listConversations: async () => [main, home, scratch] } as unknown as AgentRuntime;
		await expect(deleteConversations(runtime, { conversationId: "1" })).rejects.toThrow("Main can't be deleted");
		await expect(deleteConversations(runtime, { conversationId: "5" }, { allow: (s) => mayDeleteConversation(s, member, "1") })).rejects.toThrow("primary chat");
		// Someone who may not touch it at all still learns nothing about it.
		await expect(deleteConversations(runtime, { conversationId: "5" }, { allow: (s) => mayDeleteConversation(s, { userId: 9, role: "member" }, "1") })).rejects.toThrow("unknown conversation 5");
		expect(await deleteConversations(runtime, { allArchived: true })).toEqual({ deleted: [], skipped: [] });
	});

	it("refuses archiving a primary chat or sharing it with the household (member Home and admin Main)", async () => {
		const main = await chat();
		const home = await chat({ ...PRIMARY, title: "Home", ownerUserId: 7, visibility: "private" });
		const list = async (): Promise<ConversationSummary[]> =>
			Promise.all([main, home].map(async (c) => {
				const meta = (await harness.snapshot(ConversationMetaDoc, c.id, ctx))!;
				return { id: String(c.id), kind: "chat", title: meta.title, status: "idle", updatedAt: 0, ...(meta.ownerUserId === undefined ? {} : { ownerUserId: meta.ownerUserId }), ...(isPrimaryConversation(meta) ? { isPrimary: true } : {}) } as ConversationSummary;
			}));
		const runtime = { rootId: main.id, harness, listConversations: list } as unknown as AgentRuntime;
		const member = { userId: 7, role: "member" as const };
		await expect(updateConversation(runtime, { conversationId: String(home.id), archived: true }, member)).rejects.toThrow(/primary/);
		await expect(updateConversation(runtime, { conversationId: String(home.id), visibility: "household" }, { userId: 1, role: "admin" })).rejects.toThrow(/primary/);
		await expect(updateConversation(runtime, { conversationId: String(home.id), archived: true }, { userId: 1, role: "admin" })).rejects.toThrow(/primary/);
		await expect(updateConversation(runtime, { conversationId: String(main.id), archived: true }, { userId: 1, role: "admin" })).rejects.toThrow("Main can't be archived");
		await expect(updateConversation(runtime, { conversationId: String(main.id), visibility: "household" }, { userId: 1, role: "admin" })).rejects.toThrow("other than Main");
	});

	it("stamps a member's new Home primary, backfills an existing Home once (re-syncing its tools), and then reuses it", async () => {
		const ids: ConversationId[] = [];
		const created: unknown[] = [];
		const synced: string[] = [];
		const runtime = {
			harness,
			conversationPrefs: { setArchived: () => undefined },
			listConversations: async () =>
				Promise.all(ids.map(async (id) => {
					const meta = (await harness.snapshot(ConversationMetaDoc, id, ctx))!;
					return { id: String(id), kind: meta.kind, title: meta.title, status: "idle", updatedAt: 0, ownerUserId: meta.ownerUserId, visibility: meta.visibility, ...(isPrimaryConversation(meta) ? { isPrimary: true } : {}) };
				})),
			createConversation: async (options: { title: string; primary?: boolean; owner: { userId: number; visibility: "private" } }) => {
				created.push(options);
				const c = await chat({ ...PRIMARY, title: options.title, ownerUserId: options.owner.userId, visibility: options.owner.visibility, slot: options.primary === true ? "primary" : undefined });
				ids.push(c.id);
				return c;
			},
			syncConversationTools: async (id: string) => void synced.push(id),
		} as unknown as AgentRuntime;
		const actor = (userId: number) => ({ userId, role: "member" as const, canAutomations: false });
		// A new member: a primary Home is made.
		const fresh = await homeConversationId(runtime, actor(7), new Map());
		expect(created).toMatchObject([{ title: "Home", primary: true }]);
		expect((await harness.snapshot(ConversationMetaDoc, Number(fresh) as ConversationId, ctx))?.slot).toBe("primary");
		// A member with chats but no primary one: a voice chat is skipped, their oldest private chat becomes primary once.
		const voice = await chat({ ...PRIMARY, title: "Voice", ownerUserId: 8, visibility: "private", source: "assist", slot: undefined });
		const older = await chat({ ...PRIMARY, title: "Older", ownerUserId: 8, visibility: "private", slot: undefined });
		const home = await chat({ ...PRIMARY, title: "Home", ownerUserId: 8, visibility: "private", slot: undefined });
		const later = await chat({ ...PRIMARY, title: "Later", ownerUserId: 8, visibility: "private", slot: undefined });
		ids.push(voice.id, older.id, home.id, later.id);
		expect(await homeConversationId(runtime, actor(8), new Map())).toBe(String(home.id));
		expect(await homeConversationId(runtime, actor(8), new Map())).toBe(String(home.id));
		expect(synced).toEqual([String(home.id)]);
		expect((await harness.snapshot(ConversationMetaDoc, home.id, ctx))?.slot).toBe("primary");
		expect((await harness.snapshot(ConversationMetaDoc, later.id, ctx))?.slot).toBeUndefined();
		expect((await harness.snapshot(ConversationMetaDoc, older.id, ctx))?.slot).toBeUndefined();
		expect(created).toHaveLength(1);
	});
});

describe("prompt cache prefix", () => {
	it("keeps the episodes section byte-stable through a session (one pi.system), and changes it only at a fold", async () => {
		const main = await chat();
		store.port.saveEpisode({ conversationId: String(main.id), ownerUserId: undefined, category: "setup", hint: "Set up the garage door sensor", summary: "s", subjects: ["garage"], firstEntryId: 1, lastEntryId: 2, now: T0 - 2 * HOUR });
		for (const [i, text] of ["is the garage door closed?", "and the back door?", "thanks"].entries()) {
			at(i * 10 * MIN);
			await turn(main, text);
			await service.tick();
			// Settings → Memory edits an episode mid-session: the shown index still does not change.
			if (i === 0) store.episodes.get("ep-1")!.hint = "edited mid-session";
		}
		const shown = await systems(main);
		expect(shown).toHaveLength(1);
		const section = episodesSection(shown[0]);
		expect(section).toContain("ep-1 (2026-12-01, setup): Set up the garage door sensor [garage]");
		expect(section).toMatch(/^<episodes>\nPast episodes of this chat \(call episode_recall[^\n]*\n<untrusted source="episode-index">/);
		expect(curate).not.toHaveBeenCalled();
		// Simulating a daemon restart (a brand-new EpisodeService with no in-memory state) still keeps the active session's section byte-identical!
		service.stop();
		const models = createModels();
		models.setProvider(faux.provider);
		service = new EpisodeService({
			harness,
			memory: store.port,
			approvals: { list: () => [] },
			modelSetup: { models, ref: { provider: "faux", modelId: "faux-1" } },
			redact: (text) => guard.redact(text),
			primaryIds: async () => primaryIds,
			curate,
		});
		await turn(main, "after restart, still same session");
		expect(await systems(main)).toHaveLength(1);
		// A fold starts a new context; its first request writes a fresh baseline with the new index.
		expect((await service.foldNow(String(main.id))).folded).toBe(true);
		await turn(main, "new topic");
		const after = await systems(main);
		expect(after).toHaveLength(1);
		expect(episodesSection(after[0])).toContain("Last folded session (2026-12-01, episode ep-2)");
		expect(episodesSection(after[0])).toContain("edited mid-session");
		// A manual /reset also starts a fresh context that renders the latest episodes.
		store.episodes.get("ep-1")!.hint = "edited before reset";
		await main.reset(undefined, ctx);
		await turn(main, "after manual reset");
		expect(episodesSection((await systems(main))[0])).toContain("edited before reset");
	});

	it("includes the Episodes operating rule only in primary chats (Main and member Home)", async () => {
		const ext = createPromptExtension({ hosts: () => [], ownerOf: (id) => ({ role: id === 1 ? "admin" : "member", canAutomations: false }) });
		const rulesOf = async (meta: ConversationMeta) => {
			const sec = ext.sections!.find((s) => s.key === "operating_rules")!;
			return (await sec.render({ conversationId: 1 as ConversationId, shown: {}, read: { snapshot: async () => meta } } as never, ctx)) ?? "";
		};
		expect(await rulesOf(PRIMARY)).toContain(EPISODE_RULE);
		expect(await rulesOf({ ...PRIMARY, ownerUserId: 7, visibility: "private" })).toContain(EPISODE_RULE);
		expect(await rulesOf({ ...PRIMARY, slot: undefined })).not.toContain(EPISODE_RULE);
		expect(await rulesOf({ ...PRIMARY, ownerUserId: 7, slot: undefined })).not.toContain(EPISODE_RULE);
		expect(await rulesOf({ ...PRIMARY, visibility: "household" })).not.toContain(EPISODE_RULE);
		expect(await rulesOf({ ...PRIMARY, source: "assist" })).not.toContain(EPISODE_RULE);
		expect(await rulesOf({ ...PRIMARY, kind: "subagent", origin: "unattended" })).not.toContain(EPISODE_RULE);
	});

	it("renders nothing for a non-primary chat or a primary one with no episodes yet", async () => {
		const other = await chat({ ...PRIMARY, slot: undefined });
		const main = await chat();
		await turn(other, "hello");
		await turn(main, "hello");
		expect(episodesSection((await systems(other))[0])).toBeUndefined();
		expect(episodesSection((await systems(main))[0])).toBeUndefined();
		expect(await service.renderPromptSection(main.id, { ...PRIMARY, visibility: "household" })).toBeUndefined();
	});
});

describe("adaptive idle thresholds", () => {
	it("never folds a light session under 4 h (the 65 min floor included), and folds it at 4 h", async () => {
		const main = await chat();
		track(main);
		await turn(main, "turn on the kitchen light");
		for (const idle of [30 * MIN, 64 * MIN, 75 * MIN, 4 * HOUR - MIN]) {
			at(idle);
			await service.tick();
			expect(curate).not.toHaveBeenCalled();
		}
		at(4 * HOUR);
		await service.tick();
		expect(curate).toHaveBeenCalledTimes(1);
		expect((await active(main))[0]?.kind).toBe("pi.reset");
	});

	it("does not read a chat's transcript while it is inside the 65 min floor", async () => {
		const main = await chat();
		track(main);
		await turn(main, "turn on the kitchen light");
		const context = vi.spyOn(Object.getPrototypeOf(main), "context");
		at(30 * MIN);
		await service.tick();
		expect(context).not.toHaveBeenCalled();
		at(4 * HOUR);
		await service.tick();
		expect(context).toHaveBeenCalled();
		context.mockRestore();
	});

	it("does not count the system prompt: a short exchange under a 60k-character prompt stays light", async () => {
		const fat = createRegistry();
		fat.install(createPromptExtension({ hosts: () => [], customInstructions: () => "Always be thorough. ".repeat(3_000) }));
		await harness.close(ctx);
		const models = createModels();
		models.setProvider(faux.provider);
		harness = await Harness.open(new MemoryStorage(), { models, registry: fat, identity: { attribution: null }, onReport: () => undefined }, ctx);
		service = new EpisodeService({ harness, memory: store.port, approvals: { list: () => [] }, modelSetup: { models, ref: { provider: "faux", modelId: "faux-1" } }, redact: (t) => t, primaryIds: async () => primaryIds, curate });
		const main = await chat();
		track(main);
		await turn(main, "lights off in the den");
		expect(JSON.stringify((await systems(main))[0]?.model).length).toBeGreaterThan(60_000);
		at(76 * MIN);
		await service.tick();
		expect(curate).not.toHaveBeenCalled();
		at(4 * HOUR);
		await service.tick();
		expect(curate).toHaveBeenCalledTimes(1);
	});

	it("folds a heavy session (>= 12k tokens) at 75 min, never before the 65 min floor", async () => {
		const main = await chat();
		track(main);
		await turn(main, `here is the full log:\n${"x".repeat(50_000)}`);
		for (const idle of [MIN, 64 * MIN, 74 * MIN]) {
			at(idle);
			await service.tick();
		}
		expect(curate).not.toHaveBeenCalled();
		at(75 * MIN);
		await service.tick();
		expect(curate).toHaveBeenCalledTimes(1);
		expect((await harness.snapshot(LastSessionDoc, main.id, ctx))?.sealedAt).toBe(T0 + 75 * MIN);
	});

	it("waits while the chat is busy (a pending approval), and a session without an answer is not folded", async () => {
		const main = await chat();
		track(main);
		await main.submit({ type: "input", content: "hello?" }, ctx);
		await main.waitForIdle(ctx); // no faux response queued: the run fails without an answer
		at(5 * HOUR);
		await service.tick();
		expect(curate).not.toHaveBeenCalled();
		await turn(main, "check the NAS");
		pending = 1;
		at(10 * HOUR);
		await service.tick();
		expect(curate).not.toHaveBeenCalled();
		pending = 0;
		await service.tick();
		expect(curate).toHaveBeenCalledTimes(1);
	});
});

describe("curator decisions", () => {
	it("defers an unfinished session up to 12 h without asking the curator again, then folds it", async () => {
		const main = await chat();
		track(main);
		curate.mockResolvedValue({ ...kept(), complete: false });
		await turn(main, "my thermostat schedule is off", "Should I move the morning setpoint to 6:30?");
		at(4 * HOUR);
		await service.tick();
		at(5 * HOUR);
		await service.tick();
		at(11 * HOUR);
		await service.tick();
		expect(curate).toHaveBeenCalledTimes(1);
		expect((await active(main))[0]?.kind).not.toBe("pi.reset");
		at(12 * HOUR + MIN);
		await service.tick();
		expect(curate).toHaveBeenCalledTimes(1);
		expect((await active(main))[0]?.kind).toBe("pi.reset");
		expect(store.calls.save).toBe(1);
	});

	it("retries a failed curator after 15 min (not 12 h), asks again after new turns, and aborts atomically on races", async () => {
		const main = await chat();
		track(main);
		curate.mockResolvedValueOnce("sorry, I can't").mockResolvedValueOnce({ ...kept(), complete: false });
		await turn(main, "plan dinner");
		at(4 * HOUR);
		await service.tick();
		expect(await service.tick().then(() => curate.mock.calls.length)).toBe(1);
		// At 4h + 16m (past CURATOR_RETRY_MS = 15m), the failed curation is retried without waiting 12 h.
		at(4 * HOUR + 16 * MIN);
		await service.tick();
		expect(curate).toHaveBeenCalledTimes(2);
		await turn(main, "something vegetarian");
		// Race: a /reset lands while the curator is running — commit refuses and writes NO orphan episode to MemoryStore.
		curate.mockImplementationOnce(async () => {
			await main.reset(undefined, ctx);
			return kept({ hint: "Would have been orphaned" });
		});
		expect(await service.foldNow(String(main.id))).toMatchObject({ folded: false, reason: expect.stringContaining("busy") });
		expect(store.calls.save).toBe(0);
		expect(store.episodes.size).toBe(0);
	});

	it("keep: false records only the 1-slot tail and the reset, saving no episode (and drops the previous tail's episode)", async () => {
		const main = await chat();
		await turn(main, "why is the NAS slow?");
		expect(await service.foldNow(String(main.id))).toMatchObject({ kept: true, episodeId: "ep-1" });
		curate.mockResolvedValue({ complete: true, continuesPrevious: false, keep: false, category: "change", hint: "Turned off the hallway light", summary: "x", subjects: [] });
		await turn(main, "hallway light off", "Done, the hallway light is off.");
		const tail = (await active(main)).at(-1)!.id as number;
		expect(await service.foldNow(String(main.id))).toEqual({ folded: true, kept: false, hint: "Turned off the hallway light" });
		expect(store.calls.save).toBe(1);
		const last = await harness.snapshot(LastSessionDoc, main.id, ctx);
		expect(last).toMatchObject({ sealedAt: T0, hint: "Turned off the hallway light", category: "routine", kept: false, lastEntryId: tail });
		expect(last?.episodeId).toBeUndefined();
		const view = await main.context(ctx);
		expect(view.head?.kind).toBe("pi.reset");
		expect(view.head?.data).toMatchObject({ kind: "episode_fold", kept: false, category: "routine", lastEntryId: tail });
		expect((view.head?.data as { summary?: string }).summary).toBeUndefined();
		const prompt = await service.renderPromptSection(main.id, PRIMARY);
		expect(prompt).toContain("Last folded session (2026-12-01, not saved): Turned off the hallway light [entries");
	});

	it("keep: true saves an episode, and continuesPrevious merges the next session into it (a new one if it is gone)", async () => {
		const main = await chat();
		await turn(main, "zigbee keeps dropping, password hunter2");
		expect(await service.foldNow(String(main.id))).toMatchObject({ folded: true, kept: true, episodeId: "ep-1" });
		const first = store.episodes.get("ep-1")!;
		expect(curate.mock.calls[0]![0].transcript).toContain("[REDACTED]");
		expect(curate.mock.calls[0]![0].transcript).not.toContain("hunter2");
		curate.mockResolvedValue(kept({ continuesPrevious: true, hint: "Zigbee coordinator fixed for good", summary: "Both sessions." }));
		await turn(main, "it dropped again");
		const tail = (await active(main)).at(-1)!.id as number;
		expect(await service.foldNow(String(main.id))).toMatchObject({ folded: true, episodeId: "ep-1" });
		expect(curate.mock.calls[1]![0].previous).toEqual({ hint: "Fixed the zigbee coordinator dropping off", summary: "Zigbee2MQTT lost the coordinator; replugged it." });
		expect(store.calls).toEqual({ save: 1, update: ["ep-1"] });
		expect(first).toMatchObject({ hint: "Zigbee coordinator fixed for good", lastEntryId: tail });
		expect(await harness.snapshot(LastSessionDoc, main.id, ctx)).toMatchObject({ episodeId: "ep-1", kept: true });
		store.episodes.delete("ep-1");
		await turn(main, "and once more");
		expect(await service.foldNow(String(main.id))).toMatchObject({ folded: true, episodeId: "ep-2" });
	});
});

describe("manual fold, fold item, transcript and load_earlier around an entry", () => {
	it("folds at once on request, refusing a non-primary, busy or empty chat", async () => {
		const main = await chat();
		const other = await chat({ ...PRIMARY, slot: undefined });
		const runtime = { episodes: service } as unknown as AgentRuntime;
		expect(await foldConversation(runtime, main)).toMatchObject({ folded: false, reason: expect.stringContaining("nothing to fold") });
		await turn(other, "hi");
		expect(await foldConversation(runtime, other)).toMatchObject({ folded: false, reason: expect.stringContaining("primary") });
		await turn(main, "check disk on nas");
		pending = 1;
		expect(await foldConversation(runtime, main)).toMatchObject({ folded: false, reason: expect.stringContaining("busy") });
		pending = 0;
		expect(await foldConversation(runtime, main)).toMatchObject({ folded: true, kept: true });
		expect(await foldConversation(runtime, main)).toMatchObject({ folded: false, reason: expect.stringContaining("nothing to fold") });
	});

	it("renders an episodic fold (redacting hint/summary) as an episode item and a manual reset as a notice", async () => {
		const main = await chat();
		await turn(main, "check the cameras");
		await service.foldNow(String(main.id));
		await main.reset(undefined, ctx);
		const entries = (await main.entries({ order: "ascending" }, 100, undefined, ctx)).items.filter((e) => e.kind === "pi.reset");
		const [fold, plain] = entries.map((e) => entryToItem(e, new CallIndex(), guard));
		expect(fold).toMatchObject({ type: "episode", kept: true, episodeId: "ep-1", category: "diagnosis", hint: "Fixed the zigbee coordinator dropping off", summary: "Zigbee2MQTT lost the coordinator; replugged it.", at: T0 });
		expect(plain).toMatchObject({ type: "notice", code: "reset" });
		const leaked = entryToItem({ id: 99, kind: "pi.reset", data: { kind: "episode_fold", kept: true, category: "change", hint: "pw hunter2", summary: "secret hunter2", firstEntryId: 1, lastEntryId: 2, sealedAt: T0 } } as unknown as EntryRecord, new CallIndex(), guard);
		expect(leaked).toMatchObject({ type: "episode", hint: "pw [REDACTED]", summary: "secret [REDACTED]" });
	});

	it("reads a raw transcript slice as plain redacted text, masking vault arguments before truncation and refusing invalid ranges", async () => {
		const main = await chat();
		const side = await chat({ ...PRIMARY, slot: undefined });
		await turn(side, "side secret");
		await turn(main, "the wifi password is hunter2", "Noted, I won't repeat it.");
		const entries = (await main.entries({ order: "ascending" }, 100, undefined, ctx)).items;
		const text = await service.readTranscriptSlice(String(main.id), entries[0]!.id as number, entries.at(-1)!.id as number);
		expect(text).not.toContain("<untrusted");
		expect(text).toContain("[User] the wifi password is [REDACTED]");
		expect(text).toContain("[Assistant] Noted, I won't repeat it.");
		expect(await service.readTranscriptSlice(String(side.id), 1, 10)).toBe("(no messages in this range)");
		expect(await service.readTranscriptSlice(String(main.id), 0, 10)).toBe("(no messages in this range)");
		expect(await service.resolveScope(String(main.id))).toEqual({ isPrimary: true, ownerUserId: undefined });
	});

	it("loads a balanced window around an entry (aroundId) despite sparse entry ids, and rejects malformed cursors", async () => {
		const main = await chat();
		for (let i = 0; i < 6; i++) await turn(main, `question ${i}`, `answer ${i}`);
		const users = (await main.entries({ order: "ascending" }, 100, undefined, ctx)).items.filter((e) => e.kind === "pi.user");
		const target = users[3]!;
		const runtime = { guard } as unknown as AgentRuntime;
		const frame = await loadEarlier(runtime, main, { endId: "0", aroundId: String(target.id), limit: 4 }, new CallIndex());
		expect(frame).toMatchObject({ type: "earlier", around: true, hasEarlier: true });
		const items = (frame as { items: { id: string; type: string }[] }).items;
		expect(items.map((i) => i.id)).toContain(String(target.id));
		expect(items.length).toBeGreaterThanOrEqual(3);
		expect(items.findIndex((i) => i.id === String(target.id))).toBeGreaterThan(0);
		expect(await loadEarlier(runtime, main, { endId: "10", aroundId: true, limit: Number.NaN }, new CallIndex())).toEqual({
			type: "earlier",
			conversationId: String(main.id),
			items: [],
			hasEarlier: false,
			around: true,
		});
		expect(await loadEarlier(runtime, main, { endId: "10", aroundId: "0", limit: 20 }, new CallIndex())).toEqual({
			type: "earlier",
			conversationId: String(main.id),
			items: [],
			hasEarlier: false,
			around: true,
		});
	});

	it("loads an around window through the episode's end: the closing divider is inside it however long the episode is", async () => {
		const main = await chat();
		for (let i = 0; i < 40; i++) await turn(main, `question ${i}`, `answer ${i}`);
		const all = (await main.entries({ order: "ascending" }, 400, undefined, ctx)).items;
		const first = all[0]!.id as number;
		const last = all.at(-1)!.id as number;
		await main.reset(undefined, ctx);
		const runtime = { guard } as unknown as AgentRuntime;
		// The minimap jump asks for a window around the first entry, closed at the episode's last entry + 1, with a small default page.
		const frame = await loadEarlier(runtime, main, { endId: String(last + 1), aroundId: String(first), limit: 20 }, new CallIndex());
		const ids = (frame as { items: { id: string }[] }).items.map((i) => i.id);
		expect(ids).toContain(String(first));
		expect(ids).toContain(String(last));
		const closing = (await main.entries({ minEntryId: (last + 1) as never, order: "ascending" }, 1, undefined, ctx)).items[0]!;
		expect(ids).toContain(String(closing.id));
	});

	it("keeps the closing divider in the window of an episode longer than the body cap, and past a run of hidden entries", async () => {
		const main = await chat();
		await turn(main, "question", "answer");
		const first = (await main.entries({ order: "ascending" }, 1, undefined, ctx)).items[0]!.id as number;
		for (let i = 0; i < 450; i++) await harness.commit((tx) => tx.appendEntry(main.id, { kind: "x.hidden", data: { i } }), ctx);
		const last = (await main.entries({ order: "descending" }, 1, undefined, ctx)).items[0]!.id as number;
		// Entries of an unknown kind land in Main between the episode's last entry and its divider.
		for (let i = 0; i < 15; i++) await harness.commit((tx) => tx.appendEntry(main.id, { kind: "x.report", data: { i } }), ctx);
		await main.reset(undefined, ctx);
		const runtime = { guard } as unknown as AgentRuntime;
		const frame = await loadEarlier(runtime, main, { endId: String(last + 1), aroundId: String(first), limit: 20 }, new CallIndex());
		const items = (frame as unknown as { items: { id: string; type: string }[] }).items;
		expect(items.some((i) => i.type === "notice" && Number(i.id) > last)).toBe(true);
	});

	it("reads the episode by entry range, not by a count of ids shared with other chats, and stops shortly after the divider", async () => {
		const main = await chat();
		const side = await chat({ ...PRIMARY, slot: undefined });
		for (let i = 0; i < 3; i++) {
			await turn(main, `question ${i}`, `answer ${i}`);
			for (let j = 0; j < 40; j++) await turn(side, `noise ${i}.${j}`, "ok");
		}
		const all = (await main.entries({ order: "ascending" }, 400, undefined, ctx)).items;
		const first = all[0]!.id as number;
		const last = all.at(-1)!.id as number;
		await main.reset(undefined, ctx);
		for (let i = 0; i < 40; i++) await turn(main, `later ${i}`, `reply ${i}`);
		const runtime = { guard } as unknown as AgentRuntime;
		const frame = await loadEarlier(runtime, main, { endId: String(last + 1), aroundId: String(first), limit: 20 }, new CallIndex());
		const ids = (frame as { items: { id: string; type: string }[] }).items.map((i) => Number(i.id));
		const divider = (frame as { items: { id: string; type: string }[] }).items.find((i) => i.type === "notice" && Number(i.id) > last);
		expect(divider).toBeDefined();
		// Nothing of the 40 later turns (80+ entries) beyond a short tail past the divider.
		expect(ids.filter((id) => id > Number(divider!.id)).length).toBeLessThanOrEqual(12);
		expect(ids).toContain(last);
	});

	it("keeps reading older entries when a page renders nothing, so beforeId always moves", async () => {
		const main = await chat();
		await turn(main, "question", "answer");
		for (let i = 0; i < 30; i++) await harness.commit((tx) => tx.appendEntry(main.id, { kind: "x.hidden", data: { i } }), ctx);
		const newest = (await main.entries({ order: "descending" }, 1, undefined, ctx)).items[0]!.id as number;
		const runtime = { guard } as unknown as AgentRuntime;
		// 30 hidden entries fill the first page (limit 10): the page that matters is older.
		const frame = await loadEarlier(runtime, main, { beforeId: String(newest + 1), limit: 10 }, new CallIndex());
		expect((frame as { items: unknown[] }).items.length).toBeGreaterThan(0);
		// Nothing older than the oldest item and only hidden entries before it: the end, not a request that repeats.
		const oldest = Number((frame as { items: { id: string }[] }).items[0]!.id);
		expect(await loadEarlier(runtime, main, { beforeId: String(oldest), limit: 10 }, new CallIndex())).toMatchObject({ items: [], hasEarlier: false });
	});

	it("never cuts history short: after the empty-page bound the reply keeps hasEarlier and a cursor that reaches the older entries", async () => {
		const main = await chat();
		await turn(main, "oldest question", "oldest answer");
		for (let i = 0; i < 25 * 3; i++) await harness.commit((tx) => tx.appendEntry(main.id, { kind: "x.hidden", data: { i } }), ctx);
		const newest = (await main.entries({ order: "descending" }, 1, undefined, ctx)).items[0]!.id as number;
		const runtime = { guard } as unknown as AgentRuntime;
		// 75 hidden entries, 3 per page: 25 pages render nothing, more than the bound of 20.
		const cut = (await loadEarlier(runtime, main, { beforeId: String(newest + 1), limit: 3 }, new CallIndex())) as { items: unknown[]; hasEarlier: boolean; beforeId?: string };
		expect(cut).toMatchObject({ items: [], hasEarlier: true });
		expect(Number(cut.beforeId)).toBeLessThan(newest);
		let frame = cut;
		for (let hops = 0; frame.items.length === 0 && hops < 10; hops++) frame = (await loadEarlier(runtime, main, { beforeId: frame.beforeId, limit: 3 }, new CallIndex())) as typeof cut;
		expect(frame.items.length).toBeGreaterThan(0);
	});

	it("sizes the context meter by the next request: a fold or compaction drops it at once, the next answer measures it", () => {
		const extras = { approvals: [], calls: new CallIndex(), guard, firstSeen: new Map<string, number>(), contextWindow: 100_000 };
		const view = (entries: unknown[]) => ({ entries, docs: {} }) as unknown as Parameters<typeof buildLive>[0];
		const answer = (id: number, input: number) => ({
			id,
			kind: "pi.assistant",
			model: [{ role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input, output: 100, cacheRead: 0, cacheWrite: 0 } }],
		});
		const asked = { id: 1, kind: "pi.user", model: [{ role: "user", content: "hello" }] };
		const before = [asked, answer(2, 11_900)];
		expect(buildLive(view(before), extras).contextUsed).toBeCloseTo(0.12, 5);
		// A fold (pi.reset, head "self") carrying a short handoff: only the handoff counts.
		const fold = { id: 3, kind: "pi.reset", head: 3, data: { kind: "episode_fold" }, model: [{ role: "user", content: "Handoff: we fixed the NAS." }] };
		const folded = buildLive(view([...before, fold]), extras).contextUsed;
		expect(folded).toBeGreaterThan(0);
		expect(folded).toBeLessThan(0.001);
		// A plain reset without a handoff leaves nothing to send: no meter.
		expect(buildLive(view([...before, { id: 3, kind: "pi.reset", head: 3 }]), extras).contextUsed).toBeUndefined();
		// The next answer's own usage measures it, the older answer does not count.
		expect(buildLive(view([...before, fold, answer(5, 2_900)]), extras).contextUsed).toBeCloseTo(0.03, 5);
		// A compaction keeps the entries from its head: summary + kept tail are estimated, not the pre-compaction answer's usage.
		const compaction = { id: 4, kind: "pi.compaction", head: 2, model: [{ role: "user", content: "summary" }] };
		const compacted = buildLive(view([asked, answer(2, 11_900), compaction]), extras).contextUsed!;
		expect(compacted).toBeLessThan(0.01);
		expect(buildLive(view([asked, answer(2, 11_900), compaction, answer(6, 4_900)]), extras).contextUsed).toBeCloseTo(0.05, 5);
	});

	describe("context meter parity with pi-durable (contribute, estimateContext)", () => {
		const extras = { approvals: [], calls: new CallIndex(), guard, firstSeen: new Map<string, number>(), contextWindow: 100_000 };
		const used = (entries: unknown[]) => buildLive({ entries, docs: {} } as unknown as Parameters<typeof buildLive>[0], extras).contextUsed;
		const asked = { id: 1, kind: "pi.user", model: [{ role: "user", content: "hello" }] };
		const answer = (id: number, input: number, stopReason = "stop", withUsage = true) => ({
			id,
			kind: "pi.assistant",
			model: [{ role: "assistant", stopReason, content: [{ type: "text", text: "ok" }], ...(withUsage ? { usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 } } : {}) }],
		});

		it("skips an assistant message without usage instead of throwing", () => {
			expect(() => used([asked, answer(2, 0, "stop", false)])).not.toThrow();
			expect(used([asked, answer(2, 20_000), answer(3, 0, "stop", false)])).toBeCloseTo(0.2, 2);
		});

		it.each(["aborted", "error", "deferred"])("ignores a %s answer when measuring", (stopReason) => {
			// The newest answer died: the request the model sees next is the earlier answer's, plus estimates of what follows.
			const tokens = used([asked, answer(2, 20_000), answer(3, 90_000, stopReason)]);
			expect(tokens).toBeCloseTo(0.2, 2);
		});

		it("applies omit and replace edits over the entries", () => {
			const big = { id: 2, kind: "pi.user", model: [{ role: "user", content: "x".repeat(40_000) }] };
			const full = used([big]) as number;
			expect(full).toBeGreaterThan(0.09);
			const omit = { id: 3, kind: "pi.edit", edits: [{ target: 2, action: "omit" }] };
			expect(used([big, omit])).toBeUndefined();
			const replace = { id: 3, kind: "pi.edit", edits: [{ target: 2, action: "replace", messages: [{ role: "user", content: "short" }] }] };
			expect(used([big, replace])).toBeLessThan(0.001);
			expect(used([big, replace])).toBeGreaterThan(0);
		});

		it("drops an omitted retained entry after a compaction instead of counting it twice", () => {
			const kept = { id: 2, kind: "pi.system", model: [{ role: "system", content: "y".repeat(40_000) }] };
			const compaction = { id: 4, kind: "pi.compaction", head: 2, model: [{ role: "user", content: "summary" }], edits: [{ target: 2, action: "omit" }] };
			expect(used([asked, kept, compaction])).toBeLessThan(0.001);
		});
	});

	it("splits the conversation's usage per model from the ledger, tools excluded", () => {
		const extras = { approvals: [], calls: new CallIndex(), guard, firstSeen: new Map<string, number>() };
		const docs = {
			"pi.usage": {
				models: { "a/big": { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: { total: 0.5 } }, "b/small": { input: 1, output: 1, cost: { total: 0.01 } } },
				tools: { web: { input: 100, output: 0, cost: { total: 1 } } },
			},
		};
		const live = buildLive({ entries: [], docs } as unknown as Parameters<typeof buildLive>[0], extras);
		expect(live.usageByModel).toEqual({
			"a/big": { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1, costUsd: 0.5 },
			"b/small": { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
		});
		expect(live.usage.costUsd).toBeCloseTo(1.51, 5);
		expect(buildLive({ entries: [], docs: {} } as unknown as Parameters<typeof buildLive>[0], extras).usageByModel).toBeUndefined();
	});

	it("tells each person whether they started the running turn (runOwner), never another person's id", () => {
		const run = { taskId: "t1", first: 7 };
		const view = (entries: unknown[], docs: Record<string, unknown>) => ({ entries, docs }) as unknown as Parameters<typeof buildLive>[0];
		const extras = { approvals: [], calls: new CallIndex(), guard, firstSeen: new Map<string, number>() };
		const asked = { id: 7, kind: USER_ENTRY_KIND, data: { userId: 3, source: "owner" } };
		const live = buildLive(view([asked], { "pi.live": { run } }), extras);
		expect(live.startedBy).toBe(3);
		const sent = (userId: number, role: "admin" | "member") => frameFor({ type: "live", conversationId: "c", live }, { userId, role }) as unknown as { live: Record<string, unknown> };
		expect(sent(3, "member").live).toMatchObject({ runOwner: "self" });
		expect(sent(4, "member").live).toMatchObject({ runOwner: "other" });
		// An admin is told too (Stop is theirs even on someone else's run, steer is not).
		expect(sent(1, "admin").live).toMatchObject({ runOwner: "other" });
		for (const who of [sent(3, "member"), sent(4, "member"), sent(1, "admin")]) expect(JSON.stringify(who)).not.toContain("startedBy");
		const snapshot = frameFor({ type: "snapshot", conversationId: "c", items: [], hasEarlier: false, live }, { userId: 4, role: "member" }) as unknown as { live: Record<string, unknown> };
		expect(snapshot.live).toMatchObject({ runOwner: "other" });
		// A failed run's starter counts too (Retry is theirs); an idle chat has none.
		const failed = buildLive(view([asked], { "pi.live": { runFailure: { first: 7, reason: "error" } } }), extras);
		expect(failed.startedBy).toBe(3);
		expect(buildLive(view([asked], { "pi.live": {} }), extras).startedBy).toBeUndefined();
		expect(buildLive(view([{ id: 7, kind: "pi.assistant" }], { "pi.live": { run } }), extras).startedBy).toBeUndefined();
		// The run's first entry left the window: the hub's one storage read supplies the starter.
		expect(buildLive(view([], { "pi.live": { run } }), { ...extras, starter: { first: run.first, userId: 5 } }).startedBy).toBe(5);
		// ...but only for the run it was read for: a later run never inherits it.
		expect(buildLive(view([], { "pi.live": { run: { ...run, first: run.first + 40 } } }), { ...extras, starter: { first: run.first, userId: 5 } }).startedBy).toBeUndefined();
		expect(buildLive(view([], { "pi.live": { run } }), extras).startedBy).toBeUndefined();
	});

	it("reads who started a run from storage once its first entry left the view's window", async () => {
		const main = await chat();
		await harness.commit((tx) => tx.appendEntry(main.id, { kind: USER_ENTRY_KIND, model: [{ role: "user", content: "restart it", timestamp: 1 }] as never, data: { userId: 9, source: "owner" } }), ctx);
		const entry = (await main.entries({ order: "descending" }, 1, undefined, ctx)).items[0]!;
		expect(await runStarterUserIdAt(main, entry.id as number)).toBe(9);
		expect(await runStarterUserIdAt(main, 999_999)).toBeUndefined();
	});
});
