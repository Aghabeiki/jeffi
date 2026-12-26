/** The mock's request handling: one frame from a client socket, answered like the server does (acks, snapshots, settings, hosts, approvals...). */
import { mayChangeChatModel, missingModelText, type HostTrustAckData } from "@jeffi/shared/protocol";
import type { ClientFrame, ConversationSummary, HostInfo, HostScanAckData, Json } from "@jeffi/shared/protocol";
import { SCENARIOS } from "./scenarios.ts";
import { MockModels } from "./models.ts";
import { MockMemory } from "./memory.ts";
import { foldConversation } from "./episodes.ts";
import { answeredApprovalIds, standingGrant } from "./approvals.ts";
import { MockMcp } from "./mcp.ts";
import { MockPackages } from "./packages.ts";
import { MockVaultSettings } from "./vault-settings.ts";
import { isMockBrowserFrame } from "./browser.ts";
import { emptyMockLive, nextId } from "./world.ts";
import { startRun } from "./runs.ts";
import type { MockServer, MockSocket } from "./server.ts";

const MOCK_HOST_FP = "SHA256:q7Kx3v1mZ8u0FhVb4nT2s9yWcRj6LpEoA5dG1iH8kN0";

export function receiveFrame(server: MockServer, sock: MockSocket, frame: ClientFrame): void {
	if (sock.closed) return;
	const ack = (data?: Json) => frame.reqId && sock.deliver({ type: "ack", reqId: frame.reqId, ok: true, ...(data !== undefined ? { data } : {}) });
	const nack = (error: string) => frame.reqId && sock.deliver({ type: "ack", reqId: frame.reqId, ok: false, error });
	const loadKey = frame.type === "settings_get" ? frame.section : frame.type === "mcp_get" ? "mcp" : frame.type === "models_get" ? "models" : frame.type === "memory_list" ? "memory" : frame.type === "applet_list" ? "applets" : frame.type === "applet_secret_list" ? "secrets" : undefined;
	const failing = loadKey === undefined ? undefined : server.opts.failLoad?.get(loadKey);
	if (loadKey !== undefined && failing !== undefined && failing > 0) {
		server.opts.failLoad!.set(loadKey, failing - 1);
		return void nack(`${loadKey} could not be loaded (forced by the mock: failLoad)`);
	}
	const applet = server.applets.handle(frame, server.opts.userId ?? 1);
	if (applet) {
		if (applet.error !== undefined) return void nack(applet.error);
		ack(applet.data);
		if (applet.changed) server.broadcast({ type: "applets_changed" });
		return;
	}
	switch (frame.type) {
		case "subscribe": {
			const c = server.convs.get(frame.conversationId);
			if (!c) return void nack("not_found");
			sock.sub = frame.conversationId;
			const page = 120;
			sock.deliver({
				type: "snapshot",
				conversationId: c.summary.id,
				items: c.items.slice(-page),
				hasEarlier: c.items.length > page,
				live: c.live,
				...(c.summary.isPrimary ? { episodes: server.episodes } : {}),
			});
			sock.deliver({ type: "approvals", approvals: [...server.approvals.values()].map((p) => p.req) });
			return void ack();
		}
		case "unsubscribe":
			if (sock.sub === frame.conversationId) sock.sub = null;
			return void ack();
		case "load_earlier": {
			const c = server.convs.get(frame.conversationId);
			if (!c) return void nack("not_found");
			// With `aroundId` (an episode jump): starts a little before that entry and, like the server, runs through `endId` (the episode's end).
			const around = "aroundId" in frame ? c.items.findIndex((i) => i.id === frame.aroundId) : -1;
			const idx = c.items.findIndex((i) => i.id === ("endId" in frame ? frame.endId : frame.beforeId));
			const start = around >= 0 ? Math.max(0, around - 10) : Math.max(0, (idx < 0 ? 0 : idx) - (frame.limit ?? 100));
			const end = around >= 0 ? Math.min(c.items.length, Math.max(start + (frame.limit ?? 100), idx + 1)) : idx < 0 ? 0 : idx;
			setTimeout(() => {
				sock.deliver({ type: "earlier", conversationId: c.summary.id, items: c.items.slice(start, end), hasEarlier: start > 0, ...(around >= 0 ? { around: true } : {}) });
				ack();
			}, 350);
			return;
		}
		case "submit": {
			const c = server.convs.get(frame.conversationId);
			if (!c) return void nack("not_found");
			const own = c.summary.ownModel;
			if (own && !server.models.chatModels().catalog.some((m) => m.provider === own.provider && m.id === own.modelId)) {
				return void nack(`no_model: ${missingModelText(own.name, mayChangeChatModel(c.summary, server.person))}`);
			}
			const known = server.seenRequests.get(frame.requestId);
			if (known) return void ack({ submissionId: known });
			const submissionId = nextId();
			server.seenRequests.set(frame.requestId, submissionId);
			ack({ submissionId });
			const text = frame.text.trim();
			if (/^disconnect\b/i.test(text)) {
				setTimeout(() => server.dropAll(6000), 200);
				return;
			}
			if (c.live.status === "running" || c.live.status === "waiting_approval") {
				c.live.queue.push({ id: nextId(), text, mode: frame.mode ?? "follow_up", requestId: frame.requestId });
				server.touch(c.summary.id);
				return;
			}
			startRun(server, c.summary.id, text, undefined, true, frame.requestId);
			return;
		}
		case "abort": {
			const run = server.runs.get(frame.conversationId);
			if (run) run.abort();
			return void ack();
		}
		case "continue": {
			const c = server.convs.get(frame.conversationId);
			if (!c) return void nack("not_found");
			if (server.runs.has(c.summary.id)) return void nack("busy");
			ack({ submissionId: nextId() });
			const sc = SCENARIOS.find((s) => s.name === "retry-ok")!;
			startRun(server, c.summary.id, "", sc, false);
			return;
		}
		case "new_conversation": {
			const id = `chat-${nextId()}`;
			const summary: ConversationSummary = { id, kind: "chat", title: frame.title ?? "New conversation", status: "idle", updatedAt: Date.now(), ownerUserId: server.opts.userId ?? 1, ...(frame.visibility === "household" ? { visibility: "household" as const } : {}) };
			server.addConv({ summary, items: [], live: emptyMockLive() });
			server.order = [id, ...server.order.filter((x) => x !== id)];
			server.pushConversations();
			return void ack({ conversationId: id });
		}
		case "withdraw": {
			const c = server.convs.get(frame.conversationId);
			if (!c) return void nack("not_found");
			const before = c.live.queue.length;
			c.live.queue = c.live.queue.filter((q) => q.id !== frame.queuedId);
			if (c.live.queue.length === before) return void nack("not_found");
			server.touch(c.summary.id);
			return void ack({ result: "aborted" });
		}
		case "approve": {
			const lead = server.approvals.get(frame.approvalId);
			if (!lead) return void nack("approval is no longer pending (expired or answered)");
			const g = frame.decision === "allow_conversation" ? lead.req.grant : undefined;
			for (const id of answeredApprovalIds(server.approvals, lead.req, frame.approvalIds ?? [frame.approvalId], g !== undefined)) {
				const p = server.approvals.get(id), c = server.convs.get(p?.req.conversationId ?? "");
				if (!p) continue;
				clearTimeout(p.timer), server.approvals.delete(id);
				if (c) c.live.approvals = c.live.approvals.filter((a) => a.id !== id), server.touch(c.summary.id);
				p.resolve({ decision: frame.decision, note: frame.note });
				if (id === "appr-latency-1") server.resolveLatencyApproval(frame.decision, frame.note);
			}
			server.pushApprovals();
			if (g) server.broadcast({ type: "grants", grants: (server.grants = [...server.grants, standingGrant(`grant-${nextId()}`, lead.req, g, Date.now())]) });
			return void ack({ result: "delivered" });
		}
		case "compact": {
			const c = server.convs.get(frame.conversationId);
			if (!c) return void nack("not_found");
			if (c.items.length < 4) return void nack("nothing to compact yet: the conversation is shorter than what compaction keeps verbatim");
			ack({ taskId: nextId() });
			c.live.compacting = true;
			server.touch(c.summary.id);
			setTimeout(() => {
				c.live.compacting = false;
				c.live.contextUsed = 0.06;
				server.appendItems(c.summary.id, [
					{ type: "notice", id: nextId(), at: Date.now(), level: "info", code: "compaction", text: `Conversation compacted: ${c.items.length} entries summarised (≈38k → 4.1k tokens).${frame.instructions ? ` Focus: ${frame.instructions}` : ""}` },
				]);
				server.touch(c.summary.id);
			}, 1800);
			return;
		}
		case "fold": {
			const c = server.convs.get(frame.conversationId);
			if (!c?.summary.isPrimary) return void nack("only a primary chat folds into episodes");
			const r = foldConversation(c.items, Date.now());
			if (r.item && r.episode) {
				server.episodes.push(r.episode);
				server.appendItems(c.summary.id, [r.item]);
				server.broadcast({ type: "episodes", conversationId: c.summary.id, episodes: server.episodes }, c.summary.id);
			}
			return void ack(r.ack as unknown as Json);
		}
		case "reset": {
			const c = server.convs.get(frame.conversationId);
			if (!c) return void nack("not_found");
			ack();
			c.live.contextUsed = 0.02;
			server.appendItems(c.summary.id, [
				{ type: "notice", id: nextId(), at: Date.now(), level: "info", code: "reset", text: `Context reset.${frame.handoff ? ` Handoff: ${frame.handoff}` : ""}` },
			]);
			server.touch(c.summary.id);
			return;
		}
		case "vault_unlock": {
			const password = frame.password;
			setTimeout(() => {
				if (password === "wrong") {
					server.setVault({ lastError: "Wrong master password." });
					return void nack("Wrong master password.");
				}
				server.setVault({ state: "unlocked", lockAt: Date.now() + 8 * 3_600_000, lastError: undefined, waiting: [] });
				for (const w of [...server.vaultWaiters]) w();
				ack();
			}, 600);
			return;
		}
		case "grant_revoke": {
			if (!server.grants.some((g) => g.id === frame.grantId)) return void nack("no such standing approval (it ended or was revoked)");
			server.grants = server.grants.filter((g) => g.id !== frame.grantId);
			server.broadcast({ type: "grants", grants: server.grants });
			return void ack();
		}
		case "memory_review_action": {
			if (!server.review.some((r) => r.id === frame.id)) return void nack("no such unverified entry");
			server.review = server.review.filter((r) => r.id !== frame.id);
			server.broadcast({ type: "memory_review", items: server.review });
			return void ack();
		}
		case "vault_lock":
			server.setVault({ state: "locked", lockAt: undefined });
			return void ack();
		case "push_info":
			return void ack({ publicKey: "BMockVapidPublicKey-not-a-real-key", subscriptions: server.pushSubscriptions.size });
		case "push_subscribe":
			server.pushSubscriptions.add(frame.subscription.endpoint);
			return void ack();
		case "push_unsubscribe":
			server.pushSubscriptions.delete(frame.endpoint);
			return void ack();
		case "host_trust": {
			const h = server.hosts.find((x) => x.name === frame.host);
			if (!h) return void nack("unknown_host");
			if (frame.action === "scan") {
				const data: HostTrustAckData = {
					host: h.name,
					keys: [
						{ fingerprint: "SHA256:q7Kx3v1mZ8u0FhVb4nT2s9yWcRj6LpEoA5dG1iH8kN0", keyType: "ED25519", bits: 256 },
						{ fingerprint: "SHA256:Zr0m4kQ2v8XyB1nT5sLd9wPc3Hf7Ja6Ue0Gi2Ko4Mq8", keyType: "ECDSA", bits: 256 },
					],
					fingerprint: "SHA256:q7Kx3v1mZ8u0FhVb4nT2s9yWcRj6LpEoA5dG1iH8kN0",
					keyType: "ED25519",
				};
				setTimeout(() => ack(data as unknown as Json), 700);
				return;
			}
			if (!frame.fingerprint) return void nack("fingerprint_required");
			ack();
			server.setHost(h.name, { status: "connecting" });
			setTimeout(() => server.setHost(h.name, { status: "connected", platform: "linux/amd64" }), 1200);
			return;
		}
		// Settings → Hosts (like the server's src/api/hosts-api.ts, without SSH).
		case "host_update": {
			const h = server.hosts.find((x) => x.name === frame.host);
			if (!h) return void nack(`unknown host ${frame.host}`);
			server.hosts = server.hosts.filter((x) => x.name !== frame.host);
			server.broadcast({ type: "hosts", hosts: server.hosts });
			return void ack();
		}
		case "host_scan": {
			if (!frame.address || /[\s@/]/.test(frame.address)) return void nack("address: a plain IP address or DNS name (the user goes in user)");
			const scanId = `scan-${Date.now()}`;
			server.hostScans.set(scanId, `${frame.address}:${frame.port ?? 22}`);
			const data: HostScanAckData = { scanId, target: `${frame.user ? `${frame.user}@` : ""}${frame.address}:${frame.port ?? 22}`, keys: [{ fingerprint: MOCK_HOST_FP, keyType: "ED25519", bits: 256 }] };
			setTimeout(() => ack(data as unknown as Json), 500);
			return;
		}
		case "host_save": {
			const f = frame.fields;
			const existing = server.hosts.find((x) => x.name === frame.name);
			const moved = !existing || existing.address !== f.address || (existing.port ?? 22) !== f.port;
			if (frame.create && existing) return void nack(`a host named "${frame.name}" is already in the inventory`);
			if (!frame.create && !existing) return void nack(`unknown host ${frame.name}`);
			if (moved && (!frame.scanId || server.hostScans.get(frame.scanId) !== `${f.address}:${f.port}`)) return void nack("scan the host key first (the scan is missing or older than 15 minutes)");
			if (moved && frame.fingerprint !== MOCK_HOST_FP) return void nack("confirm the host key fingerprint the scan showed");
			const info: HostInfo = {
				...(existing ?? { tags: [], status: "connecting" as const, provenance: "owner-ui", createdAt: Date.now() }),
				name: frame.name,
				target: `${f.user ? `${f.user}@` : ""}${f.address}:${f.port}`,
				tier: f.tier,
				address: f.address,
				port: f.port,
				user: f.user,
				identity: f.identity,
				privilegedUser: f.privilegedUser,
				agentKeyReads: f.agentKeyReads,
				notes: f.notes,
				fingerprints: moved ? [MOCK_HOST_FP] : existing?.fingerprints,
				updatedAt: Date.now(),
			};
			server.hosts = existing ? server.hosts.map((x) => (x.name === frame.name ? info : x)) : [...server.hosts, info];
			server.broadcast({ type: "hosts", hosts: server.hosts });
			if (moved) setTimeout(() => server.setHost(frame.name, { status: "connected", platform: "linux/amd64" }), 900);
			return void ack({ host: frame.name });
		}
		case "host_vault_items":
			return void ack({ state: server.vault.state === "unlocked" ? "unlocked" : server.vault.state === "locked" ? "locked" : "absent", items: server.vault.state === "unlocked" ? [{ id: "0b6f3a52-1c1e-4a55-9d0a-6f5c1f0d7a01", name: "ssh-infra", kind: "key" }, { id: "5d2f8c1e-77aa-4b0e-8f21-3c9d4e6a1b02", name: "rig-admin", kind: "key" }, { id: "9e4a7b33-2d10-4c6f-a1b8-7e5f0c2d3a03", name: "nas login", kind: "password" }] : [] });
		case "host_agent_key":
			return void ack({ publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockJeffiPublicKeyOnlyForTheUiMockxxx jeffi" });
		case "host_trust_list":
			return void ack({ targets: server.trusted } as unknown as Json);
		case "host_trust_forget": {
			const before = server.trusted.length;
			server.trusted = server.trusted.filter((t) => !(t.address === frame.address && t.port === frame.port));
			return void (server.trusted.length === before ? nack(`nothing is trusted for ${frame.address}:${frame.port}`) : ack({ forgotten: true }));
		}
		case "conversation_delete": {
			// Like the server: a chat goes with its sub-agents; refused while running or waiting (Main never goes).
			const doomed = frame.allArchived === true ? [...server.convs.values()].filter((c) => c.summary.archived === true && c.summary.kind !== "subagent" && c.summary.id !== "main").map((c) => c.summary.id) : [String(frame.conversationId ?? "")];
			const result: { deleted: string[]; skipped: { id: string; title: string; reason: string }[] } = { deleted: [], skipped: [] };
			for (const id of doomed) {
				const c = server.convs.get(id);
				if (!c) return void nack(`unknown conversation ${id}`);
				if (id === "main") return void nack("Main can't be deleted: it is the owner's primary chat");
				if (c.summary.locked === true) {
					const reason = "This chat is locked. Unlock it first, then delete.";
					if (frame.allArchived !== true) return void nack(reason);
					result.skipped.push({ id, title: c.summary.title, reason });
					continue;
				}
				if (c.summary.kind === "subagent") return void nack("A sub-agent chat is deleted together with the chat that started it");
				const group = [c, ...[...server.convs.values()].filter((o) => o.summary.parentId === id)];
				const busy = group.find((g) => g.live.status === "running" || g.live.status === "waiting_approval");
				if (busy) {
					const reason = `Stop the run first: ${busy === c ? "this chat" : `its sub-agent “${busy.summary.title}”`} ${busy.live.status === "running" ? "is still running" : "has a pending approval"}.`;
					if (frame.allArchived !== true) return void nack(reason);
					result.skipped.push({ id, title: c.summary.title, reason });
					continue;
				}
				for (const g of group) {
					server.removeConv(g.summary.id);
					result.deleted.push(g.summary.id);
				}
			}
			server.pushConversations();
			return void ack(result as unknown as Json);
		}
		case "conversation_fork":
		case "conversation_rewind": {
			// Like the server: a full copy, or one up to just before the message rewound to, whose text goes back to the input.
			const c = server.convs.get(frame.conversationId);
			if (!c) return void nack("not_found");
			if (c.summary.kind !== "chat" || c.summary.voice) return void nack("Voice and sub-agent chats can't be forked or rewound.");
			if (c.live.status === "running" || c.live.status === "waiting_approval") return void nack("This chat is busy: let the turn, its approvals and queued messages finish first.");
			if (server.opts.seed === "copy-fails") return void nack("the disk is full");
			const goesPrivate = frame.type === "conversation_fork" && frame.private === true;
			if (goesPrivate && c.summary.visibility !== "household") return void nack("This chat is private already.");
			const me = server.opts.userId ?? 1;
			const cut = frame.type === "conversation_rewind" ? c.items.findIndex((i) => i.id === frame.entryId) : c.items.length;
			const at = c.items[cut];
			if (frame.type === "conversation_rewind" && at?.type !== "user") return void nack("A chat can only be rewound to a message a person typed.");
			const id = `chat-${nextId()}`;
			const summary: ConversationSummary = { ...c.summary, id, title: `${c.summary.title} (${goesPrivate ? "private" : "copy"})`, isPrimary: undefined, locked: undefined, updatedAt: Date.now(), ...(goesPrivate ? { visibility: "private" as const, ownerUserId: me } : {}) };
			server.addConv({ summary, items: c.items.slice(0, cut).map((i) => (goesPrivate && i.type === "user" && i.author?.userId === me ? { ...i, author: undefined } : i)), live: { ...emptyMockLive(), contextUsed: c.live.contextUsed } });
			server.order = [id, ...server.order.filter((x) => x !== id)];
			server.pushConversations();
			return void ack({ conversationId: id, ...(at?.type === "user" ? { text: at.text } : {}) });
		}
		case "conversation_update": {
			const c = server.convs.get(frame.conversationId); // like the server: rename / archive / restore / visibility
			if (!c) return void nack("not_found");
			if (frame.archived === true) {
				if (frame.conversationId === "main") return void nack("Main can't be archived: it is the owner's primary chat");
				if (c.live.status === "running") return void nack("This conversation is running: stop it or let it finish, then archive.");
				if (c.live.status === "waiting_approval") return void nack("This conversation has a pending approval: answer it first, then archive.");
			}
			if (typeof frame.locked === "boolean") {
				if (frame.conversationId === "main" || c.summary.isPrimary || c.summary.kind !== "chat") return void nack("a primary chat or a sub-agent can't be locked: it can't be deleted anyway");
				if (c.summary.ownerUserId !== (server.opts.userId ?? 1)) return void nack("only the person who started this chat can lock or unlock it");
				c.summary = { ...c.summary, locked: frame.locked || undefined };
			}
			if (frame.visibility !== undefined && frame.visibility !== (c.summary.visibility ?? "private")) {
				if (c.summary.isPrimary || frame.conversationId === "main") return void nack("only a chat other than Main can be shared with the household");
				if (c.items.length > 0) return void nack(frame.visibility === "household" ? "only an empty chat can be shared with the household" : "a household chat with messages stays shared");
				c.summary = { ...c.summary, visibility: frame.visibility };
			}
			if (frame.model !== undefined || frame.thinking !== undefined) {
				if (!mayChangeChatModel(c.summary, server.person)) return void nack("you can't change the model of this chat");
				if (frame.model !== undefined) {
					const picked = server.models.chatModels().catalog.find((m) => m.provider === frame.model?.provider && m.id === frame.model?.modelId);
					c.summary = { ...c.summary, ownModel: picked && { provider: picked.provider, modelId: picked.id, name: picked.name } };
				}
				if (frame.thinking !== undefined) c.summary = { ...c.summary, ownThinking: frame.thinking ?? undefined };
			}
			if (typeof frame.title === "string") {
				const title = frame.title.replace(/\s+/g, " ").trim().slice(0, 120);
				c.summary = { ...c.summary, title: title || "New conversation", renamed: title !== "" || undefined };
			}
			if (typeof frame.archived === "boolean") c.summary = { ...c.summary, archived: frame.archived || undefined, archivedAt: frame.archived ? Date.now() : undefined };
			server.pushConversations();
			return void ack();
		}
		case "observability_test":
			return void setTimeout(() => ack({ source: frame.source, ok: true, message: "reachable (the mock does not call out)", ms: 42 } as unknown as Json), 300 * (server.opts.speed ?? 1));
		case "diagnostics_test": {
			// What is typed picks the answer: a token with "wrong" is refused, an address with "down" never answers.
			const answer = frame.secrets?.token?.includes("wrong")
				? { ok: false, status: 401, body: "Unauthorized: unknown token", error: "Unauthorized", ms: 31 }
				: frame.values?.url.includes("down")
					? { ok: false, error: "connect ECONNREFUSED 192.168.1.20:9428", ms: 8300 }
					: { ok: true, ms: 38 };
			return void setTimeout(() => ack(answer as unknown as Json), 300 * (server.opts.speed ?? 1));
		}
		case "settings_get": {
			const view = server.settings.get(frame.section);
			if (!view) return void nack(`unknown settings section ${frame.section}`);
			return void ack(view as unknown as Json);
		}
		case "settings_save":
			if (frame.section === "vault") return server.vaultSettings.save(frame, ack as (data?: Json) => void, nack as (error: string) => void, (f) => server.broadcast(f));
			return server.settings.save(frame, ack as (data?: Json) => void, nack as (error: string) => void, (f) => server.broadcast(f));
		case "prompt_get":
			return void setTimeout(() => ack(server.settings.prompt(frame.variant ?? "main") as unknown as Json), 150);
		case "runbook_read": {
			const book = server.settings.readRunbook(frame.name, frame.source);
			if (!book) return void nack(`no ${frame.source} runbook named ${frame.name}`);
			return void ack(book);
		}
		default:
			if (MockVaultSettings.handles(frame)) return server.vaultSettings.receive(frame, ack as (data?: Json) => void, nack as (error: string) => void, (f) => server.broadcast(f));
			if (MockMemory.handles(frame)) return server.memory.receive(frame, ack as (data?: Json) => void, nack as (error: string) => void, (f) => server.broadcast(f));
			if (isMockBrowserFrame(frame)) return server.browser.receive(frame, sock, (data) => void ack(data), (e) => void nack(e));
			if (MockMcp.handles(frame)) return server.mcp.receive(frame, ack as (data?: Json) => void, nack as (error: string) => void, (f) => server.broadcast(f));
			if (MockModels.handles(frame)) return server.models.receive(frame, ack as (data?: Json) => void, nack as (error: string) => void);
			if (MockPackages.handles(frame)) return server.settings.packages.receive(frame, ack as (data?: Json) => void, nack as (error: string) => void, (view) => server.broadcast({ type: "settings_view", view }));
	}
}
