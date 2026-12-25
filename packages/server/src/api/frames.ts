/**
 * WebSocket frame handling: conversation actions, the admin-only settings, host, vault, memory, model, package, browser
 * and push frames, the member allowlist, and what each person may be sent (their conversations, their approvals and
 * grants; never an admin view).
 */
import type {
	ActorView,
	AgentHaSummary,
	AgentInfo,
	ApprovalRequest,
	ClientFrame,
	ConversationSummary,
	GrantInfo,
	Json,
	Live,
	RunbookReadAckData,
	ServerFrame,
	UserRole,
} from "@jeffi/shared/protocol";
import { APPLET_MEMBER_FRAME_TYPES, isSettingsSectionId, PROTOCOL_VERSION } from "@jeffi/shared/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Conversation, ConversationBusy, type ConversationId, LiveDoc, type SubmissionId } from "@earendil-works/pi-durable";
import { mayUseArea, mayUseEntity } from "../ha/scope.ts";
import type { Actor } from "../auth/store.ts";
import { seesWholeHome } from "../auth/household.ts";
import { runRefFrom } from "../approvals/run-ref.ts";
import { ConversationMetaDoc } from "../harness/docs.ts";
import { GENERAL_SECTION } from "../config/general.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import type { NotifyService } from "../notify/index.ts";
import { handlePushFrame, isPushFrame } from "../notify/push-frames.ts";
import { NOT_SET_UP, VaultError } from "../vault/index.ts";
import { handleVaultSettingsFrame, isVaultSettingsFrame, VaultApiError } from "../vault/api.ts";
import { BrowserApiError, handleBrowserFrame, isBrowserFrame } from "../browser/api.ts";
import { handleModelFrame, isModelFrame } from "../models/api.ts";
import { handleMcpFrame, isMcpFrame, McpApiError, mcpView } from "../mcp/api.ts";
import { ModelError } from "../models/providers.ts";
import { MemoryError } from "../memory/memory-store.ts";
import { sendTest } from "../diagnostics/send.ts";
import { handleObservabilityFrame, isObservabilityFrame, ObservabilityApiError } from "../observability/api.ts";
import { ConversationDeleteError, deleteConversations } from "./conversation-delete.ts";
import { ConversationForkError, copyConversation } from "./conversation-fork.ts";
import { AttachmentError } from "./attachment-content.ts";
import { type AttachmentStaging, messageContent } from "./attachments.ts";
import { authorsFor, CallIndex, type HubLive, USER_ENTRY_KIND } from "./mapping.ts";
import { loadEarlier } from "./transcript-page.ts";
import { getSettingsView, saveSettingsSection, SettingsSectionError } from "./settings-sections.ts";
import { updateConversation } from "./conversation-update.ts";
import { handlePromptFrame, isPromptFrame, SettingsApiError } from "./settings-api.ts";
import { handleHostsFrame, handleHostTrust, handleHostUpdate, HostsApiError, isHostsFrame } from "./hosts-api.ts";
import { handleMemoryFrame, isMemoryFrame, MemoryApiError } from "./memory-api.ts";
import { handleAppletFrame, isAppletFrame } from "../applets/api.ts";
import { handlePackageFrame, isPackageFrame, PackagesApiError } from "./packages-api.ts";

const MAX_TEXT = 200_000;

export class ClientError extends Error {
	override name = "ClientError";
}

/** The only frames a non-admin may send; each conversation frame is checked against the conversation (canAccessConversation). */
export const MEMBER_FRAMES: ReadonlySet<string> = new Set([
	"subscribe", "unsubscribe", "load_earlier", "submit", "abort", "continue", "new_conversation", "withdraw",
	"approve", "grant_revoke", "conversation_update", "conversation_delete", "conversation_fork", "conversation_rewind", "fold", "mcp_signin", "mcp_signout",
	...APPLET_MEMBER_FRAME_TYPES,
]);

/** The person a socket speaks for (`allowedAreas` decides household chats; absent: none for a non-admin). */
export type FrameActor = { userId: number; role: UserRole; allowedAreas?: readonly string[] };

/**
 * The conversations a person is shown: an admin's every one; a member's own chats, and the household's for a whole-home
 * member only (never sub-agents). A restricted or room-limited account sees only its own private chats.
 */
export function conversationsFor(list: readonly ConversationSummary[], actor: FrameActor): ConversationSummary[] {
	if (actor.role === "admin") return [...list];
	const household = seesWholeHome(actor);
	return list.filter((c) => c.kind === "chat" && (c.visibility === "household" ? household : c.ownerUserId === actor.userId));
}

/** Pending approvals a person may see: an admin all of them, a member only those their own run asked. */
export function approvalsFor(list: readonly ApprovalRequest[], actor: FrameActor): ApprovalRequest[] {
	return actor.role === "admin" ? [...list] : list.filter((a) => a.requestedBy === actor.userId);
}

/** Standing approvals a person may see (and revoke): an admin all of them, a member only those they gave. */
export function grantsFor(list: readonly GrantInfo[], actor: FrameActor): GrantInfo[] {
	return actor.role === "admin" ? [...list] : list.filter((g) => g.grantedBy === actor.userId);
}

/** Whether a person may delete this chat: never a primary one (Main, a member's Home); an admin any other; a member only their own private chat. */
export function mayDeleteConversation(summary: ConversationSummary, actor: FrameActor, rootId: string): boolean {
	if (summary.id === rootId || summary.isPrimary === true) return false;
	if (actor.role === "admin") return true;
	return summary.kind === "chat" && summary.ownerUserId === actor.userId && summary.visibility !== "household";
}

/** The live state for one person: other people's pending approvals stay theirs, and the run's starter becomes `self` or `other` (never an id). */
const liveFor = (live: HubLive, actor: FrameActor): Live => {
	const { startedBy, ...rest } = live;
	return { ...rest, approvals: approvalsFor(live.approvals, actor), ...(startedBy === undefined ? {} : { runOwner: startedBy === actor.userId ? "self" : "other" }) };
};

/** What a socket is sent of a conversation frame, per person (admins too: they need `runOwner`). */
export function frameFor(frame: ServerFrame, actor: FrameActor): ServerFrame {
	if (frame.type === "snapshot" || frame.type === "live") return { ...frame, live: liveFor(frame.live, actor) };
	return frame;
}

/**
 * A member's primary chat (their "Home", `slot: "primary"`), made on first connection. A member without a primary chat
 * gets their chat titled "Home" (else their oldest private chat) stamped primary, its tools re-synced. Concurrent hellos share one creation.
 */
export async function homeConversationId(
	runtime: AgentRuntime,
	actor: FrameActor & { canAutomations: boolean },
	creating: Map<number, Promise<string>>,
): Promise<string> {
	if (actor.role === "admin") return String(runtime.rootId);
	const pending = creating.get(actor.userId);
	if (pending !== undefined) return pending;
	const made = (async () => {
		const allOwnedPrivate = (await runtime.listConversations()).filter(
			(c) => c.kind === "chat" && c.ownerUserId === actor.userId && c.visibility !== "household",
		);
		const primary = allOwnedPrivate.find((c) => c.isPrimary === true);
		if (primary !== undefined) {
			if (primary.archived === true) runtime.conversationPrefs.setArchived(primary.id, false);
			return primary.id;
		}
		const own = allOwnedPrivate.filter((c) => c.archived !== true);
		const ordered = [...own].sort((a, b) => Number(a.id) - Number(b.id));
		const metas = await Promise.all(
			ordered.map(async (c) => ({
				id: c.id,
				title: c.title,
				meta: await runtime.harness.snapshot(ConversationMetaDoc, Number(c.id) as ConversationId, BACKGROUND_CONTEXT),
			})),
		);
		const candidates = metas.filter((c) => c.meta?.source !== "assist"); // a voice chat is never primary
		const existing = candidates.find((c) => c.title === "Home") ?? candidates[0];
		if (existing !== undefined) {
			const stamped = await runtime.harness.commit(async (tx) => {
				const draft = await tx.doc(ConversationMetaDoc, Number(existing.id) as ConversationId);
				if (draft.kind !== "chat" || draft.ownerUserId !== actor.userId || draft.visibility === "household" || draft.source === "assist") {
					return false;
				}
				draft.slot = "primary";
				return true;
			}, BACKGROUND_CONTEXT);
			if (stamped) {
				runtime.conversationPrefs.setArchived(existing.id, false);
				await runtime.syncConversationTools(existing.id);
				return existing.id;
			}
		}
		const created = await runtime.createConversation({
			kind: "chat",
			title: "Home",
			primary: true,
			owner: {
				userId: actor.userId,
				role: actor.role,
				canAutomations: actor.canAutomations,
				visibility: "private",
			},
		});
		return String(created.id);
	})();
	creating.set(actor.userId, made);
	try {
		return await made;
	} finally {
		creating.delete(actor.userId);
	}
}

export interface AdminFrameDeps {
	runtime: AgentRuntime;
	notify: NotifyService | undefined;
	/** The signed-in admin sending the frame, when dispatched from a user socket. */
	actor?(): Actor | undefined;
	/** To every admin socket. */
	broadcast(frame: ServerFrame): void;
	/** To the socket that asked. */
	send(frame: ServerFrame): void;
	/** The model setup changed: look again whether a model is ready. */
	refreshModelReady(): Promise<void>;
}

/** The frames only an admin may send (the caller has checked the role). */
export async function handleAdminFrame(deps: AdminFrameDeps, frame: ClientFrame): Promise<Json | undefined> {
	const { runtime, notify, broadcast } = deps;
	switch (frame.type) {
		case "settings_get":
		case "settings_save": {
			if (!isSettingsSectionId(frame.section)) throw new ClientError(`unknown settings section ${String(frame.section)}`);
			const settingsCtx = { runtime, ...(notify === undefined ? {} : { notify }) };
			if (frame.type === "settings_get") {
				const view = await getSettingsView(settingsCtx, frame.section, { refresh: true });
				deps.send({ type: "settings_view", view });
				return view as unknown as Json;
			}
			try {
				return (await saveSettingsSection(settingsCtx, frame, broadcast)) as unknown as Json;
			} catch (error) {
				throw error instanceof SettingsSectionError || (error instanceof Error && error.name === "SettingsError") ? new ClientError(error.message) : error;
			}
		}
		case "runbook_read": {
			// Settings → Runbooks: the text of one runbook (built-in SKILL.md, or a custom runbook's stored body).
			const name = frame.name;
			const skills = runtime.brain.skills;
			if (frame.source === "builtin") {
				const found = skills.builtin().find((s) => s.name === name);
				if (found === undefined) throw new ClientError(`no builtin runbook named ${name}`);
				return { name, source: "builtin", description: found.description, text: await skills.readBuiltin(name) } satisfies RunbookReadAckData as unknown as Json;
			}
			const found = skills.custom().find((c) => c.name === name);
			if (found === undefined) throw new ClientError(`no custom runbook named ${name}`);
			return { name, source: "custom", description: found.description, text: found.body } satisfies RunbookReadAckData as unknown as Json;
		}
		case "memory_review_action": {
			if (frame.action !== "promote" && frame.action !== "discard") throw new ClientError("action must be promote or discard");
			let found: boolean;
			try {
				found = runtime.brain.quarantine.act(String(frame.id), frame.action);
			} catch (error) {
				// Promoting past the trusted notes' cap: say so; the entry stays for review.
				if (error instanceof MemoryError) throw new ClientError(error.message);
				throw error;
			}
			if (!found) throw new ClientError("no such unverified entry");
			return undefined;
		}
		case "host_trust":
			return handleHostTrust(runtime, frame, broadcast).catch((e: unknown) => Promise.reject(e instanceof HostsApiError ? new ClientError(e.message) : e));
		case "host_update":
			return handleHostUpdate(runtime, frame).catch((e: unknown) => Promise.reject(e instanceof HostsApiError ? new ClientError(e.message) : e));
		case "vault_unlock": {
			// The password is used once and dropped; errors are the vault's fixed messages, never its input.
			const vault = runtime.vault;
			if (vault === undefined) throw new ClientError(NOT_SET_UP);
			if (typeof frame.password !== "string" || frame.password === "" || frame.password.length > 1024) throw new ClientError("the master password is missing");
			try {
				await vault.unlock(frame.password);
			} catch (error) {
				throw new ClientError(error instanceof VaultError ? error.message : "unlock failed");
			}
			return undefined;
		}
		case "vault_lock": {
			if (runtime.vault === undefined) throw new ClientError(NOT_SET_UP);
			await runtime.vault.lock();
			return undefined;
		}
		default:
			return handleSettingsFamilies(deps, frame);
	}
}

/** Settings → Vault, Observability, Hosts, Memory, System prompt, MCP servers, Models, Packages, Browser, applets, and push. */
async function handleSettingsFamilies(deps: AdminFrameDeps, frame: ClientFrame): Promise<Json | undefined> {
	const { runtime, broadcast } = deps;
	const wrap = async <T>(run: () => Promise<T>, isOwn: (error: unknown) => boolean): Promise<T> => {
		try {
			return await run();
		} catch (error) {
			throw isOwn(error) ? new ClientError((error as Error).message) : error;
		}
	};
	const named = (...names: string[]) => (error: unknown) => error instanceof Error && names.includes(error.name);
	if (isVaultSettingsFrame(frame)) return wrap(() => handleVaultSettingsFrame(runtime, frame), (e) => e instanceof VaultApiError);
	if (frame.type === "diagnostics_test") return wrap(async () => (await sendTest(runtime.settings, (text) => runtime.guard.redact(text), frame)) as unknown as Json, named("SettingsError"));
	if (isObservabilityFrame(frame)) return wrap(() => handleObservabilityFrame(runtime, frame), (e) => e instanceof ObservabilityApiError || named("SettingsError", "SettingsConflict")(e));
	if (isHostsFrame(frame)) return wrap(() => handleHostsFrame(runtime, frame), (e) => e instanceof HostsApiError);
	if (isMemoryFrame(frame)) return wrap(() => handleMemoryFrame(runtime, frame), (e) => e instanceof MemoryApiError);
	if (isPromptFrame(frame)) return wrap(() => handlePromptFrame(runtime, frame), (e) => e instanceof SettingsApiError);
	if (isMcpFrame(frame)) return wrap(() => handleMcpFrame(runtime, frame, broadcast, deps.actor?.()), (e) => e instanceof McpApiError);
	if (isModelFrame(frame)) {
		try {
			return await wrap(() => handleModelFrame(runtime, frame, broadcast), (e) => e instanceof ModelError);
		} finally {
			if (frame.type !== "models_get" && frame.type !== "model_test") await deps.refreshModelReady();
		}
	}
	if (isPackageFrame(frame)) return wrap(() => handlePackageFrame(runtime, frame, broadcast), (e) => e instanceof PackagesApiError);
	if (isBrowserFrame(frame)) return wrap(() => handleBrowserFrame(runtime.browser, frame), (e) => e instanceof BrowserApiError);
	if (isPushFrame(frame)) return handlePushFrame(deps.notify, frame);
	if (isAppletFrame(frame)) {
		const actor = deps.actor?.();
		if (actor === undefined) throw new ClientError("session ended");
		const audit = (note: string) => runtime.guard.audit({ kind: "approval", at: Date.now(), callId: "", conversationId: "", decision: "allow_once", note: `owner: ${note}` });
		return wrap(() => handleAppletFrame({ applets: runtime.applets, actor, audit, toAdmins: broadcast }, frame), named("Error", "DraftChanged", "ModelError", "SettingsError"));
	}
	throw new ClientError(`unknown frame type ${(frame as { type: string }).type}`);
}

/** Home Assistant in one line for the empty state; a member's counts cover only what their role allows. */
function haSummary(runtime: AgentRuntime, actor: FrameActor & Pick<ActorView, "allowedAreas" | "allowedDomains">): AgentHaSummary | undefined {
	const status = runtime.ha.status();
	if (status.source === "none") return undefined;
	const snap = runtime.ha.snapshot();
	const locationName = snap.config.location_name;
	const named = locationName === undefined || locationName === "" ? {} : { locationName };
	if (actor.role === "admin") return { connected: status.connected, ...named, entityCount: snap.entities.length, areaCount: snap.areas.length };
	const entityCount = snap.entities.filter((e) => mayUseEntity(actor, runtime.ha, e.entity_id)).length;
	const areaCount = snap.areas.filter((a) => mayUseArea(actor, a.area_id)).length;
	return { connected: status.connected, ...named, entityCount, areaCount };
}

/** What a person is sent on connect: `hello`, their approvals and grants, and (admins only) every admin view. */
export async function helloFrames(
	runtime: AgentRuntime,
	actor: FrameActor & Pick<ActorView, "allowedAreas" | "allowedDomains">,
	info: { rootConversationId: string; modelReady: boolean; version: string },
): Promise<ServerFrame[]> {
	const admin = actor.role === "admin";
	const agent: AgentInfo = {
		name: runtime.settings.value(GENERAL_SECTION).name,
		version: info.version,
		protocol: PROTOCOL_VERSION,
		modelReady: info.modelReady,
		vault: admin ? runtime.vaultRuntime.status().state : "absent",
	};
	const ha = haSummary(runtime, actor);
	if (ha !== undefined) agent.ha = ha;
	const frames: ServerFrame[] = [
		{ type: "hello", agent, hosts: admin ? runtime.hosts.list() : [], conversations: conversationsFor(await runtime.listConversations(), actor), rootConversationId: info.rootConversationId, serverTime: Date.now() },
		{ type: "approvals", approvals: approvalsFor(runtime.approvals.list(), actor) },
		{ type: "grants", grants: grantsFor(runtime.approvals.grants(), actor) },
	];
	if (actor.role !== "restricted") {
		frames.push({ type: "mcp_oauth", services: runtime.mcpOAuth.connectedServicesFor(actor.userId) });
	}
	if (admin) {
		frames.push(
			{ type: "memory_review", items: runtime.brain.quarantine.list() },
			{ type: "memory_changed", revision: runtime.brain.memory.revision(), counts: runtime.brain.memory.counts() },
			{ type: "mcp", servers: runtime.brain.mcp.list() },
			{ type: "mcp_view", view: await mcpView(runtime) },
			{ type: "vault", vault: runtime.vaultRuntime.status() },
			{ type: "browser", browser: runtime.browser.status() },
		);
		// For the banner: the `general` view lists the settings that cannot be read.
		if (runtime.settings.unreadable().length > 0) frames.push({ type: "settings_view", view: await getSettingsView({ runtime }, "general") });
	}
	return frames;
}

/** Compact a conversation (admin only). A compaction with nothing old enough to summarize is reported, not acked as a no-op. */
export async function compactConversation(runtime: AgentRuntime, conversation: Conversation, instructions: string | undefined): Promise<Json> {
	const taskId = await conversation.compact(instructions, BACKGROUND_CONTEXT);
	// A real compaction (a model call) is acked while it runs.
	const deadline = Date.now() + 1_500;
	while (Date.now() < deadline) {
		const task = await runtime.harness.commit((tx) => tx.task(taskId), BACKGROUND_CONTEXT);
		const outcome = task?.state.outcome;
		if (outcome !== undefined) {
			if (outcome.status === "failed") throw new ClientError(`compaction failed: ${outcome.error.message}`);
			const result = (outcome.result ?? {}) as { entryId?: unknown; submissionId?: unknown };
			if (result.entryId === undefined && result.submissionId === undefined) throw new ClientError("nothing to compact yet: the conversation is shorter than what compaction keeps verbatim");
			break;
		}
		if (task?.state.status === "running" || task?.state.status === "sleeping") break;
		await new Promise((r) => setTimeout(r, 50));
	}
	return { taskId: String(taskId) };
}

/** Fold a primary chat's session into an episode now (`fold`). Ack data: `FoldAckData` (`folded: false` and the reason when refused). */
export async function foldConversation(runtime: AgentRuntime, conversation: Conversation): Promise<Json> {
	return (await runtime.episodes.foldNow(String(conversation.id))) as unknown as Json;
}

/** An answer to pending approvals (`approve`): a member answers only their own run's. */
export async function answerApproval(
	runtime: AgentRuntime,
	frame: Extract<ClientFrame, { type: "approve" }>,
	actor: FrameActor,
): Promise<Json> {
	if (frame.decision !== "allow_once" && frame.decision !== "allow_conversation" && frame.decision !== "deny") throw new ClientError("bad decision");
	const note = typeof frame.note === "string" ? frame.note.slice(0, 2000) : undefined;
	const choice = typeof frame.choice === "string" && frame.choice.length <= 300 ? frame.choice : undefined;
	const ids = Array.isArray(frame.approvalIds) && frame.approvalIds.length <= 64 && frame.approvalIds.every((i) => typeof i === "string") ? frame.approvalIds : [String(frame.approvalId)];
	const result = await runtime.approvals.answerMany(ids, frame.decision, note, BACKGROUND_CONTEXT, choice, actor);
	if (result !== "delivered") throw new ClientError(result === "closed" ? "approval is no longer pending (expired or answered)" : result);
	return { result };
}

/** Revoke a standing approval (`grant_revoke`): a member only one they gave. */
export async function revokeGrant(runtime: AgentRuntime, grantId: unknown, actor: FrameActor): Promise<undefined> {
	if (typeof grantId !== "string" || grantId === "") throw new ClientError("grantId is required");
	const gone = new ClientError("no such standing approval (it ended or was revoked)");
	if (actor.role !== "admin" && runtime.approvals.grants().find((g) => g.id === grantId)?.grantedBy !== actor.userId) throw gone;
	if (!(await runtime.approvals.revoke(grantId, BACKGROUND_CONTEXT))) throw gone;
	return undefined;
}

/** Who sent the user entry `first` (the entry that started a run): one bounded storage read. */
export async function runStarterUserIdAt(conversation: Conversation, first: number): Promise<number | undefined> {
	const page = await conversation.entries({ minEntryId: first as never, maxEntryId: first as never }, 1, undefined, BACKGROUND_CONTEXT);
	const entry = page.items[0];
	if (entry === undefined || (entry.kind !== USER_ENTRY_KIND && entry.kind !== "pi.user")) return undefined;
	const userId = (entry.data as { userId?: unknown } | undefined)?.userId;
	return typeof userId === "number" ? userId : undefined;
}

/**
 * Refuse an action on a run someone else started in a shared chat, and any action in a household chat by an account
 * that may not use one (restricted or room-limited, read live). `abort` lets an admin stop anyone's run; everything
 * else (`submit` into it, `continue`, `withdraw`) is the starter's alone.
 */
export async function assertRunIsTheirs(
	runtime: AgentRuntime,
	conversation: Conversation,
	actor: FrameActor,
	action: "submit" | "abort" | "continue" | "withdraw",
): Promise<void> {
	if (actor.role !== "admin") {
		const meta = await runtime.harness.snapshot(ConversationMetaDoc, conversation.id as ConversationId, BACKGROUND_CONTEXT);
		if (meta?.visibility === "household" && !seesWholeHome(runtime.auth.actor(actor.userId))) throw new ClientError(`unknown conversation ${String(conversation.id)}`);
	}
	if (action === "abort" && actor.role === "admin") return;
	const live = await runtime.harness.snapshot(LiveDoc, conversation.id as ConversationId, BACKGROUND_CONTEXT);
	// A `continue` of an idle chat resumes its failed run, or answers its newest message.
	if (live?.run === undefined && action !== "continue") return;
	const { userId } = await runRefFrom(conversation, (live?.run ?? live?.runFailure)?.first, BACKGROUND_CONTEXT);
	if (userId !== undefined && userId !== actor.userId) throw new ClientError("someone else's turn is currently running in this shared chat");
}

/** A person's message into a conversation (`submit`); returns the submission id. Their standing approvals here count as active. */
export async function submitInput(
	runtime: AgentRuntime,
	conversation: Conversation,
	frame: { text: unknown; requestId: unknown; mode?: string; attachments?: unknown },
	userId: number,
	staging?: AttachmentStaging,
): Promise<string> {
	const chat = String(conversation.id);
	if (typeof frame.text !== "string") throw new ClientError("text is empty");
	if (frame.text.length > MAX_TEXT) throw new ClientError(`text is longer than ${MAX_TEXT} characters`);
	if (typeof frame.requestId !== "string" || frame.requestId === "" || frame.requestId.length > 200) throw new ClientError("requestId is required");
	// A re-sent message with files: they are in the stored message now, so it is answered, not taken again.
	if (frame.attachments !== undefined) {
		const requestId = frame.requestId;
		const stored = await runtime.harness.commit((tx) => tx.submissionByRequest(conversation.id as ConversationId, requestId), BACKGROUND_CONTEXT);
		if (stored !== undefined) return String(stored.id);
	}
	const taken = await filesToSend(runtime, conversation, staging, frame.attachments, userId);
	if (frame.text.trim() === "" && taken.length === 0) throw new ClientError("text is empty");
	const { content, attachments } = messageContent(frame.text, taken.map((t) => t.file));
	const submission = await conversation.submit(
		{
			type: "input",
			content,
			requestId: frame.requestId,
			whenBusy: frame.mode === "steer" ? "steer" : "followUp",
			// Placed as our own entry kind so the transcript item can carry the requestId (and who sent it) back.
			entry: { kind: USER_ENTRY_KIND, data: { requestId: frame.requestId, source: "owner", userId, ...(attachments.length === 0 ? {} : { attachments }) } },
		},
		BACKGROUND_CONTEXT,
	);
	staging?.used(taken);
	// A chat named after a message with only files is called by their kind, never by a file's name.
	const title = frame.text.trim() !== "" ? frame.text : taken[0]!.file.kind === "image" ? "Picture" : "Text file";
	await runtime.touch(conversation.id, title, BACKGROUND_CONTEXT);
	await runtime.approvals.ownerActive(conversation.id, BACKGROUND_CONTEXT, userId);
	return String(submission.id);
}

/** The uploads a submit names; pictures only for a model that sees them (never dropped without a word). */
async function filesToSend(runtime: AgentRuntime, conversation: Conversation, staging: AttachmentStaging | undefined, ids: unknown, userId: number) {
	try {
		const files = staging?.take(userId, String(conversation.id), ids) ?? [];
		if (files.some(({ file }) => file.kind === "image")) {
			const meta = await runtime.harness.snapshot(ConversationMetaDoc, conversation.id as ConversationId, BACKGROUND_CONTEXT);
			const model = await runtime.modelSetup.pictureSupport(meta?.ownModel);
			if (!model.sees) throw new ClientError(`${model.name} cannot see pictures. Remove the picture or pick another model.`);
		}
		return files;
	} catch (error) {
		throw error instanceof AttachmentError ? new ClientError(error.message) : error;
	}
}

/** Create a private or household chat for `actor` (refusing household visibility for restricted or room-limited accounts). */
export async function createChatForActor(
	runtime: AgentRuntime,
	frame: { title?: unknown; visibility?: unknown },
	actor: { userId: number; role: UserRole; canAutomations: boolean; allowedAreas?: readonly string[] } | undefined,
): Promise<string> {
	if (frame.visibility === "household" && !seesWholeHome(actor)) throw new ClientError("this account can't start household chats");
	const title = typeof frame.title === "string" ? frame.title.slice(0, 200) : undefined;
	const owner = actor && { userId: actor.userId, role: actor.role, canAutomations: actor.canAutomations, visibility: frame.visibility === "household" ? ("household" as const) : ("private" as const) };
	const conversation = await runtime.createConversation({ kind: "chat", ...(title === undefined ? {} : { title }), ...(owner ? { owner } : {}) }, BACKGROUND_CONTEXT);
	return String(conversation.id);
}

export interface ClientDispatchDeps extends AdminFrameDeps {
	actor(): Actor | undefined;
	attachments: AttachmentStaging;
	approvalActor(): { userId: number; role: UserRole };
	/** Refuse (`no_model…`) a run whose model cannot answer. */
	ensureModelReady(conversation: Conversation): Promise<void>;
	conversation(id: unknown): Promise<Conversation>;
	callsFor(id: string): Promise<CallIndex | undefined>;
	scheduleConversations(delay?: number): void;
	releaseDeleted(ids: readonly string[]): Promise<void>;
	evictUnauthorized(id: string): Promise<void>;
}

type DispatchFrame = Exclude<ClientFrame, { type: "subscribe" | "unsubscribe" }>;
type Handled<T extends DispatchFrame["type"]> = Extract<DispatchFrame, { type: T }>;
type Reply = Json | undefined;
type ChatFrameType = "load_earlier" | "submit" | "abort" | "continue" | "new_conversation" | "withdraw" | "approve" | "grant_revoke" | "compact" | "fold" | "reset" | "conversation_delete" | "conversation_update" | "conversation_fork" | "conversation_rewind";

async function conversationDelete(deps: ClientDispatchDeps, frame: Handled<"conversation_delete">): Promise<Reply> {
	const { runtime } = deps;
	const actor = deps.actor()!;
	try {
		const result = await deleteConversations(runtime, frame, {
			allow: (summary) => mayDeleteConversation(summary, actor, String(runtime.rootId)),
			release: (ids) => deps.releaseDeleted(ids),
		});
		deps.scheduleConversations(0);
		return result as unknown as Json;
	} catch (error) {
		deps.scheduleConversations(0);
		throw error instanceof ConversationDeleteError ? new ClientError(error.message) : error;
	}
}

async function conversationUpdate(deps: ClientDispatchDeps, frame: Handled<"conversation_update">): Promise<Reply> {
	try {
		await updateConversation(deps.runtime, frame, deps.actor()!);
	} catch (error) {
		throw error instanceof SettingsApiError ? new ClientError(error.message) : error;
	}
	await deps.evictUnauthorized(String(frame.conversationId));
	deps.scheduleConversations(0);
	return undefined;
}

async function conversationCopy(deps: ClientDispatchDeps, frame: Handled<"conversation_fork" | "conversation_rewind">): Promise<Reply> {
	const conversation = await deps.conversation(frame.conversationId);
	try {
		const result = await copyConversation(deps.runtime, conversation, deps.actor()!, frame, deps.attachments);
		deps.scheduleConversations(0);
		return result;
	} catch (error) {
		throw error instanceof ConversationForkError ? new ClientError(error.message) : error;
	}
}

async function continueRun(deps: ClientDispatchDeps, frame: Handled<"continue">): Promise<Reply> {
	const conversation = await deps.conversation(frame.conversationId);
	await assertRunIsTheirs(deps.runtime, conversation, deps.approvalActor(), "continue");
	await deps.ensureModelReady(conversation);
	try {
		const submission = await conversation.submit({ type: "continue" }, BACKGROUND_CONTEXT);
		return { submissionId: String(submission.id) };
	} catch (error) {
		if (error instanceof ConversationBusy) throw new ClientError("busy");
		throw error;
	}
}

/** The conversation frames, one handler each (a frame type not here is an admin frame). */
const CHAT_HANDLERS: { [T in ChatFrameType]: (deps: ClientDispatchDeps, frame: Handled<T>) => Promise<Reply> } = {
	async load_earlier(deps, frame) {
		const { runtime } = deps;
		const conversation = await deps.conversation(frame.conversationId);
		const calls = (await deps.callsFor(String(conversation.id))) ?? new CallIndex();
		const meta = await runtime.harness.snapshot(ConversationMetaDoc, conversation.id as ConversationId, BACKGROUND_CONTEXT);
		deps.send(await loadEarlier(runtime, conversation, frame, calls, authorsFor(meta, runtime.auth)));
		return undefined;
	},
	async submit(deps, frame) {
		const conversation = await deps.conversation(frame.conversationId);
		const actor = deps.approvalActor();
		await assertRunIsTheirs(deps.runtime, conversation, actor, "submit");
		await deps.ensureModelReady(conversation);
		return { submissionId: await submitInput(deps.runtime, conversation, frame, actor.userId, deps.attachments) };
	},
	async abort(deps, frame) {
		const conversation = await deps.conversation(frame.conversationId);
		await assertRunIsTheirs(deps.runtime, conversation, deps.approvalActor(), "abort");
		await conversation.abort(BACKGROUND_CONTEXT);
		return undefined;
	},
	continue: continueRun,
	async new_conversation(deps, frame) {
		const conversationId = await createChatForActor(deps.runtime, frame, deps.actor());
		deps.scheduleConversations(0);
		return { conversationId };
	},
	async withdraw(deps, frame) {
		const conversation = await deps.conversation(frame.conversationId);
		await assertRunIsTheirs(deps.runtime, conversation, deps.approvalActor(), "withdraw");
		const id = Number(frame.queuedId);
		if (!Number.isSafeInteger(id)) throw new ClientError("bad queuedId");
		const result = await deps.runtime.harness.abortSubmission(id as SubmissionId, BACKGROUND_CONTEXT, conversation.id);
		if (result === "not_found") throw new ClientError("not_found");
		return { result };
	},
	approve: (deps, frame) => answerApproval(deps.runtime, frame, deps.approvalActor()),
	grant_revoke: (deps, frame) => revokeGrant(deps.runtime, frame.grantId, deps.approvalActor()),
	async compact(deps, frame) {
		const conversation = await deps.conversation(frame.conversationId);
		const instructions = typeof frame.instructions === "string" ? frame.instructions : undefined;
		return compactConversation(deps.runtime, conversation, instructions);
	},
	async fold(deps, frame) {
		return foldConversation(deps.runtime, await deps.conversation(frame.conversationId));
	},
	async reset(deps, frame) {
		const conversation = await deps.conversation(frame.conversationId);
		const handoff = typeof frame.handoff === "string" && frame.handoff !== "" ? frame.handoff : undefined;
		await conversation.reset(handoff, BACKGROUND_CONTEXT);
		return undefined;
	},
	conversation_delete: conversationDelete,
	conversation_update: conversationUpdate,
	conversation_fork: conversationCopy,
	conversation_rewind: conversationCopy,
};

/** Dispatch any non-subscription WebSocket client frame (conversation actions, settings, admin views). */
export async function dispatchClientFrame(deps: ClientDispatchDeps, frame: DispatchFrame): Promise<Json | undefined> {
	if (Object.hasOwn(CHAT_HANDLERS, frame.type)) return (CHAT_HANDLERS[frame.type as ChatFrameType] as (d: ClientDispatchDeps, f: DispatchFrame) => Promise<Reply>)(deps, frame);
	return handleAdminFrame(deps, frame);
}
