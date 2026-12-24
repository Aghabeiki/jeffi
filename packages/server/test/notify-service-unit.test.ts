/**
 * The NotifyService (src/notify/index.ts) on a stand-in runtime: what it notifies about (approval, vault, run_failed),
 * Web Push subscribing through the `push_*` frames, and the heartbeat's store write. Hermetic: no socket, no daemon.
 */
import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientFrame, PushSubscriptionJson } from "@jeffi/shared/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRuntime } from "../src/harness/runtime.ts";
import { HaMobileNotifySink } from "../src/notify/ha-mobile.ts";
import { NotifyService } from "../src/notify/index.ts";
import { type NotificationCategory, Notifier, type OutgoingNotification } from "../src/notify/notifier.ts";
import { NOTIFY_SECTION } from "../src/notify/settings.ts";
import { handlePushFrame, isPushFrame } from "../src/notify/push-frames.ts";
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
		harness: {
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

	it("a run that fails after the first look at the conversations", async () => {
		vi.useFakeTimers();
		conversations = [{ id: "9", title: "Disk question", status: "running", ownerUserId: 1 }];
		const notify = start();
		await vi.advanceTimersByTimeAsync(0);
		conversations = [{ id: "9", title: "Disk question", status: "failed", ownerUserId: 1 }];
		observer!.advance({ changes: [{}] });
		await vi.advanceTimersByTimeAsync(1000);
		await notify.notifier.flush();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ category: "run_failed", title: "Run failed", body: "Disk question", url: "/?conv=9" });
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
	/** A stand-in Supervisor: each request takes the next answer; `null` never answers. */
	async function supervisor(...answers: ({ status?: number; body: string } | null)[]) {
		const asked: string[] = [];
		const server = createServer((req, res) => {
			asked.push(`${req.url} ${req.headers.authorization}`);
			const answer = answers.length > 1 ? answers.shift() : answers[0];
			if (answer) res.writeHead(answer.status ?? 200).end(answer.body);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const calls: Record<string, unknown>[] = [];
		const sink = new HaMobileNotifySink({
			auth: { listUsers: () => [{ role: "admin", disabled: false, notifyTarget: "mobile_app_phone" }], actorById: () => undefined } as never,
			ha: { status: () => ({ connected: true, source: "supervisor" }), callService: async (_domain: string, _service: string, data?: Record<string, unknown>) => void calls.push(data!.data as Record<string, unknown>) } as never,
			supervisorToken: "sv-token",
			supervisorUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			supervisorTimeoutMs: 100,
		});
		const notifier = new Notifier({ sinks: [sink], redact: (text) => text, coalesceMs: 1_000_000, maxPerMinute: 100 });
		/** Notify once per chat (none: a vault wait), merged into one, and return what the phone got. */
		const notify = async (...chats: (string | undefined)[]) => {
			for (const conversationId of chats) notifier.notify({ category: "approval", title: "Approval needed", body: "bash", ...(conversationId === undefined ? {} : { conversationId }) });
			await notifier.flush();
			return calls.at(-1);
		};
		const stop = () => {
			notifier.close();
			server.closeAllConnections();
			server.close();
		};
		return { asked, calls, notify, stop };
	}
	const info = (slug: unknown) => ({ body: JSON.stringify({ result: "ok", data: { slug } }) });

	it("opens the chat in the add-on's own panel, prefix and all, and asks for the slug once", async () => {
		const s = await supervisor(info("a1b2c3d4_jeffi"));
		expect(await s.notify("12")).toEqual({ tag: "approval", url: "/app/a1b2c3d4_jeffi/chat/12", clickAction: "/app/a1b2c3d4_jeffi/chat/12" });
		expect(await s.notify(undefined)).toMatchObject({ url: "/app/a1b2c3d4_jeffi" });
		expect(await s.notify("12", "13")).toMatchObject({ url: "/app/a1b2c3d4_jeffi" });
		expect(s.asked).toEqual(["/addons/self/info Bearer sv-token"]);
		s.stop();
	});

	it("sends without an address while the slug is unknown, and asks again the next time", async () => {
		const s = await supervisor({ status: 500, body: "{}" }, { status: 403, body: JSON.stringify({ data: { slug: "not_this" } }) }, { body: "<html>" }, { body: "null" }, info("../config"), info(7), null, info("local_jeffi"));
		for (let i = 0; i < 7; i++) expect(await s.notify("12")).toEqual({ tag: "approval" });
		expect(s.calls).toHaveLength(7);
		expect(await s.notify("12")).toMatchObject({ url: "/app/local_jeffi/chat/12" });
		expect(s.asked).toHaveLength(8);
		s.stop();
	});
});
