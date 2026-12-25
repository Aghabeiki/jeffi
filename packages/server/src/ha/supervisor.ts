/**
 * The Supervisor's own API, which an app (add-on) may use about itself: its slug, a restart, what it offers Home
 * Assistant. It exists only inside the Home Assistant app, where `$SUPERVISOR_TOKEN` is set. Home Assistant Core
 * behind the Supervisor's proxy is HaClient's.
 */
const SUPERVISOR_URL = "http://supervisor";
/** The app's slug carries its repository's prefix (`a1b2c3d4_jeffi`). */
const SLUG = /^[A-Za-z0-9_-]{1,100}$/;
const ANSWER_TIMEOUT_MS = 2000;

export class Supervisor {
	readonly #token: string;
	readonly #fetch: typeof fetch;
	readonly #timeoutMs: number;
	#slug: string | undefined;

	constructor(options: { token: string; fetch?: typeof fetch | undefined; /** How long the slug or an announcement may take (tests shorten it). */ timeoutMs?: number }) {
		this.#token = options.token;
		this.#fetch = options.fetch ?? fetch;
		this.#timeoutMs = options.timeoutMs ?? ANSWER_TIMEOUT_MS;
	}

	#headers(): Record<string, string> {
		return { Authorization: `Bearer ${this.#token}` };
	}

	/** Asked until it is known, then kept; undefined while it is not, never a guess. */
	async ownSlug(): Promise<string | undefined> {
		if (this.#slug !== undefined) return this.#slug;
		try {
			const response = await this.#fetch(`${SUPERVISOR_URL}/addons/self/info`, { headers: this.#headers(), signal: AbortSignal.timeout(this.#timeoutMs) });
			const body = (await response.json()) as { data?: { slug?: unknown } } | null;
			const slug = response.ok ? body?.data?.slug : undefined;
			if (typeof slug === "string" && SLUG.test(slug)) this.#slug = slug;
		} catch {
			// Unreachable, too slow or not JSON: the caller does without, and the next one asks again.
		}
		return this.#slug;
	}

	/** Offer a service to Home Assistant, which shows it under Devices & services. The same offer again changes nothing. */
	async announce(service: string, config: Record<string, string>): Promise<void> {
		const response = await this.#fetch(`${SUPERVISOR_URL}/discovery`, { method: "POST", headers: { ...this.#headers(), "Content-Type": "application/json" }, body: JSON.stringify({ service, config }), signal: AbortSignal.timeout(this.#timeoutMs) });
		if (!response.ok) throw new Error(`the Supervisor answered ${response.status}`);
	}

	/** Ask to be restarted; the answer says whether the Supervisor will. Rejects when it cannot be asked. */
	restart(): Promise<{ ok: boolean; status: number }> {
		return this.#fetch(`${SUPERVISOR_URL}/addons/self/restart`, { method: "POST", headers: this.#headers() });
	}
}
