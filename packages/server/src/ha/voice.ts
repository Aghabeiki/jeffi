/**
 * One sentence from a room speaker, answered in words. The speaker is the `assist_satellite` entity Home Assistant
 * names with the sentence, and the turn may act only in that entity's room (guard/actor.ts `satellitePolicy`): never
 * locks, alarms or garage doors, never automations, never tools outside Home Assistant. Phones and browsers name no
 * speaker, so they get no turn. What needs approval parks as usual for an admin.
 *
 * Settings → Voice turns it on; inside the Home Assistant app Jeffi then tells Home Assistant where it listens
 * (src/ha/wyoming.ts).
 *
 * A room's next sentence goes on in the same chat only while Home Assistant's conversation does and the last turn ended
 * with an answer: after an approval, a timeout or a failure a new chat starts, or a waiting approval would block the room.
 */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ConversationBusy, type ConversationId } from "@earendil-works/pi-durable";
import type { VoiceBlocker, VoiceSettingsMeta } from "@jeffi/shared/protocol";
import { USER_ENTRY_KIND } from "../api/mapping.ts";
import { reportProblem } from "../diagnostics/problem.ts";
import { wrapUntrusted } from "../guard/untrusted.ts";
import { scanAllConversations } from "../harness/conversations.ts";
import { ConversationMetaDoc } from "../harness/docs.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import { VOICE_SECTION } from "./settings.ts";
import type { Supervisor } from "./supervisor.ts";
import { entityRows, isActionableDomain } from "./view.ts";

/** How long a speaker waits for an answer. */
const TURN_TIMEOUT_MS = 25_000;
const CHAT_FORGOTTEN_MS = 5 * 60_000;
const CHATS_REMEMBERED = 100;
const MAX_TEXT = 4000;
const SPOKEN_MAX = 800;
/** Speaker chats kept, all rooms together; older ones are archived. */
const VOICE_CHATS_KEPT = 20;
const ROOM_ENTITIES_MAX = 25;

export const SPOKEN = {
	off: "Voice is turned off in Jeffi.",
	notConnected: "Jeffi is not connected to this Home Assistant yet.",
	notSpeaker: "Jeffi only answers room speakers, not phones or browsers.",
	noRoom: "This speaker has no room. Give it an area in Home Assistant.",
	noText: "I did not hear anything.",
	tooLong: "That was too long for me.",
	approval: "An admin must approve this in Jeffi.",
	stillWorking: "I'm still working on that in Jeffi.",
	busy: "I'm still busy with your previous request.",
	failed: "Sorry, I could not do that.",
	restarting: "Jeffi is restarting. Please try again.",
} as const;

export interface VoiceRequest {
	text: string;
	/** Home Assistant's id of the conversation, the same while it goes on. */
	conversationId?: string | undefined;
	/** The `assist_satellite` entity that heard the sentence. */
	satelliteId?: string | undefined;
	language?: string | undefined;
}

interface Room {
	areaId: string;
	name: string;
}

export class VoiceTurns {
	readonly #runtime: AgentRuntime;
	readonly #timeoutMs: number;
	readonly #now: () => number;
	#last: VoiceSettingsMeta["last"];
	/** The announcements to Home Assistant, one after the other, so the newest one has the last word. */
	#announced: Promise<void> = Promise.resolve();
	#announceFailed = false;
	/** Room and Home Assistant conversation to the chat that goes on, oldest first. */
	readonly #chats = new Map<string, { id: string; at: number }>();

	constructor(runtime: AgentRuntime, options: { /** Tests shorten it. */ timeoutMs?: number; now?: () => number } = {}) {
		this.#runtime = runtime;
		this.#timeoutMs = options.timeoutMs ?? TURN_TIMEOUT_MS;
		this.#now = options.now ?? Date.now;
	}

	/** The words to say back; a refusal is one too. */
	async turn(request: VoiceRequest): Promise<string> {
		if (!this.#runtime.settings.value(VOICE_SECTION).enabled) return SPOKEN.off;
		if (!this.#connected()) return SPOKEN.notConnected;
		const speaker = request.satelliteId;
		if (speaker === undefined || !speaker.startsWith("assist_satellite.") || this.#runtime.ha.entityGuardInfo(speaker) === undefined) return SPOKEN.notSpeaker;
		const room = this.#roomOf(speaker);
		if (room === undefined) return SPOKEN.noRoom;
		const text = request.text.trim();
		if (text === "") return SPOKEN.noText;
		if (text.length > MAX_TEXT) return SPOKEN.tooLong;
		const key = request.conversationId === undefined ? undefined : `${room.areaId}\n${request.conversationId}`;
		this.#last = { text: this.#runtime.guard.redact(text), room: room.name, at: this.#now() };
		try {
			return await this.#run(room, key, text, request.language?.slice(0, 20));
		} catch (error) {
			// The kind of the error only: its message could quote what was said.
			console.error(`[voice] a turn failed (${(error as Error).name})`);
			return SPOKEN.failed;
		}
	}

	/** Where the person is in setting voice up, for the settings page. */
	state(): VoiceSettingsMeta {
		const blocker = this.#blocker();
		const added = this.#runtime.ha.snapshot().entities.some((e) => e.platform === "wyoming" && e.entity_id.startsWith("conversation.") && e.original_name === "Jeffi");
		return { ...(blocker === undefined ? {} : { blocker }), added, ...(this.#announceFailed && !added ? { announceFailed: true } : {}), ...(this.#last === undefined ? {} : { last: this.#last }) };
	}

	/**
	 * Tell Home Assistant where Jeffi listens, while voice is on: now, at each connection and when the switch changes. It is
	 * not taken back when voice goes off, so Home Assistant keeps its entry.
	 */
	announce(port: number): () => void {
		const { supervisor, ha, settings } = this.#runtime;
		if (supervisor === undefined) return () => undefined;
		const tell = () => void (this.#announced = this.#announced.then(() => this.#tell(supervisor, port)));
		const off = [ha.events.onConnected(tell), settings.onChange(VOICE_SECTION, tell)];
		tell();
		return () => {
			for (const stop of off) stop();
		};
	}

	/** Resolves when every announcement so far has ended, so that `state()` knows how it went. */
	announced(): Promise<void> {
		return this.#announced;
	}

	/** Never rejects: a failure is kept for the page. */
	async #tell(supervisor: Supervisor, port: number): Promise<void> {
		try {
			if (this.#runtime.settings.value(VOICE_SECTION).enabled && this.#blocker() === undefined) {
				const slug = await supervisor.ownSlug();
				if (slug === undefined) throw new Error("the Supervisor did not say what the app is called");
				// The app's host name on Home Assistant's own network.
				await supervisor.announce("wyoming", { uri: `tcp://${slug.replaceAll("_", "-")}:${port}` });
			}
			this.#announceFailed = false;
		} catch (error) {
			this.#announceFailed = true;
			reportProblem("warn", "voice_announce_failed", {}, `[voice] Home Assistant was not told where Jeffi listens: ${(error as Error).message}`, error);
		}
	}

	/** To Core through the Supervisor, so it is the Home Assistant the speakers belong to. */
	#connected(): boolean {
		const status = this.#runtime.ha.status();
		return status.connected && status.source === "supervisor";
	}

	/** Home Assistant names the speaker with a sentence from 2026.6 on. */
	#blocker(): VoiceBlocker | undefined {
		if (this.#runtime.supervisor === undefined) return "no-app";
		if (!this.#connected()) return "not-connected";
		const [, year, month] = /^(\d+)\.(\d+)/.exec(this.#runtime.ha.homeConfig().version ?? "") ?? [];
		return Number(year) > 2026 || (Number(year) === 2026 && Number(month) >= 6) ? undefined : "old-home-assistant";
	}

	#roomOf(speaker: string): Room | undefined {
		const areaId = this.#runtime.ha.resolveEntityArea(speaker);
		const area = this.#runtime.ha.snapshot().areas.find((a) => a.area_id === areaId);
		return area === undefined ? undefined : { areaId: area.area_id, name: area.name };
	}

	/** The chat this room's conversation goes on in, else a new one. It is taken: only an answered turn puts it back. */
	async #chat(room: Room, key: string | undefined) {
		const runtime = this.#runtime;
		const kept = key === undefined ? undefined : this.#chats.get(key);
		if (key !== undefined) this.#chats.delete(key);
		if (kept !== undefined && this.#now() - kept.at < CHAT_FORGOTTEN_MS) {
			const existing = await runtime.conversation(kept.id);
			const meta = existing === undefined ? undefined : await runtime.harness.snapshot(ConversationMetaDoc, existing.id as ConversationId, BACKGROUND_CONTEXT);
			if (existing !== undefined && meta?.archived !== true) return existing;
		}
		const created = await runtime.createConversation({ kind: "chat", title: `Voice (${room.name})`, source: "assist", memberTools: true }, BACKGROUND_CONTEXT);
		void this.#archiveOldChats().catch((error: Error) => console.error("[voice] chat retention:", error));
		return created;
	}

	#remember(key: string, id: string): void {
		this.#chats.delete(key);
		this.#chats.set(key, { id, at: this.#now() });
		while (this.#chats.size > CHATS_REMEMBERED) this.#chats.delete(this.#chats.keys().next().value!);
	}

	/** Keep the newest speaker chats; archive the rest (storage keeps them, the list hides them). */
	async #archiveOldChats(): Promise<void> {
		const runtime = this.#runtime;
		const { harness } = runtime;
		const speakers: { id: ConversationId; updatedAt: number }[] = [];
		for (const record of await scanAllConversations(harness, BACKGROUND_CONTEXT)) {
			if (runtime.isConversationDeleted(record.id as number)) continue;
			const meta = await harness.snapshot(ConversationMetaDoc, record.id, BACKGROUND_CONTEXT);
			// A voice chat with an owner is one 1.x kept for a linked person: it stays.
			if (meta?.source !== "assist" || meta.archived === true || meta.ownerUserId !== undefined) continue;
			speakers.push({ id: record.id, updatedAt: meta.updatedAt });
		}
		for (const old of speakers.sort((a, b) => b.updatedAt - a.updatedAt).slice(VOICE_CHATS_KEPT)) {
			await harness.commit(async (tx) => {
				(await tx.doc(ConversationMetaDoc, old.id)).archived = true;
			}, BACKGROUND_CONTEXT);
		}
	}

	/** The room's actionable, Assist-exposed entities, compact and fenced: the model can act without a lookup. */
	#roomEntities(areaId: string): string | undefined {
		const { ha, guard } = this.#runtime;
		const rows = entityRows(ha.snapshot(), (id) => ha.resolveEntityArea(id)).filter((r) => r.areaId === areaId && !r.unexposed && r.disabledBy === undefined && isActionableDomain(r.domain));
		if (rows.length === 0) return undefined;
		const lines = rows.slice(0, ROOM_ENTITIES_MAX).map((r) => `${r.entityId} | ${r.name} | ${r.state}${r.unit === undefined ? "" : ` ${r.unit}`}`);
		const more = rows.length > ROOM_ENTITIES_MAX ? `\n(+${rows.length - ROOM_ENTITIES_MAX} more: use ha_entities)` : "";
		return `Entities in this room (entity_id | name | state); act on these directly:\n${wrapUntrusted("home-assistant:room", guard.redact(lines.join("\n")))}${more}`;
	}

	async #run(room: Room, key: string | undefined, text: string, language: string | undefined): Promise<string> {
		const runtime = this.#runtime;
		const conversation = await this.#chat(room, key);
		const chat = String(conversation.id);
		const context = ["Voice request from a room speaker", `Room: ${room.name} [${room.areaId}]`, ...(language === undefined ? [] : [`Language: ${language}`])].join(" · ");
		const roomList = this.#roomEntities(room.areaId);
		const content = `[${context}]\n${roomList === undefined ? "" : `${roomList}\n`}${text}`;
		const requestId = `voice:${randomUUID()}`;

		let offApprovals = (): void => undefined;
		const parked = new Promise<"approval">((resolve) => {
			offApprovals = runtime.approvals.onChange(() => {
				if (runtime.approvals.list(chat).length > 0) resolve("approval");
			});
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), this.#timeoutMs);
			timer.unref();
		});
		try {
			let submission;
			try {
				submission = await conversation.submit(
					{ type: "input", content, requestId, whenBusy: "reject", entry: { kind: USER_ENTRY_KIND, data: { requestId, source: "assist", satelliteAreaId: room.areaId } } },
					BACKGROUND_CONTEXT,
				);
			} catch (error) {
				if (error instanceof ConversationBusy) return SPOKEN.busy;
				throw error;
			}
			await runtime.touch(conversation.id, text, BACKGROUND_CONTEXT);
			const settled = submission.wait(BACKGROUND_CONTEXT).then(() => "done" as const, () => "failed" as const);
			const outcome = await Promise.race([settled, parked, timedOut]);
			if (outcome === "approval") return SPOKEN.approval;
			if (outcome === "timeout") return SPOKEN.stillWorking;
			if (outcome === "failed") return SPOKEN.failed;
			const answer = await this.#latestAnswer(conversation.id, requestId);
			if (answer === undefined) return SPOKEN.failed;
			if (key !== undefined) this.#remember(key, chat);
			return answer;
		} finally {
			offApprovals();
			clearTimeout(timer);
		}
	}

	/** The newest assistant text after this turn's own user message, as plain speech (never an older turn's answer). */
	async #latestAnswer(id: ConversationId, requestId: string): Promise<string | undefined> {
		const conversation = await this.#runtime.conversation(Number(id));
		const page = await conversation?.entries({ order: "descending" }, 20, undefined, BACKGROUND_CONTEXT);
		for (const entry of page?.items ?? []) {
			if ((entry.data as { requestId?: unknown } | undefined)?.requestId === requestId) break;
			const message = entry.model?.[0];
			if (entry.kind !== "pi.assistant" || message?.role !== "assistant") continue;
			const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ");
			const spoken = speech(this.#runtime.guard.redact(text));
			if (spoken !== "") return spoken;
		}
		return undefined;
	}
}

/** Markdown out, one line, short enough to be read aloud. */
function speech(text: string): string {
	const plain = text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[`*_#>~|]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return plain.length > SPOKEN_MAX ? `${plain.slice(0, SPOKEN_MAX - 1)}…` : plain;
}
