/**
 * `POST /api/assist/process`: Home Assistant's Assist (the `jeffi` conversation agent, deploy/ha-custom-component)
 * sends what a person said. It is authenticated by the write-only `ha/assist_token` secret, never a session. The speaker
 * (`user_id`, a Home Assistant person) must be linked to an enabled account: otherwise no model runs and the answer says
 * how to link. An admin speaker is still capped to member-mode tools (`voice` on the run: guard/actor.ts), because the
 * `user_id` in the body is not a signed-in session. The turn runs in the speaker's own private "Voice Assist" chat; a
 * call that needs approval (a lock, an alarm, a garage door) parks as usual, the speaker's phone is notified at once, and
 * the spoken answer says so while the call stays parked. A room-scoped satellite's turn carries its room's actionable,
 * Assist-exposed entities up front (one model round trip saved against the 25 s budget). Repeated bad tokens from one
 * address are throttled, and each speaker keeps only its newest voice chats (older ones are archived).
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Actor } from "../auth/store.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ConversationBusy, type ConversationId } from "@earendil-works/pi-durable";
import { json } from "../api/static.ts";
import { USER_ENTRY_KIND } from "../api/mapping.ts";
import { scanAllConversations } from "../harness/conversations.ts";
import { ConversationMetaDoc } from "../harness/docs.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import type { Notifier } from "../notify/notifier.ts";
import { wrapUntrusted } from "../guard/untrusted.ts";
import { authenticateIntegration, readJsonBody } from "./integration.ts";
import { HA_SECTION } from "./settings.ts";
import { entityRows, isActionableDomain } from "./view.ts";

const ROUTE = "/api/assist/process";
const MAX_BODY_BYTES = 32 * 1024;
const MAX_TEXT = 4000;
const SPOKEN_MAX = 800;
export const ASSIST_TIMEOUT_MS = 25_000;

export const ASSIST_LINK_ACCOUNT = "Please open Jeffi in Home Assistant once to link your account before using Assist.";
export const ASSIST_ASSIGN_AREA = "This voice assistant is not assigned to an area in Home Assistant. Assign it to a room, or open Jeffi in Home Assistant once to link your account.";
export const ASSIST_APPROVAL_SENT = "I sent an approval request to your phone.";
export const ASSIST_STILL_WORKING = "I'm still working on that in Jeffi.";
const BUSY = "I'm still busy with your previous request.";
const FAILED = "Sorry, I could not do that.";
/** Voice chats kept per speaker (per linked person; all satellites together); older ones are archived. */
const VOICE_CHATS_KEPT = 20;
const ROOM_ENTITIES_MAX = 25;

export interface AssistContext {
	runtime: AgentRuntime;
	/** Sends the speaker's approval push now instead of after the coalescing window. */
	notifier: Notifier | undefined;
	/** Test seam; default 25 s. */
	timeoutMs?: number;
}

interface AssistRequest {
	text: string;
	conversationId?: string;
	userId?: string;
	deviceId?: string;
	areaId?: string;
	language?: string;
}

function optionalText(value: unknown, max = 200): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : undefined;
}

function parseRequest(body: unknown): AssistRequest | string {
	if (body === null || typeof body !== "object" || Array.isArray(body)) return "the body must be a JSON object";
	const b = body as Record<string, unknown>;
	if (typeof b.text !== "string" || b.text.trim() === "") return "text is required";
	if (b.text.trim().length > MAX_TEXT) return `text is longer than ${MAX_TEXT} characters`;
	const conversationId = optionalText(b.conversation_id);
	const userId = optionalText(b.user_id);
	const deviceId = optionalText(b.device_id);
	const areaId = optionalText(b.area_id);
	const language = optionalText(b.language, 20);
	return { text: b.text.trim(), ...(conversationId === undefined ? {} : { conversationId }), ...(userId === undefined ? {} : { userId }), ...(deviceId === undefined ? {} : { deviceId }), ...(areaId === undefined ? {} : { areaId }), ...(language === undefined ? {} : { language }) };
}

/** Handle the request when it is the Assist route; false otherwise. */
export async function handleAssist(ctx: AssistContext, req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
	if (pathname !== ROUTE) return false;
	try {
		await process(ctx, req, res);
	} catch (error) {
		if (error instanceof SyntaxError) json(res, 400, { error: "body is not JSON" });
		else {
			console.error(`[assist] ${(error as Error).message}`);
			json(res, 500, { error: "assist failed" });
		}
	}
	return true;
}

async function process(ctx: AssistContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
	const { runtime } = ctx;
	if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
	const haSettings = runtime.settings.value(HA_SECTION);
	const unavailable = "Assist is not enabled in Settings → Home Assistant";
	if (!haSettings.assistEnabled) {
		req.resume();
		return json(res, 503, { error: unavailable });
	}
	if (!authenticateIntegration(runtime, req, res, unavailable)) return;
	if (String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") {
		req.resume();
		return json(res, 415, { error: "send JSON (Content-Type: application/json)" });
	}
	const body = await readJsonBody(req, res, MAX_BODY_BYTES);
	if (body === undefined) return; // a 413 was sent
	const request = parseRequest(body);
	if (typeof request === "string") return json(res, 400, { error: request });
	if (request.userId !== undefined) {
		const actor = runtime.auth.actorByHaUserId(request.userId);
		if (actor === undefined) return json(res, 200, { response: ASSIST_LINK_ACCOUNT, conversation_id: "", linked: false });
		return json(res, 200, await runTurn(ctx, { actor, room: room(runtime, request) }, request));
	}
	// A physical voice satellite has no Home Assistant user: it may act only inside the room it is assigned to.
	const satellite = haSettings.satelliteMode === "off" ? undefined : room(runtime, request);
	if (satellite === undefined) return json(res, 200, { response: ASSIST_ASSIGN_AREA, conversation_id: "", linked: false });
	return json(res, 200, await runTurn(ctx, { satellite, room: satellite }, request));
}

interface Room {
	areaId: string;
	name: string;
}

/** The known area the request comes from: an explicit `area_id`, else the area of its `device_id`. */
function room(runtime: AgentRuntime, request: AssistRequest): Room | undefined {
	const snapshot = runtime.ha.snapshot();
	const areaId = request.areaId ?? snapshot.devices.find((d) => d.id === request.deviceId)?.area_id ?? undefined;
	const area = areaId === undefined ? undefined : snapshot.areas.find((a) => a.area_id === areaId);
	return area === undefined ? undefined : { areaId: area.area_id, name: area.name };
}

/** Who spoke: a linked household person, or a room-scoped physical satellite. */
interface Speaker {
	actor?: Actor;
	satellite?: Room;
	room: Room | undefined;
}

/** The satellite area stamped on a voice chat's first user turn (the reliable key; titles can collide). */
async function satelliteAreaOf(runtime: AgentRuntime, id: ConversationId): Promise<string | undefined> {
	const conversation = await runtime.conversation(Number(id));
	const page = await conversation?.entries({ order: "ascending" }, 5, undefined, BACKGROUND_CONTEXT);
	const first = page?.items.find((entry) => entry.kind === USER_ENTRY_KIND);
	const area = (first?.data as { satelliteAreaId?: unknown } | undefined)?.satelliteAreaId;
	return typeof area === "string" ? area : undefined;
}

/** The speaker's own live Voice Assist chat named by `conversationId`, or a new private one. */
async function assistConversation(runtime: AgentRuntime, speaker: Speaker, conversationId: string | undefined) {
	const { actor, satellite } = speaker;
	if (conversationId !== undefined) {
		const existing = await runtime.conversation(conversationId);
		const id = existing?.id as ConversationId | undefined;
		const meta = id === undefined ? undefined : await runtime.harness.snapshot(ConversationMetaDoc, id, BACKGROUND_CONTEXT);
		const live = existing !== undefined && meta?.kind === "chat" && meta.source === "assist" && meta.archived !== true;
		const ownerMatches = satellite === undefined ? meta?.ownerUserId === actor?.userId : meta?.ownerUserId === undefined;
		if (live && ownerMatches && (satellite === undefined || (await satelliteAreaOf(runtime, id!)) === satellite.areaId)) return existing;
	}
	const title = satellite === undefined ? "Voice Assist" : `Voice (${satellite.name})`;
	const created =
		actor === undefined
			? await runtime.createConversation({ kind: "chat", title, source: "assist", memberTools: true }, BACKGROUND_CONTEXT)
			: // `member` only picks the member-mode tool set for the model; the guard caps the run by `voice` as well.
				await runtime.createConversation({ kind: "chat", title, source: "assist", owner: { userId: actor.userId, role: actor.role === "restricted" ? "restricted" : "member", canAutomations: false, visibility: "private" } }, BACKGROUND_CONTEXT);
	void archiveOldVoiceChats(runtime, actor?.userId).catch((error: Error) => console.error(`[assist] voice chat retention: ${error.message}`));
	return created;
}

/** Keep the speaker's newest voice chats; archive the rest (storage keeps them, the list hides them). */
async function archiveOldVoiceChats(runtime: AgentRuntime, ownerUserId: number | undefined): Promise<void> {
	const { harness } = runtime;
	const mine: { id: ConversationId; updatedAt: number }[] = [];
	for (const record of await scanAllConversations(harness, BACKGROUND_CONTEXT)) {
		if (runtime.isConversationDeleted(record.id as number)) continue;
		const meta = await harness.snapshot(ConversationMetaDoc, record.id, BACKGROUND_CONTEXT);
		if (meta?.source !== "assist" || meta.archived === true || meta.ownerUserId !== ownerUserId) continue;
		mine.push({ id: record.id, updatedAt: meta.updatedAt });
	}
	for (const old of mine.sort((a, b) => b.updatedAt - a.updatedAt).slice(VOICE_CHATS_KEPT)) {
		await harness.commit(async (tx) => {
			(await tx.doc(ConversationMetaDoc, old.id)).archived = true;
		}, BACKGROUND_CONTEXT);
	}
}

/** The satellite room's actionable, Assist-exposed entities, compact and fenced: the model can act without a lookup. */
function roomEntities(runtime: AgentRuntime, areaId: string): string | undefined {
	const ha = runtime.ha;
	const rows = entityRows(ha.snapshot(), (id) => ha.resolveEntityArea(id)).filter((r) => r.areaId === areaId && !r.unexposed && r.disabledBy === undefined && isActionableDomain(r.domain));
	if (rows.length === 0) return undefined;
	const lines = rows.slice(0, ROOM_ENTITIES_MAX).map((r) => `${r.entityId} | ${r.name} | ${r.state}${r.unit === undefined ? "" : ` ${r.unit}`}`);
	const more = rows.length > ROOM_ENTITIES_MAX ? `\n(+${rows.length - ROOM_ENTITIES_MAX} more: use ha_entities)` : "";
	return `Entities in this room (entity_id | name | state); act on these directly:\n${wrapUntrusted("home-assistant:room", runtime.guard.redact(lines.join("\n")))}${more}`;
}

async function runTurn(ctx: AssistContext, speaker: Speaker, request: AssistRequest): Promise<Record<string, unknown>> {
	const { runtime } = ctx;
	const { actor, satellite } = speaker;
	const conversation = await assistConversation(runtime, speaker, request.conversationId);
	const conversationId = String(conversation.id);
	const context = [
		"Assist voice request",
		`Speaker: ${actor?.displayName ?? "voice assistant"}`,
		...(speaker.room === undefined ? [] : [`Room: ${speaker.room.name} [${speaker.room.areaId}]`]),
		...(request.language === undefined ? [] : [`Language: ${request.language}`]),
	].join(" · ");
	const roomList = satellite === undefined ? undefined : roomEntities(runtime, satellite.areaId);
	const content = `[${context}]\n${roomList === undefined ? "" : `${roomList}\n`}${request.text}`;
	const requestId = `assist:${randomUUID()}`;

	let offApprovals = (): void => undefined;
	const parked = new Promise<{ id: string }>((resolve) => {
		const look = () => {
			const found = runtime.approvals.list(conversationId).find((a) => actor === undefined || a.requestedBy === actor.userId);
			if (found !== undefined) resolve({ id: found.id });
		};
		offApprovals = runtime.approvals.onChange(look);
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), ctx.timeoutMs ?? ASSIST_TIMEOUT_MS);
	});
	try {
		let submission;
		try {
			submission = await conversation.submit(
				{ type: "input", content, requestId, whenBusy: "reject", entry: { kind: USER_ENTRY_KIND, data: { requestId, source: "assist", ...(actor === undefined ? {} : { userId: actor.userId }), ...(satellite === undefined ? {} : { satelliteAreaId: satellite.areaId }), voice: true } } },
				BACKGROUND_CONTEXT,
			);
		} catch (error) {
			if (error instanceof ConversationBusy) return { response: BUSY, conversation_id: conversationId, pending_approval: false };
			throw error;
		}
		await runtime.touch(conversation.id, request.text, BACKGROUND_CONTEXT);
		const settled = submission.wait(BACKGROUND_CONTEXT).then(() => "done" as const, () => "failed" as const);
		const outcome = await Promise.race([settled, parked, timedOut]);
		if (outcome === "timeout") return { response: ASSIST_STILL_WORKING, conversation_id: conversationId, pending_approval: false };
		if (outcome === "done") return { response: (await latestAnswer(runtime, conversation.id, requestId)) ?? FAILED, conversation_id: conversationId, pending_approval: false };
		if (outcome === "failed") return { response: FAILED, conversation_id: conversationId, pending_approval: false };
		await ctx.notifier?.flush().catch(() => undefined);
		return { response: ASSIST_APPROVAL_SENT, conversation_id: conversationId, pending_approval: true, approval_id: outcome.id };
	} finally {
		offApprovals();
		clearTimeout(timer);
	}
}

/** The newest assistant text after this turn's own user message, as plain speech (never an older turn's answer). */
async function latestAnswer(runtime: AgentRuntime, id: ConversationId, requestId: string): Promise<string | undefined> {
	const conversation = await runtime.conversation(Number(id));
	const page = await conversation?.entries({ order: "descending" }, 20, undefined, BACKGROUND_CONTEXT);
	for (const entry of page?.items ?? []) {
		if ((entry.data as { requestId?: unknown } | undefined)?.requestId === requestId) break;
		const message = entry.model?.[0];
		if (entry.kind !== "pi.assistant" || message?.role !== "assistant") continue;
		const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ");
		const spoken = speech(runtime.guard.redact(text));
		if (spoken !== "") return spoken;
	}
	return undefined;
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
