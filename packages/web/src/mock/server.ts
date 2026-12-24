/**
 * Dev-only in-browser server: speaks the same frames as the real server over a
 * fake socket, so the real Client (reconnect, outbox, acks) runs unchanged.
 *
 * URL knobs (with `?mock`):
 *   scenario=<name>   start a scenario on load (see SCENARIOS)
 *   freeze=<label>    stop a scenario at a labelled step (for screenshots)
 *   down              refuse every connection (disconnected state)
 *   seed=long         open with a 600-item transcript
 *   seed=home         a home without servers: no hosts, no vault, chats about the house, only good applet runs (home.ts)
 *   seed=copy         fork and rewind: the chat `chat-evening` (`copy-busy`: it is running; `copy-fails`: no copy can be made)
 *   drafts=<knob>     two chats with an applet draft, new and update (applets-drafts.ts)
 *   conv=<id>         initial conversation (handled by the app)
 *   failLoad=a,b:1    a section's first load fails (settings_get section, `mcp`, `models`, `memory`); `:n` fails only the first n tries, so Retry works then
 */
import { HEARTBEAT_INTERVAL_MS, type TrustedTargetInfo } from "@jeffi/shared/protocol";
import type { AgentInfo, ApprovalDecision, ApprovalRequest, ClientFrame, ConversationSummary, EpisodeLandmark, GrantInfo, HostInfo, Item, ReviewItem, ServerFrame, ToolCall, VaultStatus } from "@jeffi/shared/protocol";
import type { SocketLike } from "../state/client.ts";
import { MockApplets, type MockAppletsKnob, type MockDraftsKnob } from "./applets.ts";
import { draftChats } from "./applets-drafts.ts";
import { SCENARIOS } from "./scenarios.ts";
import { type PendingApproval, type Run, startRun, TIERS } from "./runs.ts";
import { receiveFrame } from "./rpc-handlers.ts";
import { MockModels } from "./models.ts";
import { MOCK_AGENT_HA } from "./ha.ts";
import { MockMemory } from "./memory.ts";
import { seedHome } from "./home.ts";
import { seedEpisodeTimeline } from "./episodes.ts";
import { MockMcp } from "./mcp.ts";
import { MockSettings } from "./settings.ts";
import { MockVaultSettings } from "./vault-settings.ts";
import { MockBrowser } from "./browser.ts";
import { MOCK_MODEL, copyChat, emptyMockLive, longTranscript, type MockConversation, nextId, seedConversations, seedHosts } from "./world.ts";

export interface MockOptions {
	scenario?: string;
	freeze?: string;
	down?: boolean;
	seed?: string;
	applets?: MockAppletsKnob;
	drafts?: MockDraftsKnob;
	userId?: number;
	/** Multiplies every delay (screenshots use small values). */
	speed?: number;
	/** Loads that fail, by section, with how many tries still fail (Infinity: every one). */
	failLoad?: Map<string, number>;
}

export class MockSocket implements SocketLike {
	onopen: (() => void) | null = null;
	onclose: ((ev?: { code?: number; reason?: string }) => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((ev: { data: unknown }) => void) | null = null;
	closed = false;
	sub: string | null = null;
	readonly server: MockServer;

	constructor(server: MockServer) {
		this.server = server;
	}

	send(data: string): void {
		if (this.closed) throw new Error("socket closed");
		const frame = JSON.parse(data) as ClientFrame;
		setTimeout(() => receiveFrame(this.server, this, frame), 15);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.server.detach(this);
		setTimeout(() => this.onclose?.(), 0);
	}

	deliver(frame: ServerFrame): void {
		if (this.closed) return;
		const data = JSON.stringify(frame);
		setTimeout(() => {
			if (!this.closed) this.onmessage?.({ data });
		}, 0);
	}
}

export class MockServer {
	readonly opts: MockOptions;
	sockets = new Set<MockSocket>();
	hosts: HostInfo[] = seedHosts();
	readonly hostScans = new Map<string, string>();
	/** Settings → Hosts → Trusted host keys (direct targets the owner approved). */
	trusted: TrustedTargetInfo[] = [
		{ address: "10.0.20.9", port: 22, fingerprints: ["SHA256:mockTrustedKeyFingerprintForTheUiOnly0000000"], createdAt: Date.now() - 86_400_000, logins: [{ user: "ops", credential: "agent-key", label: "Jeffi's own SSH key", updatedAt: Date.now() - 86_400_000 }] },
	];
	convs = new Map<string, MockConversation>();
	order: string[] = [];
	runs = new Map<string, Run>();
	approvals = new Map<string, PendingApproval>();
	/** Standing approvals ("don't ask again"), and unverified memory waiting for review. */
	grants: GrantInfo[] = [];
	review: ReviewItem[] = [
		{
			id: "rev-1",
			kind: "note",
			host: "db-prod-1",
			title: "WAL archiving lags behind during the nightly backup",
			text: "- WAL archiving lags behind during the nightly backup (02:00-02:40); the lag clears by itself.",
			conversationId: "sched-nightly",
			at: Date.now() - 3 * 3_600_000,
		},
	];
	/** Kept milestones of Main, the primary timeline (`scenario=episodes` seeds four; `fold` adds one). */
	episodes: EpisodeLandmark[] = [];
	seenRequests = new Map<string, string>();
	liveTimers = new Map<string, ReturnType<typeof setTimeout>>();
	refuseUntil = 0;
	startedScenario = false;
	/** Mock vault: any non-empty password unlocks it except "wrong". */
	vault: VaultStatus = { state: "locked", folders: ["jeffi"], waiting: [] };
	readonly browser = new MockBrowser((frame) => this.broadcast(frame));
	vaultWaiters = new Set<() => void>();
	memory = new MockMemory();
	readonly applets: MockApplets;
	/** Generic settings RPC, prompt preview, runbooks and packages (`mock/settings.ts`). */
	settings = new MockSettings((name) => {
		this.agent = { ...this.agent, name };
	});
	/** Settings → Vault; turning it off makes the vault frame `absent`, on makes it `locked`. */
	vaultSettings = new MockVaultSettings((on) => this.setVault(on ? { state: "locked", folders: ["jeffi"] } : { state: "absent", lockAt: undefined, waiting: [] }), this.settings.views);
	mcp = new MockMcp();
	models = new MockModels((view) => {
		this.broadcast({ type: "models", models: view });
		this.broadcast({ type: "chat_models", chatModels: this.models.chatModels() });
	});
	agent: AgentInfo = { name: "Jeffi", version: "0.1.0-mock", protocol: 1, modelReady: true, vault: "locked", ha: MOCK_AGENT_HA };
	pushSubscriptions = new Set<string>();

	constructor(opts: MockOptions = {}) {
		this.opts = opts;
		const home = opts.seed === "home";
		this.applets = new MockApplets(home ? "home" : opts.applets, opts.drafts);
		const now = Date.now();
		for (const c of home ? seedHome(now) : seedConversations(now, opts.userId !== undefined)) this.addConv(c);
		if (opts.drafts) for (const c of draftChats(now)) this.addConv(c);
		const copying = opts.seed?.startsWith("copy") === true;
		if (copying) this.addConv(copyChat(now, opts.userId ?? 1, opts.seed === "copy-busy"));
		for (const h of this.hosts) TIERS[h.name] = h.tier;
		const main = this.convs.get("main")!;
		main.summary.isPrimary = true;
		if (opts.seed === "model-gone") {
			// A chat whose own model's provider lost its key.
			const certs = this.convs.get("chat-certs")!;
			certs.summary = { ...certs.summary, ownModel: { provider: "openai", modelId: "gpt-5.4", name: "GPT-5.4" } };
		}
		if (opts.seed === "long") {
			main.items = longTranscript(now);
		}
		if (opts.scenario === "episodes") {
			const seeded = seedEpisodeTimeline(now);
			main.items = seeded.items;
			this.episodes = seeded.episodes;
		}
		if (home) {
			this.hosts = [];
			this.review = [];
			this.vault = { state: "absent", folders: [], waiting: [] };
			this.agent = { ...this.agent, vault: "absent" };
			return;
		}
		if (copying) {
			// A quiet list, the demo chat on top: no other chat waits for an approval.
			this.removeConv("chat-latency");
			this.order = ["main", "chat-evening", ...this.order.filter((x) => x !== "main" && x !== "chat-evening")];
			return;
		}
		const latency = this.convs.get("chat-latency")!;
		const call: ToolCall = { callId: "latency-call-1", name: "bash", arguments: { host: "web-1", command: "systemctl reload nginx" } };
		latency.items.push({ type: "assistant", id: nextId(), at: now - 100_000, text: "p99 is high because api-2 times out. Reloading nginx drops it from the pool.", toolCalls: [call], model: MOCK_MODEL });
		latency.live = { ...emptyMockLive(), status: "waiting_approval", startedAt: now - 110_000, tools: [{ ...call, host: "web-1", state: "sleeping", output: "", startedAt: now - 100_000 }] };
		const req: ApprovalRequest = {
			id: "appr-latency-1",
			conversationId: "chat-latency",
			callId: call.callId,
			tool: "bash",
			host: "web-1",
			tier: "prod",
			summary: "systemctl reload nginx",
			arguments: call.arguments,
			verdict: { action: "ask", class: "write", rule: "policy.prod.write", reason: "Reloads a service on a prod host." },
			createdAt: now - 100_000,
			expiresAt: now + 27 * 60_000,
		};
		latency.live.approvals = [req];
		this.approvals.set(req.id, { req, resolve: () => {}, timer: setTimeout(() => {}, 0) });
	}

	/** Who looks: `?role=member` is person 2, the admin person 1. */
	get person(): { userId: number; role: string } {
		const userId = this.opts.userId ?? 1;
		return { userId, role: userId === 1 ? "admin" : "member" };
	}

	addConv(c: MockConversation): void {
		this.convs.set(c.summary.id, c);
		this.order.push(c.summary.id);
	}

	/** The one way a conversation leaves the mock: `order` and `convs` are the same set, so `summaries()` never meets a deleted id. */
	removeConv(id: string): void {
		this.convs.delete(id);
		this.order = this.order.filter((x) => x !== id);
	}

	connect(): SocketLike {
		const sock = new MockSocket(this);
		setTimeout(() => {
			if (sock.closed) return;
			if (this.opts.down || Date.now() < this.refuseUntil) {
				sock.closed = true;
				sock.onclose?.();
				return;
			}
			this.sockets.add(sock);
			sock.onopen?.();
			sock.deliver({
				type: "hello",
				agent: this.agent,
				hosts: this.hosts,
				conversations: this.summaries(),
				rootConversationId: "main",
				serverTime: Date.now(),
			});
			// Like the server: pending approvals right after hello, then a heartbeat every HEARTBEAT_INTERVAL_MS.
			sock.deliver({ type: "approvals", approvals: [...this.approvals.values()].map((p) => p.req) });
			sock.deliver({ type: "chat_models", chatModels: this.models.chatModels() });
			sock.deliver({ type: "vault", vault: this.vault });
			sock.deliver({ type: "browser", browser: this.browser.status });
			sock.deliver({ type: "grants", grants: this.grants });
			sock.deliver({ type: "memory_review", items: this.review });
			for (const f of this.mcp.helloFrames()) sock.deliver(f);
			sock.deliver(this.memory.changed());
			const beat = setInterval(() => {
				if (sock.closed) clearInterval(beat);
				else sock.deliver({ type: "heartbeat", serverTime: Date.now() });
			}, HEARTBEAT_INTERVAL_MS);
			if (this.opts.scenario && !this.startedScenario) {
				this.startedScenario = true;
				const sc = SCENARIOS.find((s) => s.name === this.opts.scenario);
				if (sc) setTimeout(() => startRun(this, "main", sc.prompt, sc), 250);
			}
		}, 120);
		return sock;
	}

	detach(sock: MockSocket): void {
		this.sockets.delete(sock);
	}

	/** Simulate a network drop; connections are refused for `ms`. */
	dropAll(ms: number): void {
		this.refuseUntil = Date.now() + ms;
		for (const s of [...this.sockets]) {
			this.sockets.delete(s);
			s.closed = true;
			setTimeout(() => s.onclose?.(), 0);
		}
	}

	summaries(): ConversationSummary[] {
		return this.order.map((id) => {
			const c = this.convs.get(id)!;
			return { ...c.summary, status: c.live.status };
		});
	}

	broadcast(frame: ServerFrame, convId?: string): void {
		for (const s of this.sockets) if (!convId || s.sub === convId) s.deliver(frame);
	}

	pushConversations(): void {
		this.broadcast({ type: "conversations", conversations: this.summaries() });
	}

	pushApprovals(): void {
		this.broadcast({ type: "approvals", approvals: [...this.approvals.values()].map((p) => p.req) });
	}

	/** Coalesced live frame (~80 ms), like the real server. */
	touch(convId: string): void {
		if (this.liveTimers.has(convId)) return;
		this.liveTimers.set(
			convId,
			setTimeout(() => {
				this.liveTimers.delete(convId);
				const c = this.convs.get(convId);
				if (c) this.broadcast({ type: "live", conversationId: convId, live: c.live }, convId);
			}, 80),
		);
	}

	appendItems(convId: string, items: Item[]): void {
		const c = this.convs.get(convId)!;
		c.items.push(...items);
		c.summary.updatedAt = Date.now();
		this.broadcast({ type: "items", conversationId: convId, items }, convId);
	}

	setStatus(convId: string, status: MockConversation["live"]["status"]): void {
		const c = this.convs.get(convId)!;
		if (c.live.status === status) return;
		c.live.status = status;
		this.touch(convId);
		this.pushConversations();
	}

	setVault(patch: Partial<VaultStatus>): void {
		this.vault = { ...this.vault, ...patch };
		this.agent = { ...this.agent, vault: this.vault.state };
		this.broadcast({ type: "vault", vault: this.vault });
		if (patch.state === "locked" || patch.state === "unlocked") this.broadcast(this.vaultSettings.unlocked(patch.state === "unlocked"));
	}

	get vaultStatus(): VaultStatus {
		return this.vault;
	}

	addVaultWaiter(fn: () => void): () => void {
		this.vaultWaiters.add(fn);
		return () => this.vaultWaiters.delete(fn);
	}

	setHost(name: string, patch: Partial<HostInfo>): void {
		this.hosts = this.hosts.map((h) => (h.name === name ? { ...h, ...patch } : h));
		this.broadcast({ type: "hosts", hosts: this.hosts });
	}

	resolveLatencyApproval(decision: ApprovalDecision, note?: string): void {
		const c = this.convs.get("chat-latency")!;
		const tool = c.live.tools[0];
		if (!tool) return;
		c.live.tools = [];
		const denied = decision === "deny";
		this.appendItems(c.summary.id, [
			{
				type: "tool_result",
				id: nextId(),
				at: Date.now(),
				callId: tool.callId,
				name: tool.name,
				arguments: tool.arguments,
				host: tool.host,
				output: denied ? `Denied by owner${note ? `: ${note}` : "."}` : "",
				isError: denied,
				diagnostic: denied ? "blocked" : undefined,
				exitCode: denied ? undefined : 0,
				durationMs: 140,
				approval: { decision, at: Date.now(), note },
			},
			{ type: "assistant", id: nextId(), at: Date.now(), text: denied ? "Understood — leaving nginx as is. I'll keep watching p99." : "Reloaded. p99 back to 180 ms within a minute.", toolCalls: [], model: MOCK_MODEL },
		]);
		c.live.status = "idle";
		c.live.startedAt = undefined;
		this.touch(c.summary.id);
		this.pushConversations();
	}

}

/** `general,policy:1` → general fails every time, policy only the first. */
function parseFailLoad(raw: string | null): Map<string, number> | undefined {
	if (!raw) return undefined;
	return new Map(raw.split(",").filter(Boolean).map((item) => { const [name = "", n] = item.split(":"); return [name, n === undefined ? Infinity : Number(n) || 1] as const; }));
}

export function parseMockOptions(search: string): MockOptions {
	const p = new URLSearchParams(search), role = p.get("role");
	return { scenario: p.get("scenario") ?? undefined, freeze: p.get("freeze") ?? undefined, down: p.has("down"), seed: p.get("seed") ?? undefined, applets: (p.get("applets") as MockAppletsKnob | null) ?? undefined, drafts: (p.get("drafts") as MockDraftsKnob | null) ?? undefined, userId: role === "restricted" ? 3 : role === "member" ? 2 : undefined, speed: p.has("speed") ? Number(p.get("speed")) || 1 : undefined, failLoad: parseFailLoad(p.get("failLoad")) };
}
