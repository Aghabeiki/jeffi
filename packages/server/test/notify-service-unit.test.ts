/**
 * The NotifyService (src/notify/index.ts) on a stand-in runtime: what it notifies about (approval, vault, run_failed),
 * Web Push subscribing through the `push_*` frames, and the heartbeat's store write. Hermetic: no socket, no daemon.
 */
import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientFrame, endedInFault, type PushSubscriptionJson } from "@jeffi/shared/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRuntime } from "../src/harness/runtime.ts";
import { HaMobileNotifySink } from "../src/notify/ha-mobile.ts";
import { NotifyService } from "../src/notify/index.ts";
import { type NotificationCategory, Notifier, type OutgoingNotification } from "../src/notify/notifier.ts";
import { NOTIFY_SECTION } from "../src/notify/settings.ts";
import { handlePushFrame, isPushFrame } from "../src/notify/push-frames.ts";
import { AuthStore } from "../src/auth/store.ts";
import { SettingsStore } from "../src/store/settings.ts";

type Approval = { id: string; tool: string; host: string; summary: string; conversationId: string; verdict: { class: string }; requestedBy?: number };
type Wait = { id: string; tool: string; host?: string; conversationId: string };

let dir: string;
let settings: SettingsStore;
let service: NotifyService | undefined;
let sent: OutgoingNotification[];
let approvals: Approval[];
let approvalListeners: Set<() => void>;
let waiting: Wait[];
let vaultListeners: Set<() => void>;
let conversations: { id: string; title: string; status: string; ownerUserId?: number }[];
let lives: Map<number, { runFailure?: { reason: string; detail?: string }; compactionFailure?: { error: string } }>;
let observer: { advance: (p: { changes: unknown[] }) => void } | undefined;
let limitListeners: Set<(limit: { id: number; name: string; stopped: boolean }) => void>;
const heartbeat = { at: 0 };

function runtime(): AgentRuntime {
	return {
		config: { dataDir: dir },
		settings,
		auth: { actorById: (id: number) => (id === 1 ? { role: "admin", disabled: false } : undefined), listUsers: () => [] },
		ha: { status: () => ({ connected: false, source: "none" }), callService: async () => undefined },
		guard: { redact: (text: string) => text.replace(/hunter2/g, "[REDACTED]") },
		approvals: {
			list: () => approvals,
			onChange: (fn: () => void) => {
				approvalListeners.add(fn);
				return () => approvalListeners.delete(fn);
			},
		},
		vault: {
			status: () => ({ waiting }),
			onChange: (fn: () => void) => {
				vaultListeners.add(fn);
				return () => vaultListeners.delete(fn);
			},
		},
		applets: {
			onDailyLimit: (fn: (limit: { id: number; name: string; stopped: boolean }) => void) => {
				limitListeners.add(fn);
				return () => limitListeners.delete(fn);
			},
		},
		listConversations: async () => conversations,
		conversation: async () => ({ agent: async () => ({ model: { provider: "lab", modelId: "mid" } }) }),
		harness: {
			snapshot: async (_doc: unknown, id: number) => lives.get(id),
			observeCommits: (o: typeof observer) => {
				observer = o;
				return { detach: () => undefined };
			},
			commit: async (fn: (tx: unknown) => Promise<unknown>) => fn({ doc: async () => heartbeat }),
		},
	} as unknown as AgentRuntime;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jeffi-notify-"));
	settings = SettingsStore.open(dir);
	sent = [];
	approvals = [];
	approvalListeners = new Set();
	waiting = [];
	vaultListeners = new Set();
	conversations = [];
	lives = new Map();
	observer = undefined;
	limitListeners = new Set();
	heartbeat.at = 0;
});

afterEach(() => {
	vi.useRealTimers();
	service?.close();
	service = undefined;
	settings.close();
	rmSync(dir, { recursive: true, force: true });
});

function start(): NotifyService {
	service = new NotifyService({ runtime: runtime(), sinks: [{ name: "test", send: async (n) => void sent.push(n) }], coalesceMs: 1_000_000, pushTransport: async () => ({ statusCode: 201 }) });
	return service;
}

function subscription(endpoint: string): PushSubscriptionJson {
	const ecdh = createECDH("prime256v1");
	ecdh.generateKeys();
	return { endpoint, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
}

describe("what the owner is notified about", () => {
	it("a new approval: the host in the title, the redacted summary in the body, the requester kept", async () => {
		const notify = start();
		approvals.push({ id: "a1", tool: "bash", host: "prod", summary: "systemctl restart nginx password=hunter2", conversationId: "7", verdict: { class: "write" }, requestedBy: 1 });
		for (const fn of approvalListeners) fn();
		await notify.notifier.flush();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ category: "approval", title: "Approval needed on prod", url: "/?conv=7" });
		expect(sent[0]!.body).toContain("bash (write): systemctl restart nginx");
		expect(sent[0]!.body).not.toContain("hunter2");
		// The same approval again is not a new one.
		for (const fn of approvalListeners) fn();
		await notify.notifier.flush();
		expect(sent).toHaveLength(1);
	});

	it("a call parked on the locked vault: the tool and host only", async () => {
		const notify = start();
		waiting.push({ id: "w1", tool: "vault_run", host: "lab", conversationId: "3" });
		for (const fn of vaultListeners) fn();
		await notify.notifier.flush();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ category: "vault", title: "Vault unlock needed", body: "vault_run on lab is waiting for the vault to be unlocked." });
	});

	it("an applet at its daily AI limit: to the admins, and says stopped only when it was on", async () => {
		const notify = start();
		for (const fn of limitListeners) fn({ id: 1, name: "Morning brief", stopped: true });
		await notify.notifier.flush();
		for (const fn of limitListeners) fn({ id: 2, name: "Bin day", stopped: false });
		await notify.notifier.flush();
		expect(sent).toMatchObject([
			{ category: "applet", title: "Morning brief stopped", body: "It reached its daily AI limit. It can be started tomorrow, or when the limit is raised." },
			{ category: "applet", title: "Bin day: daily AI limit", body: "It reached its daily AI limit. It can be started tomorrow, or when the limit is raised." },
		]);
		expect(sent.map((n) => n.userId)).toEqual([undefined, undefined]);
		expect(`${sent[1]!.title} ${sent[1]!.body}`).not.toContain("stopped");
		notify.close();
		expect(limitListeners.size).toBe(0);
	});

	it.each([
		["the step limit", { runFailure: { reason: "turn_limit", detail: "60 turns" } }, "Stopped after 60 steps"],
		["a fault", { runFailure: { reason: "faulted", detail: "boom" } }, "Something went wrong in Jeffi"],
		["a summary that failed", { runFailure: { reason: "model_error", detail: "Compaction failed: 401" }, compactionFailure: { error: "401" } }, "This chat could not be summarized"],
		["a reset", { runFailure: { reason: "reset" } }, undefined],
		["nothing to answer", { runFailure: { reason: "nothing_to_answer" } }, undefined],
		["a stop", { runFailure: { reason: "aborted" } }, undefined],
	])("how a run ended: %s", async (_name, live, title) => {
		vi.useFakeTimers();
		conversations = [{ id: "9", title: "Disk question", status: "running" }];
		const notify = start();
		await vi.advanceTimersByTimeAsync(0);
		// As harness/conversations.ts lists it: a run that only stopped leaves the chat idle.
		conversations = [{ id: "9", title: "Disk question", status: endedInFault(live.runFailure.reason) ? "failed" : "idle" }];
		lives.set(9, live);
		observer!.advance({ changes: [{}] });
		await vi.advanceTimersByTimeAsync(1000);
		await notify.notifier.flush();
		expect(sent.map((n) => [n.category, n.title, n.body])).toEqual(title === undefined ? [] : [["run_failed", title, "Disk question"]]);
		// The watcher goes on: a fault in another chat is told, in its own words.
		sent.length = 0;
		conversations = [...conversations, { id: "10", title: "Lamp question", status: "failed" }];
		lives.set(10, { runFailure: { reason: "no_model" } });
		observer!.advance({ changes: [{}] });
		await vi.advanceTimersByTimeAsync(1000);
		await notify.notifier.flush();
		expect(sent.map((n) => [n.title, n.body])).toEqual([["The model is not available", "Lamp question"]]);
	});

	it("a run that fails after the first look at the conversations", async () => {
		vi.useFakeTimers();
		conversations = [{ id: "9", title: "Disk question", status: "running", ownerUserId: 1 }];
		const notify = start();
		await vi.advanceTimersByTimeAsync(0);
		conversations = [{ id: "9", title: "Disk question", status: "failed", ownerUserId: 1 }];
		lives.set(9, { runFailure: { reason: "model_error", detail: "529 overloaded" } });
		observer!.advance({ changes: [{}] });
		await vi.advanceTimersByTimeAsync(1000);
		await notify.notifier.flush();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ category: "run_failed", title: "The model did not answer", body: "Disk question", url: "/?conv=9" });
		// A conversation that was already failed at the first look is not news.
		observer!.advance({ changes: [{}] });
		await vi.advanceTimersByTimeAsync(1000);
		await notify.notifier.flush();
		expect(sent).toHaveLength(1);
	});

	it("has no report category any more", () => {
		const categories: NotificationCategory[] = ["approval", "vault", "run_failed"];
		// @ts-expect-error "report" was removed with the report cards
		const removed: NotificationCategory = "report";
		expect([...categories, removed]).toHaveLength(4);
	});
});

describe("Web Push frames", () => {
	it("push_info answers the public key, push_subscribe and push_unsubscribe keep the list", () => {
		const notify = start();
		const info = handlePushFrame(notify, { type: "push_info" } as ClientFrame as never) as { publicKey: string; subscriptions: number };
		expect(info.publicKey).toBe(notify.push.vapid.publicKey);
		expect(info.subscriptions).toBe(0);
		handlePushFrame(notify, { type: "push_subscribe", subscription: subscription("https://push.example/me") } as never);
		expect(notify.push.subscriptions.map((s) => s.endpoint)).toEqual(["https://push.example/me"]);
		expect((handlePushFrame(notify, { type: "push_info" } as never) as { subscriptions: number }).subscriptions).toBe(1);
		expect(notify.notices()[0]).toContain("1 device");
		handlePushFrame(notify, { type: "push_unsubscribe", endpoint: "https://push.example/me" } as never);
		expect(notify.push.subscriptions).toHaveLength(0);
	});

	it("only the push frames are push frames, and without the service they are refused", () => {
		expect(isPushFrame({ type: "push_info" } as ClientFrame)).toBe(true);
		expect(isPushFrame({ type: "subscribe", conversationId: "1" } as ClientFrame)).toBe(false);
		expect(() => handlePushFrame(undefined, { type: "push_info" } as never)).toThrow("not ready");
	});

	it("a subscription goes to the push sink on a notification", async () => {
		const pushed: { endpoint: string; payload: string }[] = [];
		service = new NotifyService({ runtime: runtime(), coalesceMs: 1_000_000, pushTransport: async (sub, payload) => (pushed.push({ endpoint: sub.endpoint, payload }), { statusCode: 201 }) });
		handlePushFrame(service, { type: "push_subscribe", subscription: subscription("https://push.example/me") } as never);
		service.notifier.notify({ category: "run_failed", title: "Run failed", body: "Disk question", conversationId: "9" });
		await service.notifier.flush();
		expect(pushed.map((p) => p.endpoint)).toEqual(["https://push.example/me"]);
		expect(JSON.parse(pushed[0]!.payload)).toMatchObject({ title: "Run failed", category: "run_failed" });
	});
});

describe("the heartbeat", () => {
	it("is healthy when the store takes a write, and leaves the time it did", async () => {
		const notify = start();
		expect(await notify.healthy()).toBe(true);
		expect(heartbeat.at).toBeGreaterThan(0);
	});

	it("pings the dead-man's switch address while the store takes writes, and says why it did not when it does not", async () => {
		vi.useFakeTimers();
		const pings: string[] = [];
		vi.stubGlobal("fetch", async (url: string) => (pings.push(url), new Response("ok")));
		try {
			const notify = start();
			settings.save(NOTIFY_SECTION, { outboundFormat: "json", heartbeatUrl: "https://hc.example/ping/abc", heartbeatIntervalSeconds: 60 });
			await vi.advanceTimersByTimeAsync(0);
			expect(pings).toEqual(["https://hc.example/ping/abc"]);
			expect(notify.heartbeatError()).toBeUndefined();
			expect(notify.notices()[0]).toContain("dead-man's switch");
			// The store stops taking writes: the next beat does not ping, and the owner can read why.
			const failing = runtime();
			(failing.harness as unknown as { commit: () => Promise<never> }).commit = async () => {
				throw new Error("disk full");
			};
			service?.close();
			service = new NotifyService({ runtime: failing, coalesceMs: 1_000_000, pushTransport: async () => ({ statusCode: 201 }) });
			await vi.advanceTimersByTimeAsync(0);
			expect(pings).toHaveLength(1);
			expect(service.heartbeatError()).toMatch(/disk full|unhealthy/);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("has nothing to report without a dead-man's switch address", () => {
		const notify = start();
		expect(notify.heartbeatError()).toBeUndefined();
		expect(notify.notices()[0]).not.toContain("dead-man's switch");
	});
});

describe("where a tap on the phone notification leads, inside the add-on", () => {
	/** A sink whose Supervisor knows each of these slugs in turn (the last one stays). */
	function sinkKnowing(...slugs: (string | undefined)[]) {
		const calls: Record<string, unknown>[] = [];
		const sink = new HaMobileNotifySink({
			auth: { listUsers: () => [{ role: "admin", disabled: false, notifyTarget: "mobile_app_phone" }], actorById: () => undefined } as never,
			ha: { status: () => ({ connected: true, source: "supervisor" }), callService: async (_domain: string, _service: string, data?: Record<string, unknown>) => void calls.push(data!.data as Record<string, unknown>) } as never,
			supervisor: { ownSlug: async () => (slugs.length > 1 ? slugs.shift() : slugs[0]) },
		});
		const notifier = new Notifier({ sinks: [sink], redact: (text) => text, coalesceMs: 1_000_000, maxPerMinute: 100 });
		/** Notify once per chat (none: a vault wait), merged into one, and return what the phone got. */
		const notify = async (...chats: (string | undefined)[]) => {
			for (const conversationId of chats) notifier.notify({ category: "approval", title: "Approval needed", body: "bash", ...(conversationId === undefined ? {} : { conversationId }) });
			await notifier.flush();
			return calls.at(-1);
		};
		return { notify, stop: () => notifier.close() };
	}

	it("opens the chat in the add-on's own panel, prefix and all", async () => {
		const s = sinkKnowing("a1b2c3d4_jeffi");
		expect(await s.notify("12")).toEqual({ tag: "approval", url: "/app/a1b2c3d4_jeffi/chat/12", clickAction: "/app/a1b2c3d4_jeffi/chat/12" });
		expect(await s.notify(undefined)).toMatchObject({ url: "/app/a1b2c3d4_jeffi" });
		expect(await s.notify("12", "13")).toMatchObject({ url: "/app/a1b2c3d4_jeffi" });
		s.stop();
	});

	it("sends without an address while the slug is unknown", async () => {
		const s = sinkKnowing(undefined, "local_jeffi");
		expect(await s.notify("12")).toEqual({ tag: "approval" });
		expect(await s.notify("12")).toMatchObject({ url: "/app/local_jeffi/chat/12" });
		s.stop();
	});
});

describe("per-user notifications", () => {
	it("a member's approval goes to their own phone only; an unattended report to admins' phones and the owner sinks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jeffi-notify-users-"));
		const auth = new AuthStore(dir);
		const admin = auth.upsertHaUser({ haUserId: "ha-1", username: "alex", displayName: "Alex", isHaAdmin: true });
		const robin = auth.upsertHaUser({ haUserId: "ha-2", username: "robin", displayName: "Robin", isHaAdmin: false });
		auth.updateUserPolicy(admin.userId, { notifyTarget: "notify.mobile_app_alex_phone" });
		auth.updateUserPolicy(robin.userId, { notifyTarget: "mobile_app_robin_iphone" });
		expect(auth.actor(admin.userId)?.notifyTarget).toBe("mobile_app_alex_phone");
		const calls: { service: string; data: unknown }[] = [];
		const ha = { status: () => ({ connected: true, source: "external" as const }), callService: async (_d: string, service: string, data?: Record<string, unknown>) => void calls.push({ service, data }) };
		const owner: OutgoingNotification[] = [];
		const ownerSink = { name: "owner", ownerOnly: true, send: async (n: OutgoingNotification) => void owner.push(n) };
		const notifier = new Notifier({ sinks: [ownerSink, new HaMobileNotifySink({ auth, ha: ha as never })], redact: (t) => t, coalesceMs: 1000, isAdmin: (id) => auth.actorById(id)?.role === "admin" });
		notifier.notify({ category: "approval", title: "Approval needed", body: "lock.unlock", userId: robin.userId, conversationId: "9" });
		notifier.notify({ category: "approval", title: "Approval needed", body: "bash", userId: admin.userId });
		await notifier.flush();
		expect(calls.map((c) => c.service).sort()).toEqual(["mobile_app_alex_phone", "mobile_app_robin_iphone"]);
		expect(owner.map((n) => n.userId)).toEqual([admin.userId]);
		expect(calls.find((c) => c.service === "mobile_app_robin_iphone")?.data).toMatchObject({ title: "Approval needed", data: { tag: "approval" } });
		expect((calls.find((c) => c.service === "mobile_app_robin_iphone")?.data as { data: Record<string, unknown> }).data).not.toHaveProperty("url");
		calls.length = 0;
		notifier.notify({ category: "vault", title: "Vault unlock needed", body: "x" });
		await notifier.flush();
		expect(calls.map((c) => c.service)).toEqual(["mobile_app_alex_phone"]);
		expect(owner.at(-1)?.category).toBe("vault");
		const note: OutgoingNotification = { category: "approval", title: "t", body: "b", tag: "approval", url: "/", count: 1, at: 0, userId: robin.userId };
		await new HaMobileNotifySink({ auth, ha: { ...ha, status: () => ({ connected: false, source: "none" as const }) } as never }).send(note);
		auth.updateUserPolicy(robin.userId, { disabled: true });
		await new HaMobileNotifySink({ auth, ha: ha as never }).send(note);
		expect(calls).toHaveLength(1);
		notifier.close();
		auth.close();
		rmSync(dir, { recursive: true, force: true });
	});
});

describe("Notifier rate limit", () => {
	it("a noisy member never rate-limits the admin's notifications", async () => {
		const sent: OutgoingNotification[] = [];
		const notifier = new Notifier({ sinks: [{ name: "s", send: async (n) => void sent.push(n) }], redact: (t) => t, coalesceMs: 1000, maxPerMinute: 2, now: () => 1000 });
		for (let i = 0; i < 10; i++) {
			notifier.notify({ category: "approval", title: `b${i}`, body: "x", userId: 2 });
			await notifier.flush();
		}
		notifier.notify({ category: "approval", title: "admin", body: "x", userId: 1 });
		await notifier.flush();
		expect(sent.filter((n) => n.userId === 2)).toHaveLength(2);
		expect(sent.filter((n) => n.userId === 1)).toHaveLength(1);
		notifier.close();
	});
});
