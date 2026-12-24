// The browser push subscriptions (`push_subscriptions` table): the only code that reads or writes them.
import type { PushSubscriptionJson } from "@jeffi/shared/protocol";
import type { SettingsStore } from "./settings.ts";

/** At most this many devices keep a subscription: the oldest go. */
const MAX_DEVICES = 20;

export class PushSubscriptions {
	readonly #store: SettingsStore;

	constructor(store: SettingsStore) {
		this.#store = store;
	}

	list(): PushSubscriptionJson[] {
		const rows = this.#store.db.prepare("SELECT endpoint, p256dh, auth FROM push_subscriptions ORDER BY created_at, endpoint").all() as { endpoint: string; p256dh: string; auth: string }[];
		return rows.map((r) => ({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }));
	}

	/** Store (or replace) one subscription; `subscription` is already validated. */
	add(subscription: PushSubscriptionJson): void {
		const db = this.#store.db;
		this.#store.transaction(() => {
			db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(subscription.endpoint);
			// created_at strictly increases so "the latest 20" is well defined even within one millisecond.
			const last = (db.prepare("SELECT MAX(created_at) AS m FROM push_subscriptions").get() as { m: number | null }).m ?? 0;
			db.prepare("INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?)").run(subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth, Math.max(Date.now(), Number(last) + 1));
			db.prepare("DELETE FROM push_subscriptions WHERE endpoint NOT IN (SELECT endpoint FROM push_subscriptions ORDER BY created_at DESC LIMIT ?)").run(MAX_DEVICES);
		});
	}

	remove(endpoint: string): boolean {
		return Number(this.#store.db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint).changes) > 0;
	}
}
