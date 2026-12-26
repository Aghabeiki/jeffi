/**
 * Glue between the Client (socket) and the store (state), plus the actions the
 * UI calls. Still free of React so it stays easy to reason about.
 */
import { attachmentPath, type UploadedAttachment } from "@jeffi/shared/protocol";
import { appPath } from "../lib/base-url.ts";
import type { ClientFrame, ApprovalDecision, ConversationVisibility, EpisodeLandmark, PushSubscriptionJson, ServerFrame } from "@jeffi/shared/protocol";
import type { EndpointDraft, EndpointModelPins, ModelChoice, ModelTestResult } from "@jeffi/shared/protocol";
import type { HostFields, McpServerDraft, McpServerView, McpTrustMode, PromptView } from "@jeffi/shared/protocol";
import type { VaultSettingsPatch, VaultTwoFactorMethod } from "@jeffi/shared/protocol";
import type { MemoryClientFrame } from "@jeffi/shared/protocol";
import type { SettingsSectionId as RpcSettingsSectionId } from "@jeffi/shared/protocol";
import type { DiagnosticsTestResult, ObservabilityBeszelSource, ObservabilityHttpSource, ObservabilitySecretInput, ObservabilitySourceId, ObservabilityTestResult } from "@jeffi/shared/protocol";
import { type AckOf, type AckResult, Client, type SocketFactory } from "./client.ts";
import { AppletsRpc } from "./applets-rpc.ts";
import { SettingsRpc } from "./settings-rpc.ts";
import { episodeTarget } from "./conv-state.ts";
import { type AppState, primaryConvId, type SettingsSectionId, Store } from "./store.ts";

export { Store };

const LAST_CONV_KEY = "jeffi.lastConversation";

export interface ControllerOptions {
	createSocket: SocketFactory;
	initialConversation?: string | null;
	storage?: Pick<Storage, "getItem" | "setItem"> | null;
}

export class Controller {
	readonly store = new Store();
	readonly client: Client;
	private readonly settingsRpc: SettingsRpc;
	/** The applet pages and their data. */
	readonly applets: AppletsRpc;
	private readonly storage: Pick<Storage, "getItem" | "setItem"> | null;
	private wanted: string | null;
	/** A chat a link asked for that is not in the list yet: the next `hello` opens it. */
	private linked: string | undefined;
	private aroundSeq = 0;
	private earlierSeq = 0;

	constructor(opts: ControllerOptions) {
		this.storage = opts.storage ?? null;
		this.wanted = opts.initialConversation ?? this.storage?.getItem(LAST_CONV_KEY) ?? null;
		this.client = new Client({
			createSocket: opts.createSocket,
			onConn: (conn) => this.store.dispatch({ type: "conn", conn }),
			onOutbox: (outbox) => this.store.dispatch({ type: "outbox", outbox }),
			onFrame: (frame) => {
				const prev = this.store.get();
				this.store.dispatch({ type: "frame", frame });
				this.reconcileOutbox(frame);
				this.applets.onFrame(frame);
				// The open chat left the list (deleted by this or another client): move to Main. `hello` is not
				// handled here: right below it already falls back to the root when the current chat is not in it.
				if (frame.type === "conversations") {
					const s = this.store.get();
					const fallback = primaryConvId(s) ?? s.rootConversationId;
					if (
						s.currentId !== undefined &&
						fallback !== undefined &&
						s.currentId !== fallback &&
						prev.conversations.some((c) => c.id === s.currentId) &&
						!frame.conversations.some((c) => c.id === s.currentId)
					) {
						this.open(fallback);
					}
				}
				if (frame.type === "hello") {
					const s = this.store.get();
					const known = (id: string | null | undefined) => !!id && frame.conversations.some((c) => c.id === id);
					const linked = known(this.linked) ? this.linked : undefined;
					this.linked = undefined;
					if (linked !== undefined) this.applets.leave();
					const target = linked ?? (known(s.currentId) ? s.currentId! : known(this.wanted) ? this.wanted! : frame.rootConversationId);
					this.open(target);
					// A Settings tab left open across a reconnect reloads its section (the lazy sections are not in hello).
					if (s.settings?.section) this.settingsRpc.loadSection(s.settings.section);
				}
			},
		});
		this.settingsRpc = new SettingsRpc(this.client, this.store);
		this.applets = new AppletsRpc(this.client, this.store, async () => {
			const r = await this.newConversation();
			if (!r.ok) return { ok: false, error: r.error };
			const conversationId = r.data?.conversationId;
			return typeof conversationId === "string" ? { ok: true, conversationId } : { ok: false, error: "no_conversation" };
		});
	}

	/** Retire optimistic messages the transcript (or queue) now shows, matched by requestId. */
	private reconcileOutbox(frame: ServerFrame): void {
		if (frame.type !== "snapshot" && frame.type !== "items" && frame.type !== "live" && frame.type !== "ack") return;
		const conv = this.store.get().conv;
		if (!conv || !conv.loaded || this.store.get().outbox.length === 0) return;
		const committed = new Set<string>();
		for (const item of conv.items) if (item.type === "user" && item.requestId) committed.add(item.requestId);
		const queued = new Set<string>();
		for (const q of conv.live.queue) if (q.requestId) queued.add(q.requestId);
		this.client.reconcile(conv.id, committed, queued, frame.type === "snapshot" && frame.conversationId === conv.id);
	}

	get state(): AppState {
		return this.store.get();
	}

	start(): void {
		this.client.start();
	}

	stop(): void {
		this.client.stop();
	}

	/** The person chose a chat: show it (leaving the applets). */
	select(conversationId: string): void {
		this.linked = undefined;
		this.applets.leave();
		this.open(conversationId);
	}

	/**
	 * A link names this chat (a notification tap): open it and call `show` if this person has it, else nothing moves.
	 * When the list has not arrived yet, the next `hello` opens it. A reconnect never calls `show`: by then the person
	 * may be typing, and it would take the focus.
	 */
	openLinked(conversationId: string, show: () => void): void {
		if (!this.state.conversations.some((c) => c.id === conversationId)) {
			this.linked = conversationId;
			return;
		}
		this.settingsClose();
		this.select(conversationId);
		if (this.state.conn.phase !== "connected") this.restick(); // a newer approval arrives at the bottom
		show();
	}

	/** Make a chat the open one without moving the person: a reconnect, or the open chat was deleted. */
	private open(conversationId: string): void {
		this.wanted = conversationId;
		this.store.dispatch({ type: "select", conversationId });
		this.client.subscribe(conversationId);
		try {
			this.storage?.setItem(LAST_CONV_KEY, conversationId);
		} catch {
			/* private mode */
		}
	}

	submit(text: string, mode: "follow_up" | "steer" = "follow_up", attachments: UploadedAttachment[] = []): void {
		const id = this.state.currentId;
		if (!id || (!text.trim() && attachments.length === 0)) return;
		this.store.dispatch({ type: "restick" });
		if (this.state.conv?.detached) this.latest();
		this.client.submit(id, text, mode, attachments);
	}

	/** Forget a message that was not sent. Its files may be gone from the server: the typed text waits in the input again. */
	discard(requestId: string): void {
		const msg = this.state.outbox.find((m) => m.requestId === requestId);
		this.client.discard(requestId);
		if (msg?.attachments && msg.text) this.store.dispatch({ type: "applets", action: { type: "prefill", prefill: { conversationId: msg.conversationId, text: msg.text } } });
	}

	/** Scroll the open conversation to its bottom (where its approvals and the newest items are). */
	restick(): void {
		this.store.dispatch({ type: "restick" });
	}

	/** Scroll the open conversation to its active approval card, top first (the list stops following the bottom). */
	revealApproval(): void {
		this.store.dispatch({ type: "reveal_approval" });
	}

	/** Back from a window around an episode to the latest items: subscribing again brings a fresh snapshot. */
	latest(): void {
		this.restick();
		void this.refetchCurrent();
	}

	/** A fresh snapshot of the open conversation (it arrives before the ack): replaces whatever the local copy had become. */
	async refetchCurrent(): Promise<void> {
		if (this.state.currentId) await this.client.request({ type: "subscribe", conversationId: this.state.currentId });
	}

	/** "Reload this chat" after a crash: drops the older pages the reader had paged in, then takes a fresh snapshot of the latest. */
	async reloadAfterCrash(): Promise<void> {
		this.store.dispatch({ type: "drop_paged_window" });
		await this.refetchCurrent();
	}

	/** Scroll to where an episode starts: in the loaded items at once, else after loading the window around its first entry (`earlier` with `around`). */
	async jumpToEpisode(ep: EpisodeLandmark): Promise<void> {
		const conv = this.state.conv;
		if (!conv?.loaded) return;
		const target = episodeTarget(conv.items, ep, conv.hasEarlier, conv.detached === true);
		if (target !== undefined) {
			this.store.dispatch({ type: "jump", itemId: target });
			return;
		}
		const seq = ++this.aroundSeq;
		this.store.dispatch({ type: "around_requested", conversationId: conv.id, itemId: String(ep.firstEntryId), seq });
		const r = await this.client.request({
			type: "load_earlier",
			conversationId: conv.id,
			aroundId: String(ep.firstEntryId),
			endId: String(ep.lastEntryId + 1),
			limit: 60,
		});
		if (!r.ok) {
			this.store.dispatch({ type: "around_failed", conversationId: conv.id, seq });
		}
	}

	loadEarlier(): void {
		const conv = this.state.conv;
		if (!conv || !conv.loaded || !conv.hasEarlier || conv.loadingEarlier) return;
		// A window whose entries are all hidden has no item to page from: the server then reads back from the newest entry
		// and skips the hidden ones (`loadEarlier` in api/frames.ts).
		// After a page cut short with no items the server's cursor is older than the list's first item.
		const beforeId = conv.earlierBefore ?? conv.items[0]?.id ?? String(Number.MAX_SAFE_INTEGER);
		const ticket = ++this.earlierSeq;
		this.store.dispatch({ type: "earlier_requested", ticket });
		void this.client.request({ type: "load_earlier", conversationId: conv.id, beforeId, limit: 100 }).then((r) => {
			if (!r.ok) {
				this.store.dispatch({ type: "earlier_failed", conversationId: conv.id, ticket });
			}
		});
	}

	abort(): Promise<AckResult> {
		const id = this.state.currentId;
		if (!id) return Promise.resolve({ ok: false, error: "no_conversation" });
		return this.client.request({ type: "abort", conversationId: id });
	}

	continueRun(): Promise<AckResult> {
		const id = this.state.currentId;
		if (!id) return Promise.resolve({ ok: false, error: "no_conversation" });
		return this.client.request({ type: "continue", conversationId: id });
	}

	withdraw(queuedId: string): Promise<AckResult> {
		const id = this.state.currentId;
		if (!id) return Promise.resolve({ ok: false, error: "no_conversation" });
		return this.client.request({ type: "withdraw", conversationId: id, queuedId });
	}

	/** `choice`: on a first-contact card, the vault item the owner picked to log in with; `user`: the SSH user they typed there. */
	/** One answer for several parked calls (the batch card): the server answers every id. */
	approveBatch(approvalIds: readonly string[], decision: ApprovalDecision, note?: string): Promise<AckResult> {
		return this.client.request({ type: "approve", approvalId: approvalIds[0] ?? "", approvalIds: [...approvalIds], decision, ...(note ? { note } : {}) });
	}

	approve(approvalId: string, decision: ApprovalDecision, note?: string, choice?: string): Promise<AckResult> {
		return this.client.request({ type: "approve", approvalId, decision, ...(note ? { note } : {}), ...(choice ? { choice } : {}) });
	}

	revokeGrant(grantId: string): Promise<AckResult> {
		return this.client.request({ type: "grant_revoke", grantId });
	}

	reviewMemory(id: string, action: "promote" | "discard"): Promise<AckResult> {
		return this.client.request({ type: "memory_review_action", id, action });
	}

	/** Start a chat: private to its owner, or `visibility: "household"` for everyone in the home. A bare string is the title. */
	async newConversation(opts?: string | { title?: string; visibility?: ConversationVisibility }): Promise<AckOf<"new_conversation">> {
		const { title, visibility } = typeof opts === "string" ? { title: opts, visibility: undefined } : (opts ?? {});
		const r = await this.client.request({ type: "new_conversation", ...(title ? { title } : {}), ...(visibility === undefined ? {} : { visibility }) });
		if (r.ok && typeof r.data?.conversationId === "string") this.select(r.data.conversationId);
		return r;
	}

	compact(instructions?: string): Promise<AckResult> {
		const id = this.state.currentId;
		if (!id) return Promise.resolve({ ok: false, error: "no_conversation" });
		return this.client.request({ type: "compact", conversationId: id, ...(instructions ? { instructions } : {}) });
	}

	/** Seal the primary chat's finished work into an episode and clear its context (ack data `FoldAckData`). */
	fold(): Promise<AckOf<"fold">> {
		const id = this.state.currentId;
		if (!id) return Promise.resolve({ ok: false, error: "no_conversation" });
		return this.client.request({ type: "fold", conversationId: id }, 60_000);
	}

	reset(handoff?: string): Promise<AckResult> {
		const id = this.state.currentId;
		if (!id) return Promise.resolve({ ok: false, error: "no_conversation" });
		return this.client.request({ type: "reset", conversationId: id, ...(handoff ? { handoff } : {}) });
	}

	/**
	 * Unlock the vault. The password goes into one frame and is not kept here (the caller clears its field); the
	 * request is never re-sent automatically.
	 */
	unlockVault(password: string): Promise<AckResult> {
		return this.client.request({ type: "vault_unlock", password }, 60_000);
	}

	lockVault(): Promise<AckResult> {
		return this.client.request({ type: "vault_lock" });
	}

	/**
	 * Fill a saved login of the whole vault into the page of a conversation's browser. The ack comes at once (`asked`, or the
	 * `FillOutcome` of a request that ends at once, e.g. `locked`); how the fill ends is `fillResult` in the browser state.
	 */
	browserFill(conversationId: string): Promise<AckOf<"browser_fill">> {
		return this.client.request({ type: "browser_fill", conversationId });
	}

	/** Stop a conversation's browser. */
	browserStop(conversationId: string): Promise<AckResult> {
		return this.client.request({ type: "browser_stop", conversationId });
	}

	// ------------------------------------------------------------------ Settings → Vault

	vaultSettingsSave(patch: VaultSettingsPatch): Promise<AckResult> {
		return this.settingsRpc.saveVault(patch);
	}

	/**
	 * Log bw in with a Bitwarden personal API key. Both values go into one frame and are not kept here (the caller
	 * clears its fields); the request is never re-sent automatically.
	 */
	vaultLogin(clientId: string, clientSecret: string): Promise<AckResult> {
		return this.client.request({ type: "vault_login", clientId, clientSecret }, 120_000);
	}

	/**
	 * Log bw in with email + master password; `method` is the two-step provider to use if the account has one. The
	 * password goes into one frame and is not kept here (the caller clears its field); never re-sent automatically.
	 * Acks with a VaultLoginStep (`code`: bw waits for a code, send it with vaultLoginCode).
	 */
	vaultLoginPassword(email: string, password: string, method: VaultTwoFactorMethod): Promise<AckOf<"vault_login_password">> {
		return this.client.request({ type: "vault_login_password", email, password, method }, 150_000);
	}

	/** The two-step or new-device code the pending log in waits for (not kept here either). */
	vaultLoginCode(code: string): Promise<AckOf<"vault_login_code">> {
		return this.client.request({ type: "vault_login_code", code }, 150_000);
	}

	vaultLoginCancel(): Promise<AckResult> {
		return this.client.request({ type: "vault_login_cancel" }, 30_000);
	}

	vaultLogout(): Promise<AckResult> {
		return this.client.request({ type: "vault_logout" }, 60_000);
	}

	/** The names of the folders in the owner's Bitwarden vault (only while unlocked), for the Policy picker. */
	async vaultFolders(): Promise<{ ok: true; folders: string[] } | { ok: false; error: string }> {
		const r = await this.client.request({ type: "vault_folders" }, 60_000);
		if (!r.ok) return { ok: false, error: r.error };
		return { ok: true, folders: Array.isArray(r.data.folders) ? r.data.folders.filter((f): f is string => typeof f === "string") : [] };
	}

	/** Open or close the unlock dialog. */
	vaultDialog(open: boolean): void {
		this.store.dispatch({ type: "vault_dialog", open });
	}

	/** Web Push: the server key, then (un)subscribe this browser. */
	pushInfo(): Promise<AckOf<"push_info">> {
		return this.client.request({ type: "push_info" });
	}

	pushSubscribe(subscription: PushSubscriptionJson): Promise<AckResult> {
		return this.client.request({ type: "push_subscribe", subscription });
	}

	pushUnsubscribe(endpoint: string): Promise<AckResult> {
		return this.client.request({ type: "push_unsubscribe", endpoint });
	}

	// ------------------------------------------------------------------ Settings → Hosts

	/** Read the host key(s) an address presents; ack data `HostScanAckData` (nothing trusted yet). */
	hostScan(address: string, port: number, user?: string, name?: string): Promise<AckOf<"host_scan">> {
		return this.client.request({ type: "host_scan", address, port, ...(user ? { user } : {}), ...(name ? { name } : {}) }, 45_000);
	}

	/** Create or edit a host; `scanId` + the confirmed `fingerprint` when adding or moving it. */
	hostSave(name: string, fields: HostFields, options: { create?: boolean; scanId?: string; fingerprint?: string } = {}): Promise<AckOf<"host_save">> {
		return this.client.request({ type: "host_save", name, fields, ...options }, 45_000);
	}

	/** SSH-key items in the vault (names only), while it is unlocked. */
	hostVaultItems(): Promise<AckOf<"host_vault_items">> {
		return this.client.request({ type: "host_vault_items" }, 20_000);
	}

	/** The server's own public SSH key (identity none). */
	hostAgentKey(): Promise<AckOf<"host_agent_key">> {
		return this.client.request({ type: "host_agent_key" }, 20_000);
	}

	/** Settings → Hosts → Trusted host keys: direct targets' confirmed keys and remembered logins. */
	hostTrustList(): Promise<AckOf<"host_trust_list">> {
		return this.client.request({ type: "host_trust_list" });
	}

	hostTrustForget(address: string, port: number): Promise<AckOf<"host_trust_forget">> {
		return this.client.request({ type: "host_trust_forget", address, port });
	}

	// ------------------------------------------------------------------ Settings → Sub-agents and Runbooks

	/** Ack data: `RunbookReadAckData`. */
	runbookRead(name: string, source: "builtin" | "custom"): Promise<AckOf<"runbook_read">> {
		return this.client.request({ type: "runbook_read", name, source }, 20_000);
	}

	// ------------------------------------------------------------------ Settings → Memory

	/** One Settings → Memory frame (list, save, archive, restore, delete, approve); the screen lists again on `memory_changed`. */
	memoryRequest<F extends MemoryClientFrame>(frame: F): Promise<AckOf<F["type"]>> {
		return this.client.request(frame, 20_000);
	}

	// ------------------------------------------------------------------ the Settings dialog

	/**
	 * Open the Settings dialog on a section (null: on its menu). Opening a section asks the server for its view.
	 */
	settingsOpen(section: SettingsSectionId | null, focus?: string): void {
		this.store.dispatch({ type: "settings_open", section, ...(focus === undefined ? {} : { focus }) });
		if (section !== null) this.settingsRpc.loadSection(section);
		if (section === "applet_secrets") void this.applets.readSecrets();
	}

	settingsClose(): void {
		this.store.dispatch({ type: "settings_close" });
	}

	async observabilityTest(
		source: ObservabilitySourceId,
		values?: ObservabilityHttpSource | ObservabilityBeszelSource,
		secrets?: ObservabilitySecretInput,
	): Promise<{ ok: true; result: ObservabilityTestResult } | { ok: false; error: string }> {
		const r = await this.client.request(
			{
				type: "observability_test",
				source,
				...(values === undefined ? {} : { values }),
				...(secrets === undefined ? {} : { secrets }),
			},
			30_000,
		);
		return r.ok ? { ok: true, result: r.data } : { ok: false, error: r.error };
	}

	/** Settings → Observability, diagnostic logs: send one test record to the typed server. */
	async diagnosticsTest(values: ObservabilityHttpSource, secrets?: ObservabilitySecretInput): Promise<{ ok: true; result: DiagnosticsTestResult } | { ok: false; error: string }> {
		const r = await this.client.request({ type: "diagnostics_test", values, ...(secrets === undefined ? {} : { secrets }) }, 30_000);
		return r.ok ? { ok: true, result: r.data } : { ok: false, error: r.error };
	}

	// ------------------------------------------------------------------ the generic settings RPC

	loadSettings(section: RpcSettingsSectionId): Promise<AckResult> {
		return this.settingsRpc.load(section);
	}

	/** Save one section against the revision its screen was built on (and its secrets / `reset: true`); the ack's view is adopted at once. */
	saveSettings(section: RpcSettingsSectionId, revision: number, opts: { values?: unknown; secrets?: Record<string, string | null>; reset?: boolean }): Promise<AckResult> {
		return this.settingsRpc.save(section, revision, opts);
	}

	/** Settings → Packages: install, update and remove a package; the ack carries the new `packages` view. */
	packageInstall(source: string): Promise<AckResult> {
		return this.settingsRpc.packageRequest({ type: "package_install", source }, 310_000);
	}

	packageUpdate(id: string): Promise<AckResult> {
		return this.settingsRpc.packageRequest({ type: "package_update", id }, 310_000);
	}

	packageRemove(id: string): Promise<AckResult> {
		return this.settingsRpc.packageRequest({ type: "package_remove", id }, 30_000);
	}

	/** The system prompt of a variant (`main`, `unattended`, `role:<name>`), as the server renders it right now. */
	async promptGet(variant: string): Promise<{ ok: true; view: PromptView } | { ok: false; error: string }> {
		const r = await this.client.request({ type: "prompt_get", variant }, 20_000);
		return r.ok ? { ok: true, view: r.data } : { ok: false, error: r.error };
	}

	// ------------------------------------------------------------------ conversations: rename, archive

	/** Delete a chat with its sub-agents for good, or (`allArchived`) every archived chat. The ack data is a `DeleteChatsAck`. */
	async conversationDelete(target: { conversationId: string } | { allArchived: true }): Promise<AckOf<"conversation_delete">> {
		const r = await this.client.request({ type: "conversation_delete", ...target }, 60_000);
		// The open chat went (this client deleted it): move to Main at once; the `conversations` broadcast confirms it.
		if (r.ok && r.data && typeof r.data === "object" && !Array.isArray(r.data)) {
			const deleted = r.data.deleted;
			const s = this.store.get();
			const fallback = primaryConvId(s) ?? s.rootConversationId;
			if (Array.isArray(deleted) && s.currentId !== undefined && fallback !== undefined && deleted.includes(s.currentId)) {
				this.open(fallback);
			}
		}
		return r;
	}

	/**
	 * Fork a chat (`private`: a household one, into a private chat of one's own), or (`entryId`: a typed message) rewind
	 * to just before it, and open the copy. A rewound message waits in the copy's input; it is not sent.
	 */
	async conversationCopy(conversationId: string, { entryId, ...fork }: { entryId?: string; private?: true } = {}): Promise<AckOf<"conversation_fork" | "conversation_rewind">> {
		const r = await this.client.request(entryId === undefined ? { type: "conversation_fork", conversationId, ...fork } : { type: "conversation_rewind", conversationId, entryId }, 60_000);
		if (!r.ok || typeof r.data?.conversationId !== "string") return r;
		this.select(r.data.conversationId);
		if ("text" in r.data) {
			// The rewound message's files wait with its text; a picture is previewed from where it was sent.
			const attachments = r.data.attachments?.map((a, i) => (a.kind === "image" ? { ...a, preview: appPath(attachmentPath(conversationId, entryId!, i)) } : a));
			this.store.dispatch({ type: "applets", action: { type: "prefill", prefill: { conversationId: r.data.conversationId, text: r.data.text, ...(attachments ? { attachments } : {}) } } });
		}
		return r;
	}

	/** Rename (`title`, "" = automatic) and/or archive/restore a conversation. Refusals come back as the ack error. */
	conversationUpdate(conversationId: string, change: Omit<Extract<ClientFrame, { type: "conversation_update" }>, "type" | "reqId" | "conversationId">): Promise<AckResult> {
		return this.client.request({ type: "conversation_update", conversationId, ...change });
	}

	// ------------------------------------------------------------------ Settings → MCP servers

	/** A package install runs on the daemon for up to ten minutes before it answers; every other save is quick. */
	mcpSave(draft: McpServerDraft): Promise<AckResult> {
		return this.client.request({ type: "mcp_save", draft }, draft.source ? 600_000 : 30_000);
	}

	/** Change only a saved server's tool trust; nothing else of it is sent. */
	mcpSetTrust(name: string, trust: McpTrustMode): Promise<AckResult> {
		return this.client.request({ type: "mcp_trust", name, trust }, 30_000);
	}

	mcpRemove(name: string): Promise<AckResult> {
		return this.client.request({ type: "mcp_remove", name }, 30_000);
	}

	/** `target` "household": the "Available in household chats" switch instead of the server's own on/off. */
	mcpEnable(name: string, enabled: boolean, target?: "household"): Promise<AckResult> {
		return this.client.request({ type: "mcp_enable", name, enabled, ...(target ? { for: target } : {}) }, 30_000);
	}

	/** Start signing in to an OAuth server (ack data `McpSignInResult.startPath`), or finish with the pasted address (`redirectUrl`; ack `signedIn`). */
	mcpSignIn(server: string, redirectUrl?: string, options?: { paste?: boolean }): Promise<AckOf<"mcp_signin">> {
		return this.client.request(
			{ type: "mcp_signin", server, ...(redirectUrl !== undefined ? { redirectUrl } : {}), ...(options?.paste ? { paste: true } : {}) },
			30_000,
		);
	}

	/** Sign out of one OAuth server (only the signed-in person's own tokens). */
	mcpSignOut(server: string): Promise<AckResult> {
		return this.client.request({ type: "mcp_signout", server }, 30_000);
	}

	/** Ack data is `McpTestResult`. */
	mcpTest(target: { name: string } | { draft: McpServerDraft }): Promise<AckOf<"mcp_test">> {
		return this.client.request({ type: "mcp_test", ...target }, 45_000);
	}

	// ------------------------------------------------------------------ Settings → Models

	/** Ask for the models view unless that request is already out (the Models screen's first load and its Retry). */
	loadModels(): Promise<AckResult> {
		return this.settingsRpc.loadModels();
	}

	/** Ask for the MCP servers view unless that request is already out. */
	loadMcp(): Promise<AckResult> {
		return this.settingsRpc.loadMcp();
	}

	async refreshModels(): Promise<AckResult> {
		return this.settingsRpc.refreshModels();
	}

	/** Save (non-empty) or remove (null) a built-in provider's key. The key is sent once and not kept. */
	async setModelKey(provider: string, key: string | null): Promise<AckOf<"model_key">> {
		return this.settingsRpc.adoptModelsView(await this.client.request({ type: "model_key", provider, key, ...this.modelsRev() }, 30_000));
	}

	/** Connect a custom endpoint (validate, discover, save). Ack data is `EndpointSaveAckData`. */
	async saveEndpoint(endpoint: EndpointDraft): Promise<AckOf<"endpoint_save">> {
		return this.settingsRpc.adoptEndpointSave(await this.client.request({ type: "endpoint_save", endpoint, ...this.modelsRev() }, 45_000));
	}

	async saveEndpointLimits(endpointId: string, pins: Record<string, EndpointModelPins>): Promise<AckOf<"endpoint_limits">> {
		return this.settingsRpc.adoptModelsView(await this.client.request({ type: "endpoint_limits", endpointId, pins, ...this.modelsRev() }));
	}

	async deleteEndpoint(endpointId: string): Promise<AckOf<"endpoint_delete">> {
		return this.settingsRpc.adoptModelsView(await this.client.request({ type: "endpoint_delete", endpointId, ...this.modelsRev() }));
	}

	async selectModel(choice: ModelChoice): Promise<AckOf<"model_select">> {
		return this.settingsRpc.adoptModelsView(await this.client.request({ type: "model_select", choice, ...this.modelsRev() }, 30_000));
	}

	/** A minimal real request to the provider. Ack data is `ModelTestResult`. */
	async testModel(provider: string, modelId?: string): Promise<{ ok: true; result: ModelTestResult } | { ok: false; error: string }> {
		const r = await this.client.request({ type: "model_test", provider, ...(modelId ? { modelId } : {}) }, 45_000);
		return r.ok ? { ok: true, result: r.data } : { ok: false, error: r.error };
	}

	private modelsRev(): { revision?: number } {
		const revision = this.state.models?.revision;
		return revision === undefined ? {} : { revision };
	}

	/** Ack data is `HostTrustAckData` (every key the host presented, preferred one first). */
	hostTrust(host: string, action: "scan" | "accept", fingerprint?: string): Promise<AckOf<"host_trust">> {
		return this.client.request({ type: "host_trust", host, action, ...(fingerprint ? { fingerprint } : {}) }, 30_000);
	}

	/** Owner: remove a host (forgets its host key). */
	hostRemove(host: string) {
		return this.client.request({ type: "host_update", host, remove: true }, 30_000);
	}
}
