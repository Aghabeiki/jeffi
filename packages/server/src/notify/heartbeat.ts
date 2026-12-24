/**
 * Dead-man's switch: while the server is healthy (the store accepts a write), ping an outside URL every interval, so a
 * service such as healthchecks.io or Uptime Kuma (push monitor) notices when the server itself is down. Configured in the settings database (src/notify/settings.ts): the URL (usually carries a secret and
 * is never logged), GET on every healthy beat, and the interval (default 60 s).
 */
import { defineDoc } from "@earendil-works/pi-durable";

/** Written by the heartbeat probe to prove the store is writable. */
export const HeartbeatDoc = defineDoc<{ at: number }>({
	kind: "jeffi.heartbeat",
	version: 1,
	scope: "session",
	initial: () => ({ at: 0 }),
	checkpointWhen: () => true,
});

export interface HeartbeatOptions {
	url: string;
	intervalMs: number;
	/** Health probe: resolves true when healthy. */
	healthy: () => Promise<boolean>;
	fetch?: typeof fetch;
	onError?: (message: string) => void;
}

export class DeadMansSwitch {
	readonly #options: HeartbeatOptions;
	#timer: ReturnType<typeof setInterval> | undefined;
	#busy = false;
	pings = 0;
	lastError: string | undefined;

	constructor(options: HeartbeatOptions) {
		this.#options = options;
	}

	start(): void {
		if (this.#timer !== undefined) return;
		void this.beat();
		this.#timer = setInterval(() => void this.beat(), this.#options.intervalMs);
		this.#timer.unref?.();
	}

	stop(): void {
		if (this.#timer !== undefined) clearInterval(this.#timer);
		this.#timer = undefined;
	}

	/** One beat: probe, then ping only when healthy. */
	async beat(): Promise<boolean> {
		if (this.#busy) return false;
		this.#busy = true;
		try {
			const ok = await this.#options.healthy().catch(() => false);
			if (!ok) {
				this.lastError = "unhealthy: not pinging";
				return false;
			}
			const response = await (this.#options.fetch ?? fetch)(this.#options.url, { method: "GET", signal: AbortSignal.timeout(10_000) });
			if (!response.ok) throw new Error(`heartbeat URL answered ${response.status}`);
			this.pings++;
			this.lastError = undefined;
			return true;
		} catch (error) {
			this.lastError = (error as Error).message;
			this.#options.onError?.(this.lastError);
			return false;
		} finally {
			this.#busy = false;
		}
	}
}
