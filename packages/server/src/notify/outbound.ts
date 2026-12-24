/**
 * Optional generic outbound webhook notifier, configured in the settings database (src/notify/settings.ts; the URL
 * may carry a token): where to POST, the format (json: {title, body, category, url, count, at}; ntfy: the body as text
 * with Title/Tags/Click headers, https://ntfy.sh/<topic>) and an optional bearer token. The URL is never logged.
 */
import type { NotifySink, OutgoingNotification } from "./notifier.ts";

export class OutboundWebhookSink implements NotifySink {
	readonly name = "outbound";
	readonly ownerOnly = true;
	readonly #url: string;
	readonly #format: "json" | "ntfy";
	readonly #token: string | undefined;
	readonly #fetch: typeof fetch;

	constructor(options: { url: string; format?: "json" | "ntfy"; token?: string; fetch?: typeof fetch }) {
		this.#url = options.url;
		this.#format = options.format ?? "json";
		this.#token = options.token;
		this.#fetch = options.fetch ?? fetch;
	}

	async send(n: OutgoingNotification): Promise<void> {
		const headers: Record<string, string> = {};
		if (this.#token !== undefined) headers.Authorization = `Bearer ${this.#token}`;
		let body: string;
		if (this.#format === "ntfy") {
			headers["Content-Type"] = "text/plain; charset=utf-8";
			// Header values must be ASCII-safe.
			headers.Title = n.title.replace(/[^\x20-\x7e]/g, "?");
			headers.Tags = n.category;
			if (n.category === "approval") headers.Priority = "high";
			body = n.body;
		} else {
			headers["Content-Type"] = "application/json";
			body = JSON.stringify({ title: n.title, body: n.body, category: n.category, url: n.url, count: n.count, at: n.at });
		}
		const response = await this.#fetch(this.#url, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) });
		if (!response.ok) throw new Error(`outbound notifier answered ${response.status}`);
	}
}
