/**
 * Pushes a notification to a person's phone through Home Assistant's `notify.mobile_app_<device>` service. A
 * notification for a household user goes to that user's own phone (their `notifyTarget`); one without a user (a vault
 * wait) goes to the phone of every active admin who set one. Never to anybody else.
 */
import type { AuthStore } from "../auth/store.ts";
import type { HaClient } from "../ha/client.ts";
import type { Supervisor } from "../ha/supervisor.ts";
import type { NotifySink, OutgoingNotification } from "./notifier.ts";

const SERVICE = /^mobile_app_[a-z0-9_]+$/;

export class HaMobileNotifySink implements NotifySink {
	readonly name = "ha-mobile";
	readonly #auth: Pick<AuthStore, "actorById" | "listUsers">;
	readonly #ha: Pick<HaClient, "status" | "callService">;
	readonly #supervisor: Pick<Supervisor, "ownSlug"> | undefined;

	constructor(options: {
		auth: Pick<AuthStore, "actorById" | "listUsers">;
		ha: Pick<HaClient, "status" | "callService">;
		/** Set inside the add-on. */
		supervisor?: Pick<Supervisor, "ownSlug"> | undefined;
	}) {
		this.#auth = options.auth;
		this.#ha = options.ha;
		this.#supervisor = options.supervisor;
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
	 * The page is `/app/<slug>`: the add-on's own `/<slug>` exists only while it is shown in the sidebar. A wrong address
	 * shows the person an error page, so without the slug there is none.
	 */
	async #address(n: OutgoingNotification): Promise<string | undefined> {
		if (this.#ha.status().source !== "supervisor") return /^https?:\/\//.test(n.url) ? n.url : undefined;
		const slug = await this.#supervisor?.ownSlug();
		if (slug === undefined) return undefined;
		return n.conversationId === undefined ? `/app/${slug}` : `/app/${slug}/chat/${encodeURIComponent(n.conversationId)}`;
	}
}
