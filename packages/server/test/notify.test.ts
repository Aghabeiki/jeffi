import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseFactory, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createECDH, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { PushSubscriptionJson, ServerFrame } from "@jeffi/shared/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.ts";
import type { HostConfig } from "../src/config/index.ts";
import { scriptedStep } from "../src/harness/faux-script.ts";
import { basicRedact } from "./fallback-guard.ts";
import { DeadMansSwitch } from "../src/notify/heartbeat.ts";
import { Notifier, type OutgoingNotification } from "../src/notify/notifier.ts";
import { OutboundWebhookSink } from "../src/notify/outbound.ts";
import { buildHeartbeat, buildOutboundSink, heartbeatFrom, NOTIFY_SECTION, NOTIFY_TOKEN_SECRET, outboundSinkFrom } from "../src/notify/settings.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { WebPushSink, webPushTransport } from "../src/notify/webpush.ts";
import { boot, removeDir, TestClient, tempDir, waitFor, type Faux } from "./helpers.ts";
import { realGuard } from "./brain-helpers.ts";
import { everywhereButSecrets } from "./secret-leaks.ts";

let dir: string | undefined;
let app: App | undefined;
afterEach(async () => {
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
});

const HOSTS: HostConfig[] = [
	{ name: "lab", host: "lab.invalid", tier: "lab", tags: ["web"] },
	{ name: "prod", host: "prod.invalid", tier: "prod", tags: ["db"] },
];

/** The scripted dev model (src/harness/faux-script.ts): "touch prod n1" asks for an approval, "break" fails the run. */
function scriptedFaux(): Faux {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "scripted-1", name: "scripted", contextWindow: 64_000, maxTokens: 8192 }], tokensPerSecond: 100_000 });
	const factory: FauxResponseFactory = (context) => {
		faux.appendResponses([factory]);
		return scriptedStep(context.messages as never);
	};
	faux.setResponses([factory, factory, factory, factory]);
	const models = createModels();
	models.setProvider(faux.provider);
	return { faux, setup: { models, ref: { provider: "faux", modelId: "scripted-1" }, status: async () => ({ ready: true }) } };
}

function subscription(endpoint: string): PushSubscriptionJson {
	const ecdh = createECDH("prime256v1");
	ecdh.generateKeys();
	return { endpoint, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
}

describe("notifier", () => {
	it("coalesces one category, redacts and clips, and rate limits", async () => {
		const sent: OutgoingNotification[] = [];
		const notifier = new Notifier({ sinks: [{ name: "s", send: async (n) => void sent.push(n) }], redact: basicRedact, coalesceMs: 30, maxPerMinute: 2 });
		notifier.notify({ category: "approval", title: "Approval needed on prod", body: "bash: touch a", conversationId: "1" });
		notifier.notify({ category: "approval", title: "Approval needed on prod", body: "bash: touch b", conversationId: "1" });
		notifier.notify({ category: "approval", title: "Approval needed on lab", body: "bash: touch c", conversationId: "2" });
		notifier.notify({ category: "vault", title: "Vault unlock needed", body: `db_password=hunter2 ${"x".repeat(500)}`, conversationId: "7" });
		await new Promise((r) => setTimeout(r, 80));
		expect(sent).toHaveLength(2);
		expect(sent[0]).toMatchObject({ category: "approval", title: "3 approvals waiting", body: "Latest: Approval needed on lab", tag: "approval", url: "/", count: 3 });
		expect(sent[1]?.url).toBe("/?conv=7");
		expect(sent[1]?.body).not.toContain("hunter2");
		expect(sent[1]?.body.length).toBeLessThanOrEqual(180);
		// Over the per-minute budget: held back, then counted into the next one that goes out.
		notifier.notify({ category: "run_failed", title: "Run failed", body: "x" });
		await new Promise((r) => setTimeout(r, 60));
		expect(sent).toHaveLength(2);
		notifier.close();
	});

	it("counts held-back notifications per category", async () => {
		const sent: OutgoingNotification[] = [];
		let now = 0;
		const notifier = new Notifier({ sinks: [{ name: "s", send: async (n) => void sent.push(n) }], redact: basicRedact, coalesceMs: 5, maxPerMinute: 1, now: () => now });
		notifier.notify({ category: "vault", title: "r1", body: "b" });
		await notifier.flush();
		notifier.notify({ category: "run_failed", title: "f1", body: "b" });
		notifier.notify({ category: "run_failed", title: "f2", body: "b" });
		await notifier.flush(); // held back: over the budget
		notifier.notify({ category: "vault", title: "r2", body: "b" });
		await notifier.flush(); // held back too
		now = 61_000;
		notifier.notify({ category: "vault", title: "r3", body: "body" });
		await notifier.flush();
		expect(sent).toHaveLength(2);
		// One vault note held back (not the two failed runs): the count and the note say so.
		expect(sent[1]).toMatchObject({ category: "vault", title: "r3", body: "body (+1 more held back)", count: 2 });
		now = 122_000;
		notifier.notify({ category: "run_failed", title: "f3", body: "body" });
		await notifier.flush();
		expect(sent[2]).toMatchObject({ category: "run_failed", body: "body (+2 more held back)", count: 3 });
		notifier.close();
	});

	it("Web Push: keys in the settings database (0600), payload has title and summary only, gone subscriptions dropped", async () => {
		dir = await tempDir();
		const calls: { endpoint: string; payload: string; topic: string }[] = [];
		const sink = new WebPushSink({
			dataDir: dir,
			transport: async (sub, payload, options) => {
				calls.push({ endpoint: sub.endpoint, payload, topic: options.topic });
				return { statusCode: sub.endpoint.endsWith("/gone") ? 410 : 201 };
			},
		});
		expect(statSync(join(dir, "jeffi.sqlite")).mode & 0o777).toBe(0o600);
		const again = new WebPushSink({ dataDir: dir });
		expect(again.vapid).toEqual(sink.vapid); // stable across restarts
		again.close();
		sink.subscribe(subscription("https://push.example/a"));
		sink.subscribe(subscription("https://push.example/gone"));
		expect(() => sink.subscribe({ endpoint: "javascript:alert(1)", keys: { p256dh: "x", auth: "y" } })).toThrow();
		await sink.send({ category: "vault", title: "Vault unlock needed", body: "bash on lab is waiting for the vault to be unlocked.", tag: "vault", url: "/?conv=4", count: 1, at: 1 });
		expect(calls).toHaveLength(2);
		expect(JSON.parse(calls[0]!.payload)).toEqual({ title: "Vault unlock needed", body: "bash on lab is waiting for the vault to be unlocked.", tag: "vault", url: "/?conv=4", count: 1, category: "vault" });
		expect(sink.subscriptions.map((s) => s.endpoint)).toEqual(["https://push.example/a"]);
		const reopened = new WebPushSink({ dataDir: dir });
		expect(reopened.subscriptions.map((s) => s.endpoint)).toEqual(["https://push.example/a"]);
		reopened.close();
		sink.close();
	});

	it("Web Push: a device the push service reports gone is dropped even when another device's push failed", async () => {
		dir = await tempDir();
		const sink = new WebPushSink({
			dataDir: dir,
			transport: async (sub) => ({ statusCode: sub.endpoint.endsWith("/gone") ? 410 : sub.endpoint.endsWith("/broken") ? 500 : 201 }),
		});
		for (const name of ["a", "gone", "broken"]) sink.subscribe(subscription(`https://push.example/${name}`));
		await expect(sink.send({ category: "vault", title: "t", body: "b", tag: "vault", url: "/", count: 1, at: 1 })).rejects.toThrow(/push service answered 500/);
		expect(sink.subscriptions.map((s) => s.endpoint).sort()).toEqual(["https://push.example/a", "https://push.example/broken"]);
		sink.close();
	});

	it("Web Push: a 410 that answers after another device's 500 still drops its device", async () => {
		dir = await tempDir();
		const sink = new WebPushSink({
			dataDir: dir,
			transport: async (sub) => {
				if (sub.endpoint.endsWith("/gone")) {
					await new Promise((r) => setTimeout(r, 20));
					return { statusCode: 410 };
				}
				return { statusCode: sub.endpoint.endsWith("/broken") ? 500 : 201 };
			},
		});
		for (const name of ["gone", "broken"]) sink.subscribe(subscription(`https://push.example/${name}`));
		await expect(sink.send({ category: "vault", title: "t", body: "b", tag: "vault", url: "/", count: 1, at: 1 })).rejects.toThrow(/push service answered 500/);
		expect(sink.subscriptions.map((s) => s.endpoint)).toEqual(["https://push.example/broken"]);
		sink.close();
	});

	it("the real web-push transport sends an encrypted, VAPID-signed request to the push service", async () => {
		dir = await tempDir();
		let seen: { headers: IncomingHttpHeaders; body: Buffer } | undefined;
		const server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", () => {
				seen = { headers: req.headers, body: Buffer.concat(chunks) };
				res.writeHead(201);
				res.end();
			});
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		try {
			const port = (server.address() as AddressInfo).port;
			const sink = new WebPushSink({ dataDir: dir, transport: webPushTransport });
			sink.subscribe(subscription(`http://127.0.0.1:${port}/push/abc`));
			await sink.send({ category: "approval", title: "Approval needed on prod", body: "bash (write): systemctl restart nginx", tag: "approval", url: "/", count: 1, at: 1 });
			expect(seen?.headers["content-encoding"]).toBe("aes128gcm");
			expect(seen?.headers.authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
			expect(seen?.headers.ttl).toBe(String(6 * 3600));
			expect(seen?.headers.topic).toBe("approval");
			expect(seen?.body.toString("latin1")).not.toContain("Approval needed");
		} finally {
			server.close();
		}
	});

	it("outbound webhook (json and ntfy) and the dead-man's switch", async () => {
		const requests: { url: string; init: RequestInit }[] = [];
		const fakeFetch = (async (url: string, init: RequestInit) => {
			requests.push({ url, init });
			return new Response("", { status: 200 });
		}) as unknown as typeof fetch;
		const n: OutgoingNotification = { category: "approval", title: "Approval needed on prod", body: "bash (write): touch x", tag: "approval", url: "/", count: 1, at: 5 };
		await new OutboundWebhookSink({ url: "https://hooks.example/x", fetch: fakeFetch }).send(n);
		expect(JSON.parse(String(requests[0]!.init.body))).toEqual({ title: n.title, body: n.body, category: "approval", url: "/", count: 1, at: 5 });
		await new OutboundWebhookSink({ url: "https://ntfy.example/topic", format: "ntfy", fetch: fakeFetch }).send(n);
		expect(requests[1]!.init.body).toBe(n.body);
		expect((requests[1]!.init.headers as Record<string, string>).Title).toBe(n.title);
		// Configured in the settings database (Settings → Notifications); off by default, followed live.
		dir = await tempDir();
		const settings = SettingsStore.open(dir);
		expect(buildOutboundSink(settings)).toBeUndefined();
		expect(buildHeartbeat(settings, async () => true)).toBeUndefined();
		expect(outboundSinkFrom(settings).name).toBe("none");
		const live = heartbeatFrom(settings, async () => true);
		expect(live.active).toBe(false);
		settings.save(NOTIFY_SECTION, { outboundUrl: "https://ntfy.example/t", outboundFormat: "ntfy", heartbeatUrl: "https://hc.example/p", heartbeatIntervalSeconds: 30 });
		settings.secrets.set(NOTIFY_TOKEN_SECRET, "notify-token-123456");
		expect(buildOutboundSink(settings)).toBeInstanceOf(OutboundWebhookSink);
		expect(outboundSinkFrom(settings).name).toBe("outbound");
		expect(buildHeartbeat(settings, async () => true)).toBeInstanceOf(DeadMansSwitch);
		expect(live.active).toBe(true);
		expect(() => settings.save(NOTIFY_SECTION, { outboundUrl: "ftp://x", outboundFormat: "json", heartbeatIntervalSeconds: 60 })).toThrow(/http/);
		expect(await everywhereButSecrets(dir, settings.db)).not.toContain("notify-token-123456");
		settings.close();

		let healthy = true;
		const pings: string[] = [];
		const dms = new DeadMansSwitch({ url: "https://hc.example/ping/abc", intervalMs: 60_000, healthy: async () => healthy, fetch: (async (url: string) => { pings.push(url); return new Response("ok"); }) as unknown as typeof fetch });
		expect(await dms.beat()).toBe(true);
		healthy = false;
		expect(await dms.beat()).toBe(false);
		expect(pings).toEqual(["https://hc.example/ping/abc"]);
	});

	it("the live dead-man's switch reports why it did not ping, for Settings → Notifications", async () => {
		dir = await tempDir();
		const settings = SettingsStore.open(dir);
		const live = heartbeatFrom(settings, async () => false);
		live.start();
		expect(live.error()).toBeUndefined();
		settings.save(NOTIFY_SECTION, { outboundFormat: "json", heartbeatUrl: "https://hc.example/p", heartbeatIntervalSeconds: 60 });
		await waitFor(() => live.error() !== undefined, 2000, "the first beat");
		expect(live.error()).toMatch(/unhealthy/);
		live.stop();
		expect(live.error()).toBeUndefined();
		settings.close();
	});

	it("notifies a new approval and a failed run; push subscription frames", async () => {
		dir = await tempDir();
		const pushed: OutgoingNotification[] = [];
		app = await boot({ dataDir: dir, hosts: HOSTS, faux: scriptedFaux(), guard: realGuard(dir), notify: { sinks: [{ name: "test", send: async (n) => void pushed.push(n) }], coalesceMs: 20, pushTransport: async () => ({ statusCode: 201 }) } });
		expect(await app.notify.healthy()).toBe(true);
		const client = await TestClient.connect(app.url);
		try {
			const info = await client.request({ type: "push_info" });
			expect(info.ok && (info.data as { publicKey: string }).publicKey).toBe(app.notify.push.vapid.publicKey);
			expect((await client.request({ type: "push_subscribe", subscription: subscription("https://push.example/me") })).ok).toBe(true);
			expect(app.notify.push.subscriptions).toHaveLength(1);
			expect((await client.request({ type: "push_unsubscribe", endpoint: "https://push.example/me" })).ok).toBe(true);
			expect(app.notify.push.subscriptions).toHaveLength(0);
			const root = String(app.runtime.rootId);
			await client.request({ type: "submit", conversationId: root, text: "touch prod n1", requestId: "n1" });
			await client.next<Extract<ServerFrame, { type: "approvals" }>>((f) => f.type === "approvals" && f.approvals.length === 1);
			const push = await waitFor(() => pushed.find((p) => p.category === "approval"), 5000, "approval push");
			expect(push).toMatchObject({ title: "Approval needed on prod", url: `/?conv=${root}` });
			expect(push.body).toContain("touch /tmp/e2e-n1");
			await client.request({ type: "submit", conversationId: (await client.request({ type: "new_conversation" }).then((a) => (a.ok ? (a.data as { conversationId: string }).conversationId : ""))), text: "break", requestId: "b1" });
			await waitFor(() => pushed.find((p) => p.category === "run_failed"), 8000, "run failed push");
		} finally {
			client.close();
		}
	}, 30_000);
});
