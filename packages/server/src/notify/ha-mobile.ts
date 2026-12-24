/**
 * Pushes a notification to a person's phone through Home Assistant's `notify.mobile_app_<device>` service. A
 * notification for a household user goes to that user's own phone (their `notifyTarget`); one without a user (a vault
 * wait) goes to the phone of every active admin who set one. Never to anybody else.
 */
import type { AuthStore } from "../auth/store.ts";
import type { HaClient } from "../ha/client.ts";
import type { NotifySink, OutgoingNotification } from "./notifier.ts";

/** The Supervisor's own API, which lets an add-on read about itself. */
const SUPERVISOR_URL = "http://supervisor";
/** The add-on's slug carries its repository's prefix (`a1b2c3d4_jeffi`). */
const SLUG = /^[A-Za-z0-9_-]{1,100}$/;
const SERVICE = /^mobile_app_[a-z0-9_]+$/;

export class HaMobileNotifySink implements NotifySink {
	readonly name = "ha-mobile";
	readonly #auth: Pick<AuthStore, "actorById" | "listUsers">;
	readonly #ha: Pick<HaClient, "status" | "callService">;
	readonly #supervisor: { url: string; token: string | undefined; timeoutMs: number };
	#slug: string | undefined;

	constructor(options: {
		auth: Pick<AuthStore, "actorById" | "listUsers">;
		ha: Pick<HaClient, "status" | "callService">;
		/** $SUPERVISOR_TOKEN: set inside the add-on. */
		supervisorToken?: string;
		/** Tests point these at a stand-in. */
		supervisorUrl?: string;
		supervisorTimeoutMs?: number;
	}) {
		this.#auth = options.auth;
		this.#ha = options.ha;
		this.#supervisor = { url: options.supervisorUrl ?? SUPERVISOR_URL, token: options.supervisorToken, timeoutMs: options.supervisorTimeoutMs ?? 2000 };
	}

	async send(n: OutgoingNotification): Promise<void> {
		if (!this.#ha.status().connected) return;
		const targets =
			n.userId === undefined
				? this.#auth.listUsers().filter((u) => u.role === "admin" && !u.disabled).map((u) => u.notifyTarget)
				: [(() => {
						const actor = this.#auth.actorById(n.userId);
						return actor === undefined || actor.disabled ? undefined : actor.notifyTarget;
					})()];
		const services = new Set(targets.flatMap((t) => (t === undefined ? [] : [t.replace(/^notify\./, "")])).filter((t) => SERVICE.test(t)));
		if (services.size === 0) return;
		const address = await this.#address(n);
		const click = address === undefined ? {} : { url: address, clickAction: address };
		await Promise.all(
			[...services].map((service) =>
				this.#ha.callService("notify", service, { title: n.title, message: n.body, data: { tag: n.tag, ...click } }),
			),
		);
	}

	/**
	 * What a tap opens: inside the add-on its page (and the chat there), else the app's own public address, if it has one.
	 * The page is `/app/<slug>`: the add-on's own `/<slug>` exists only while it is shown in the sidebar.
	 */
	async #address(n: OutgoingNotification): Promise<string | undefined> {
		if (this.#ha.status().source !== "supervisor") return /^https?:\/\//.test(n.url) ? n.url : undefined;
		const slug = await this.#ownSlug();
		if (slug === undefined) return undefined;
		return n.conversationId === undefined ? `/app/${slug}` : `/app/${slug}/chat/${encodeURIComponent(n.conversationId)}`;
	}

	/** Asked until it is known. A wrong address shows the person an error page, so an unknown slug is never guessed. */
	async #ownSlug(): Promise<string | undefined> {
		const { url, token, timeoutMs } = this.#supervisor;
		if (this.#slug !== undefined || token === undefined) return this.#slug;
		try {
			const response = await fetch(`${url}/addons/self/info`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
			const body = (await response.json()) as { data?: { slug?: unknown } } | null;
			const slug = response.ok ? body?.data?.slug : undefined;
			if (typeof slug === "string" && SLUG.test(slug)) this.#slug = slug;
		} catch {
			// Unreachable, too slow or not JSON: this notification goes without an address, and the next one asks again.
		}
		return this.#slug;
	}
}
