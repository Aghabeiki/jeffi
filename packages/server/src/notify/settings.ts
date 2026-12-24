import type { NotifyValues } from "@jeffi/shared/protocol";
/**
 * Owner settings for outbound notifications and the dead-man's switch: the `notify` section of the settings database
 * (src/store/settings.ts), plus the outbound bearer token as the secret `notify/token`; edited in Settings →
 * Notifications. Both parts follow the settings live: the outbound sink reads them at every send, the heartbeat
 * restarts itself when they change. Defaults: no outbound webhook, no heartbeat.
 */
import { defineSection, SettingsError, type SettingsStore } from "../store/settings.ts";
import { DeadMansSwitch } from "./heartbeat.ts";
import type { NotifySink, OutgoingNotification } from "./notifier.ts";
import { OutboundWebhookSink } from "./outbound.ts";

export const NOTIFY_TOKEN_SECRET = "notify/token";

const httpUrl = (v: unknown, what: string): string | undefined => {
	if (v === undefined || v === null || v === "") return undefined;
	if (typeof v !== "string" || !/^https?:\/\/\S+$/.test(v)) throw new SettingsError(`${what} must start with http:// or https://`);
	return v;
};

export const NOTIFY_SECTION = defineSection<NotifyValues>({
	id: "notify",
	defaults: () => ({ outboundFormat: "json", heartbeatIntervalSeconds: 60 }),
	parse(raw) {
		const r = (raw ?? {}) as Partial<NotifyValues>;
		const outboundUrl = httpUrl(r.outboundUrl, "the notification URL");
		const heartbeatUrl = httpUrl(r.heartbeatUrl, "the heartbeat URL");
		const seconds = r.heartbeatIntervalSeconds ?? 60;
		if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 5 || seconds > 86_400) throw new SettingsError("the heartbeat interval must be 5 to 86400 seconds");
		return {
			outboundFormat: r.outboundFormat === "ntfy" ? "ntfy" : "json",
			heartbeatIntervalSeconds: seconds,
			...(outboundUrl === undefined ? {} : { outboundUrl }),
			...(heartbeatUrl === undefined ? {} : { heartbeatUrl }),
		};
	},
});

/** The outbound webhook sink the settings describe right now, if any. */
export function buildOutboundSink(settings: SettingsStore): OutboundWebhookSink | undefined {
	const s = settings.value(NOTIFY_SECTION);
	if (s.outboundUrl === undefined) return undefined;
	const token = settings.secrets.get(NOTIFY_TOKEN_SECRET);
	return new OutboundWebhookSink({ url: s.outboundUrl, format: s.outboundFormat, ...(token === undefined ? {} : { token }) });
}

/** The outbound sink that follows Settings → Notifications: it looks at the settings on every send (off = does nothing). */
export class LiveOutboundSink implements NotifySink {
	readonly ownerOnly = true;
	readonly #settings: SettingsStore;
	constructor(settings: SettingsStore) {
		this.#settings = settings;
	}
	get name(): string {
		return this.#settings.value(NOTIFY_SECTION).outboundUrl === undefined ? "none" : "outbound";
	}
	async send(n: OutgoingNotification): Promise<void> {
		await buildOutboundSink(this.#settings)?.send(n);
	}
}

export function outboundSinkFrom(settings: SettingsStore): LiveOutboundSink {
	return new LiveOutboundSink(settings);
}

/** The dead-man's switch the settings describe right now, if any. */
export function buildHeartbeat(settings: SettingsStore, healthy: () => Promise<boolean>): DeadMansSwitch | undefined {
	const s = settings.value(NOTIFY_SECTION);
	if (s.heartbeatUrl === undefined) return undefined;
	return new DeadMansSwitch({ url: s.heartbeatUrl, intervalMs: s.heartbeatIntervalSeconds * 1000, healthy });
}

/**
 * The dead-man's switch that follows Settings → Notifications: it (re)starts, changes its URL or interval, or stops when
 * they change. The switch doing the pings is rebuilt from the settings; this class is what the notifier starts and stops.
 */
export class LiveHeartbeat {
	readonly #settings: SettingsStore;
	readonly #probe: () => Promise<boolean>;
	#current: DeadMansSwitch | undefined;
	#unsubscribe: (() => void) | undefined;
	#running = false;

	constructor(settings: SettingsStore, healthy: () => Promise<boolean>) {
		this.#settings = settings;
		this.#probe = healthy;
	}

	/** A heartbeat URL is set (it beats, or will on the next healthy interval). */
	get active(): boolean {
		return this.#settings.value(NOTIFY_SECTION).heartbeatUrl !== undefined;
	}

	/** The switch doing the pings right now (undefined while no URL is set); for tests and the screen. */
	get inner(): DeadMansSwitch | undefined {
		return this.#current;
	}

	start(): void {
		if (this.#running) return;
		this.#running = true;
		this.#rebuild();
		this.#unsubscribe = this.#settings.onChange(NOTIFY_SECTION, () => this.#rebuild());
	}

	stop(): void {
		this.#running = false;
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#current?.stop();
		this.#current = undefined;
	}

	async beat(): Promise<boolean> {
		return (await this.#current?.beat()) ?? false;
	}

	/** Why the last beat did not ping (Settings → Notifications shows it); undefined when it did, or no URL is set. */
	error(): string | undefined {
		return this.#current?.lastError;
	}

	#rebuild(): void {
		this.#current?.stop();
		this.#current = buildHeartbeat(this.#settings, this.#probe);
		this.#current?.start();
	}
}

export function heartbeatFrom(settings: SettingsStore, healthy: () => Promise<boolean>): LiveHeartbeat {
	return new LiveHeartbeat(settings, healthy);
}
