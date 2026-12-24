/**
 * Web Push sink. VAPID keys are generated on first use and kept in the settings database (secret `push/vapid`: the
 * private key, with the public key as its meta); browser subscriptions in its `push_subscriptions` table (src/store/push-subscriptions.ts). The payload is the OutgoingNotification's title, body, tag and
 * url only (encrypted end to end by the Web Push protocol); expired subscriptions (404/410) are dropped.
 */
import type { PushSubscriptionJson } from "@jeffi/shared/protocol";
import * as webpush from "web-push";
import { PushSubscriptions } from "../store/push-subscriptions.ts";
import { SettingsStore } from "../store/settings.ts";
import type { NotifySink, OutgoingNotification } from "./notifier.ts";

export type VapidKeys = { publicKey: string; privateKey: string; subject: string };

/** Sends one push message (default: web-push builds it, fetch sends it). Tests pass a stub. */
export type PushTransport = (subscription: PushSubscriptionJson, payload: string, options: { vapid: VapidKeys; ttlSeconds: number; topic: string }) => Promise<{ statusCode: number }>;

export const webPushTransport: PushTransport = async (subscription, payload, options) => {
	// web-push builds the request (aes128gcm encryption, VAPID JWT); we send it, so http endpoints work in tests too.
	const details = webpush.generateRequestDetails(subscription, payload, {
		vapidDetails: { subject: options.vapid.subject, publicKey: options.vapid.publicKey, privateKey: options.vapid.privateKey },
		TTL: options.ttlSeconds,
		topic: options.topic,
		urgency: "high",
	});
	const headers: Record<string, string> = {};
	for (const [key, value] of Object.entries(details.headers ?? {})) if (value !== undefined) headers[key] = String(value);
	const response = await fetch(details.endpoint, { method: details.method ?? "POST", headers, body: details.body ? new Uint8Array(details.body as Buffer) : null, signal: AbortSignal.timeout(10_000) });
	await response.arrayBuffer().catch(() => undefined);
	return { statusCode: response.status };
};

export const VAPID_SECRET = "push/vapid";

/** The VAPID key pair, created on first use. */
export function loadOrCreateVapid(source: string | SettingsStore, subject = "mailto:jeffi@localhost"): VapidKeys {
	const own = typeof source === "string";
	const store = own ? SettingsStore.open(source) : source;
	try {
		const entry = store.secrets.entry(VAPID_SECRET);
		if (entry !== undefined && typeof entry.meta.publicKey === "string") return { publicKey: entry.meta.publicKey, privateKey: entry.value, subject };
		const generated = webpush.generateVAPIDKeys();
		store.secrets.set(VAPID_SECRET, generated.privateKey, { meta: { publicKey: generated.publicKey } });
		return { publicKey: generated.publicKey, privateKey: generated.privateKey, subject };
	} finally {
		if (own) store.close();
	}
}

export function validSubscription(value: unknown): value is PushSubscriptionJson {
	if (value === null || typeof value !== "object") return false;
	const v = value as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
	if (typeof v.endpoint !== "string" || !/^https?:\/\//.test(v.endpoint) || v.endpoint.length > 2000) return false;
	return typeof v.keys?.p256dh === "string" && typeof v.keys.auth === "string" && v.keys.p256dh.length < 200 && v.keys.auth.length < 100;
}

export class WebPushSink implements NotifySink {
	readonly name = "webpush";
	readonly ownerOnly = true;
	readonly vapid: VapidKeys;
	readonly #store: SettingsStore;
	readonly #subscriptions: PushSubscriptions;
	/** True when this sink opened its own handle; an injected SettingsStore is closed by its owner. */
	readonly #ownsStore: boolean;
	readonly #transport: PushTransport;

	constructor(options: { dataDir: string; settings?: SettingsStore; transport?: PushTransport; subject?: string }) {
		const source = options.settings ?? options.dataDir;
		this.#ownsStore = options.settings === undefined;
		this.vapid = loadOrCreateVapid(source, options.subject);
		this.#store = typeof source === "string" ? SettingsStore.open(source) : source;
		this.#subscriptions = new PushSubscriptions(this.#store);
		this.#transport = options.transport ?? webPushTransport;
	}

	get subscriptions(): readonly PushSubscriptionJson[] {
		return this.#subscriptions.list();
	}

	subscribe(subscription: PushSubscriptionJson): void {
		if (!validSubscription(subscription)) throw new Error("invalid push subscription");
		this.#subscriptions.add(subscription);
	}

	unsubscribe(endpoint: string): boolean {
		return this.#subscriptions.remove(endpoint);
	}

	close(): void {
		if (this.#ownsStore) this.#store.close();
	}

	/** The exact JSON a device receives. */
	static payload(n: OutgoingNotification): string {
		return JSON.stringify({ title: n.title, body: n.body, tag: n.tag, url: n.url, count: n.count, category: n.category });
	}

	async send(n: OutgoingNotification): Promise<void> {
		const payload = WebPushSink.payload(n);
		const gone: string[] = [];
		const settled = await Promise.allSettled(
			this.subscriptions.map(async (subscription) => {
				const { statusCode } = await this.#transport(subscription, payload, { vapid: this.vapid, ttlSeconds: 6 * 3600, topic: n.tag });
				if (statusCode === 404 || statusCode === 410) gone.push(subscription.endpoint);
				else if (statusCode >= 400) throw new Error(`push service answered ${statusCode}`);
			}),
		);
		// A device the push service reports gone is dropped even when another device's push failed, however late it answered.
		for (const endpoint of gone) this.unsubscribe(endpoint);
		const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
		if (failed) throw failed.reason;
	}
}
