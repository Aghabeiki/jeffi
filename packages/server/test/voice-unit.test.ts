/**
 * A room speaker's turn (src/ha/voice.ts) on a stand-in runtime: each refusal, which chat goes on, and the spoken
 * outcomes. And the runs 1.1.0 stored: a spoken one never counts as a person (approvals/run-ref.ts).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationBusy } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { memoizedRun, runActorFields, runRefFrom } from "../src/approvals/run-ref.ts";
import { createGuard } from "../src/guard/guard.ts";
import type { ActorGuardPolicy, GuardInput } from "../src/guard/types.ts";
import { SPOKEN, type VoiceRequest, VoiceTurns } from "../src/ha/voice.ts";
import type { AgentRuntime } from "../src/harness/runtime.ts";
import { DEFAULT_TOOL_LABELS } from "../src/tools/labels.ts";

type Outcome = "answer" | "silent" | "failed" | "approval" | "never" | "busy";

function stand(options: { on?: boolean; source?: string; connected?: boolean; timeoutMs?: number } = {}) {
	let now = 1000;
	let outcome: Outcome = "answer";
	const created: { title: string; memberTools?: boolean; owner?: unknown }[] = [];
	const submitted: { chat: number; content: string; data: Record<string, unknown> }[] = [];
	const archived = new Set<number>();
	const listeners = new Set<() => void>();
	let waiting: string[] = [];
	const chat = (id: number) => {
		let said: Record<string, unknown>[] = [];
		return {
			id,
			submit: async (input: { content: string; requestId: string; entry: { data: Record<string, unknown> } }) => {
				if (outcome === "busy") throw new ConversationBusy(id as never);
				submitted.push({ chat: id, content: input.content, data: input.entry.data });
				const answer = { kind: "pi.assistant", data: {}, model: [{ role: "assistant", content: outcome === "silent" ? [] : [{ type: "text", text: "The **kitchen** light is off." }] }] };
				said = [answer, { kind: "jeffi.user", data: { requestId: input.requestId } }];
				if (outcome === "approval") {
					queueMicrotask(() => {
						waiting = [String(id)];
						for (const listener of listeners) listener();
					});
				}
				return { wait: () => (outcome === "failed" ? Promise.reject(new Error("no model")) : outcome === "approval" || outcome === "never" ? new Promise(() => undefined) : Promise.resolve()) };
			},
			entries: async () => ({ items: said }),
		};
	};
	const chats: ReturnType<typeof chat>[] = [];
	const registry: Record<string, string> = { "assist_satellite.kitchen": "kitchen", "assist_satellite.bedroom": "bedroom", "assist_satellite.hall": "" };
	const runtime = {
		ha: {
			status: () => ({ connected: options.connected ?? true, source: options.source ?? "supervisor" }),
			entityGuardInfo: (id: string) => (id in registry || id === "light.kitchen" ? {} : undefined),
			resolveEntityArea: (id: string) => registry[id] || undefined,
			snapshot: () => ({ areas: [{ area_id: "kitchen", name: "Kitchen" }, { area_id: "bedroom", name: "Bedroom" }], entities: [], states: [], devices: [] }),
		},
		settings: { value: () => ({ enabled: options.on ?? true }) },
		guard: { redact: (text: string) => text },
		approvals: {
			onChange: (listener: () => void) => (listeners.add(listener), () => listeners.delete(listener)),
			list: (id: string) => waiting.filter((c) => c === id),
		},
		harness: { commit: async () => ({ items: [] }), snapshot: async (_doc: unknown, id: number) => ({ archived: archived.has(id) }) },
		createConversation: async (made: { title: string }) => {
			created.push(made);
			chats.push(chat(chats.length + 1));
			return chats.at(-1);
		},
		conversation: async (id: string | number) => chats[Number(id) - 1],
		isConversationDeleted: () => false,
		touch: async () => undefined,
	} as unknown as AgentRuntime;
	const voice = new VoiceTurns(runtime, { now: () => now, timeoutMs: options.timeoutMs ?? 500 });
	const say = (over: Partial<VoiceRequest> = {}) => voice.turn({ text: "is the light on", satelliteId: "assist_satellite.kitchen", conversationId: "c1", ...over });
	return { say, created, submitted, archived, listeners, then: (next: Outcome) => void (outcome = next), later: (ms: number) => void (now += ms) };
}

const ANSWER = "The kitchen light is off.";

describe("a room speaker's turn", () => {
	it("answers in plain words, in a member-mode chat of the room that nobody owns", async () => {
		const s = stand();
		expect(await s.say({ language: "en" })).toBe(ANSWER);
		expect(s.created).toEqual([{ kind: "chat", title: "Voice (Kitchen)", source: "assist", memberTools: true }]);
		expect(s.submitted[0]!.content).toBe("[Voice request from a room speaker · Room: Kitchen [kitchen] · Language: en]\nis the light on");
		expect(s.submitted[0]!.data).toEqual({ requestId: expect.stringMatching(/^voice:/), source: "assist", satelliteAreaId: "kitchen" });
		expect(s.listeners.size).toBe(0);
	});

	it("refuses with one sentence per cause, without starting a chat", async () => {
		for (const [refusal, s] of [
			[SPOKEN.off, stand({ on: false })],
			[SPOKEN.notConnected, stand({ connected: false })],
			[SPOKEN.notConnected, stand({ source: "external" })],
		] as const) {
			expect(await s.say()).toBe(refusal);
			expect(s.created).toHaveLength(0);
		}
		const s = stand();
		for (const satelliteId of [undefined, "assist_satellite.unknown", "light.kitchen"]) expect(await s.say({ satelliteId })).toBe(SPOKEN.notSpeaker);
		expect(await s.say({ satelliteId: "assist_satellite.hall" })).toBe(SPOKEN.noRoom);
		expect(await s.say({ text: "  " })).toBe(SPOKEN.noText);
		expect(await s.say({ text: "x".repeat(4001) })).toBe(SPOKEN.tooLong);
		expect(s.created).toHaveLength(0);
		const sentences = Object.values(SPOKEN);
		expect(new Set(sentences).size).toBe(sentences.length);
		for (const sentence of sentences) expect(sentence.length).toBeLessThan(70);
	});

	it("goes on in the same chat while Home Assistant's conversation does, per room, for five minutes", async () => {
		const s = stand();
		await s.say();
		await s.say();
		await s.say({ satelliteId: "assist_satellite.bedroom" });
		await s.say({ conversationId: "c2" });
		await s.say({ conversationId: undefined });
		await s.say({ conversationId: undefined });
		expect(s.submitted.map((x) => x.chat)).toEqual([1, 1, 2, 3, 4, 5]);
		s.later(5 * 60_000 - 1);
		await s.say();
		s.later(5 * 60_000);
		await s.say();
		expect(s.submitted.slice(6).map((x) => x.chat)).toEqual([1, 6]);
		s.archived.add(6);
		await s.say();
		expect(s.submitted.at(-1)!.chat).toBe(7);
	});

	it("remembers no more than a hundred conversations", async () => {
		const s = stand();
		for (let i = 0; i <= 100; i++) await s.say({ conversationId: `c${i}` });
		await s.say({ conversationId: "c100" });
		expect(s.created).toHaveLength(101);
		await s.say({ conversationId: "c0" });
		expect(s.created).toHaveLength(102);
	});

	it.each([
		["approval", SPOKEN.approval],
		["never", SPOKEN.stillWorking],
		["failed", SPOKEN.failed],
		["silent", SPOKEN.failed],
		["busy", SPOKEN.busy],
	] as const)("starts a new chat after a turn that ends as %s", async (outcome, sentence) => {
		const s = stand({ timeoutMs: 20 });
		await s.say();
		s.then(outcome);
		expect(await s.say()).toBe(sentence);
		s.then("answer");
		expect(await s.say()).toBe(ANSWER);
		expect(s.submitted.at(-1)!.chat).toBe(2);
		expect(s.listeners.size).toBe(0);
	});
});

describe("a spoken run stored by 1.1.0", () => {
	const admin: ActorGuardPolicy = { userId: 1, role: "admin", allowedAreas: [], allowedDomains: [], canLocks: false, canAutomations: false };
	const guard = createGuard({ auditDir: join(mkdtempSync(join(tmpdir(), "voice-guard-")), "audit"), policy: { tools: DEFAULT_TOOL_LABELS } });
	guard.setActorPolicy?.(() => admin);
	guard.setHaEntityLookup?.(() => ({ areaId: "kitchen" }));
	const stored = (data: Record<string, unknown>) => runRefFrom({ entries: vi.fn(async () => ({ items: [{ id: 3, kind: "jeffi.user", data }] })) } as never, 3 as never, undefined as never);
	const verdict = (run: Awaited<ReturnType<typeof stored>>, tool: string, args: GuardInput["arguments"] = {}) =>
		guard.evaluate({ tool, arguments: args, origin: "interactive", conversationId: "c", callId: "k", ...runActorFields(run) }).action;
	const light = { service: "light.turn_on", entity_id: "light.kitchen" };

	// Entries as 1.1.0 wrote them: a room satellite's, and a linked person's with and without a room.
	const speaker = { requestId: "assist:1", source: "assist", satelliteAreaId: "kitchen", voice: true };
	const linked = { requestId: "assist:2", source: "assist", userId: 1, voice: true };

	it("keeps a room speaker to its room", async () => {
		const run = await stored(speaker);
		expect(run).toEqual({ entry: 3, satelliteAreaId: "kitchen" });
		expect(verdict(run, "ha_control", light)).not.toBe("deny");
		for (const tool of ["bash", "ha_config", "vault_list", "memory_save"]) expect(verdict(run, tool), tool).toBe("deny");
		expect(verdict(run, "ha_control", { service: "lock.unlock", entity_id: "lock.front" })).toBe("deny");
	});

	it("never counts a linked person's speech as that person: an admin's reaches nothing", async () => {
		for (const data of [linked, { ...linked, satelliteAreaId: "kitchen" }]) expect(await stored(data)).not.toHaveProperty("userId");
		const run = await stored(linked);
		expect(run).toEqual({ entry: 3, satelliteAreaId: "" });
		for (const tool of ["bash", "ha_config", "vault_list", "memory_save", "episode_recall"]) expect(verdict(run, tool), tool).toBe("deny");
		expect(verdict(run, "ha_control", light)).toBe("deny");
	});

	it("reads a parked call's memo by the same rule", async () => {
		const memo = (kept: unknown) => memoizedRun({ memo: (async () => kept) as never }, undefined as never);
		expect(await memo({ entry: 3, userId: 1, voice: true })).toEqual({ entry: 3, satelliteAreaId: "" });
		expect(await memo({ entry: 3, voice: true, satelliteAreaId: "kitchen" })).toEqual({ entry: 3, satelliteAreaId: "kitchen" });
		expect(await memo({ entry: 3, userId: 1 })).toEqual({ entry: 3, userId: 1 });
		expect(await memo(undefined)).toBeUndefined();
	});

	it("leaves what a person typed theirs", async () => {
		expect(await stored({ source: "owner", userId: 1 })).toEqual({ entry: 3, userId: 1 });
	});
});
