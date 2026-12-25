/**
 * Applets in Home Assistant, over Home Assistant's own MQTT connection: `mqtt.publish` to write, `mqtt/subscribe` to
 * listen. No broker settings, and nothing of any person: only `haApplets()` and finished runs go out.
 *
 * Publishing is one comparison: what should be retained on the broker against what was sent, one message at a time, the
 * next only once the last was taken. So nothing old overwrites something newer, a failed message is sent again, and
 * what should no longer be there (a deleted applet, the switch turned off, an answer that aged, a leftover that arrives
 * on the own subscription) is cleared with an empty message.
 */
import type { MqttSettingsMeta, MqttSettingsValues } from "@jeffi/shared/protocol";
import type { HaClient } from "../ha/client.ts";
import { defineSection, type SettingsStore } from "../store/settings.ts";
import { realTimer, type Timer } from "./clock.ts";
import { type CommandApplets, MqttCommands } from "./mqtt-commands.ts";
import { deviceMessages, MESSAGE_MAX_BYTES, type MqttTopics, mqttTopics, runMessage } from "./mqtt-messages.ts";
import type { AppletService, FinishedRun } from "./service.ts";
import { finishedData } from "./triggers.ts";

/** Settings → Home Assistant: a section of its own, since saving `ha` reconnects. */
export const MQTT_SECTION = defineSection<MqttSettingsValues>({
	id: "mqtt",
	defaults: () => ({ enabled: false }),
	parse: (raw) => ({ enabled: ((raw ?? {}) as Partial<MqttSettingsValues>).enabled === true }),
});

/** What changes within this goes out together: an applet written in a loop does not flood Home Assistant. */
const GATHER_MS = 250;
const RETRY_FIRST_MS = 1000;
/** The longest wait after a failed publish or a refused subscription; each in a row doubles it up to this. */
const RETRY_MAX_MS = 60_000;
/** Commands over all topics; more are dropped. A person who moves inputs stays far below it. */
const COMMANDS_PER_SECOND = 30;
/** How long a stop waits for `offline` to be taken. */
const GOODBYE_MS = 2000;
const FINISHED_WAITING_MAX = 100;
const CONTROLS = new Set(["button", "number", "text", "select"]);

export interface AppletMqttOptions {
	ha: Pick<HaClient, "events" | "callService" | "snapshot" | "status">;
	applets: CommandApplets & Pick<AppletService, "onChange" | "onRunFinished">;
	settings: SettingsStore;
	/** This install's random id, so that two Jeffis on one broker never clean up each other. */
	install: string;
	timer?: Timer;
}

export class AppletMqtt {
	readonly #options: AppletMqttOptions;
	readonly #topics: MqttTopics;
	readonly #timer: Timer;
	readonly #commands: MqttCommands;
	/** Retained on the broker, as far as known; undefined: it may be there, but counts as unsent. */
	readonly #sent = new Map<string, string | undefined>();
	/** Finished runs still to tell, the oldest first. */
	#finished: string[] = [];
	/** Home Assistant took the subscription on this connection, so MQTT is there to publish to. */
	#ready = false;
	#refused = false;
	/** A publish failed and no pass has got through since. */
	#failing = false;
	#subscriptions: (() => void)[] = [];
	/** The commands of the second that goes, and what ends it. */
	#commandCount = 0;
	#second: (() => void) | undefined;
	#off: (() => void)[] = [];
	#gather: (() => void) | undefined;
	/** The one wait: before publishing is tried again, or before a refused subscription is asked again. */
	#retry: (() => void) | undefined;
	#retryMs = RETRY_FIRST_MS;
	/** The pass that is publishing, and whether something changed while it did. */
	#pass: Promise<void> | undefined;
	#again = false;
	/** Bumped when what a pass is doing no longer holds. */
	#epoch = 0;
	#closed = false;
	readonly #listeners = new Set<() => void>();

	constructor(options: AppletMqttOptions) {
		this.#options = options;
		this.#topics = mqttTopics(options.install);
		this.#timer = options.timer ?? realTimer;
		this.#commands = new MqttCommands(this.#topics, options.applets, this.#timer, () => this.#schedule());
	}

	get #on(): boolean {
		return this.#options.settings.value(MQTT_SECTION).enabled;
	}

	start(): void {
		const { applets, settings } = this.#options;
		this.#off = [
			applets.onChange(() => this.#schedule()),
			applets.onRunFinished((run) => this.#runFinished(run)),
			settings.onChange(MQTT_SECTION, () => this.#switched()),
		];
		this.#subscribe();
	}

	/** Shut down, before the connection to Home Assistant goes. */
	async stop(): Promise<void> {
		await this.offline();
		this.#closed = true;
		for (const off of [...this.#off, ...this.#subscriptions]) off();
		this.#gather?.();
		this.#retry?.();
		this.#second?.();
		this.#commands.clear();
		this.#listeners.clear();
	}

	/**
	 * Say `offline` and publish nothing more until Home Assistant takes the subscription again: before a clean stop and
	 * before the connection settings change.
	 */
	async offline(): Promise<void> {
		const ready = this.#ready;
		this.#ready = false;
		this.#epoch++;
		if (!ready || !this.#on) return;
		let cancel: (() => void) | undefined;
		const waited = new Promise<void>((resolve) => (cancel = this.#timer(resolve, GOODBYE_MS)));
		const goodbye = (async () => {
			await this.#pass;
			await this.#publish(this.#topics.status, "offline", true);
		})();
		// Home Assistant may be gone already: then there is nobody to tell.
		await Promise.race([goodbye.catch(() => undefined), waited]);
		cancel?.();
		this.#sent.set(this.#topics.status, undefined);
	}

	/** Called when the switch was turned, Home Assistant's MQTT came or was missed, or publishing failed or worked again. */
	onStateChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Entities that already have an id of an applet and are not MQTT's: Home Assistant would add `_2` for good. */
	held(): string[] {
		const { entities, states } = this.#options.ha.snapshot();
		const platforms = new Map(entities.map((e) => [e.entity_id, e.platform]));
		// One made in YAML without a unique id has a state and no registry entry.
		const present = new Set(states.map((s) => s.entity_id));
		return this.#options.applets.haApplets().flatMap((a) => a.entities.map((e) => e.id).filter((id) => (platforms.has(id) ? platforms.get(id) !== "mqtt" : present.has(id))));
	}

	connected(): boolean {
		return this.#options.ha.status().connected;
	}

	meta(): MqttSettingsMeta {
		const applets = this.#options.applets.haApplets();
		const blocker = !this.connected() ? "not-connected" : this.#refused ? "no-mqtt" : undefined;
		return {
			...(blocker === undefined ? {} : { blocker }),
			...(this.#failing ? { failing: true } : {}),
			topic: this.#topics.base,
			held: this.held(),
			controls: applets.flatMap((a) => a.entities).filter((e) => CONTROLS.has(e.kind)).length,
			calls: applets.filter((a) => a.triggers.some((t) => t.kind === "call")).length,
		};
	}

	// ---- listening ----

	#subscribe(): void {
		const { events } = this.#options.ha;
		const listen = (topic: string, more: { accepted?: () => void; refused?: (reason: string | undefined) => void } = {}) =>
			events.subscribe({ type: "mqtt/subscribe", topic }, { event: (message) => this.#received(message), ...more });
		this.#subscriptions = [
			listen(this.#topics.all, { accepted: () => this.#accepted(), refused: (reason) => this.#refusedBy(reason) }),
			listen(this.#topics.devices),
			listen("homeassistant/status"),
		];
	}

	/** Subscribe anew. */
	#ask(): void {
		for (const off of this.#subscriptions) off();
		this.#subscribe();
	}

	#accepted(): void {
		this.#ready = true;
		this.#refused = false;
		this.#retry?.();
		this.#retry = undefined;
		this.#retryMs = RETRY_FIRST_MS;
		this.#republish();
		this.#tell();
	}

	/**
	 * Home Assistant has no MQTT (yet). It says nothing when MQTT is set up in a component that is already loaded, so
	 * it is asked again after a while.
	 */
	#refusedBy(reason: string | undefined): void {
		// Taken after all: an event of this subscription showed it, although its command had timed out.
		if (reason === undefined) {
			if (this.#refused) this.#accepted();
			return;
		}
		this.#ready = false;
		const known = this.#refused;
		this.#refused = true;
		this.#wait();
		if (!known) this.#tell();
	}

	#received({ topic, payload, retain }: Record<string, unknown>): void {
		if (typeof topic !== "string" || typeof payload !== "string") return;
		if (topic === "homeassistant/status") {
			if (payload === "online") this.#republish();
			return;
		}
		const found = this.#topics.read(topic);
		if (found === undefined) return;
		if (found.kind === "retained") {
			// Only what the broker had before: our own messages come back without the flag.
			if (retain !== true || payload === "" || (this.#sent.has(topic) && this.#sent.get(topic) === undefined)) return;
			this.#sent.set(topic, payload.length > MESSAGE_MAX_BYTES ? "" : payload);
			return this.#schedule();
		}
		// A retained command would be done again after every restart.
		if (retain === true || !this.#on || !this.#admit()) return;
		if (found.kind === "run") return this.#commands.call(found.slug, payload);
		const done = found.kind === "press" ? this.#commands.press(found.slug, found.key, payload) : this.#commands.input(found.slug, found.key, payload);
		if (done) return;
		// Show what is true again, if there is something to show: any name can be sent.
		const state = this.#topics.state(found.slug);
		if (!this.#sent.has(state)) return;
		this.#sent.set(state, undefined);
		this.#schedule();
	}

	/** Whether one more command is taken in this second; asked before the database is read for it. */
	#admit(): boolean {
		this.#second ??= this.#timer(() => {
			const dropped = this.#commandCount - COMMANDS_PER_SECOND;
			this.#second = undefined;
			this.#commandCount = 0;
			if (dropped > 0) console.warn(`[mqtt] ${dropped} commands were dropped: more than ${COMMANDS_PER_SECOND} in a second`);
		}, 1000);
		return ++this.#commandCount <= COMMANDS_PER_SECOND;
	}

	// ---- publishing ----

	#switched(): void {
		this.#epoch++;
		this.#commands.clear();
		this.#finished = [];
		this.#republish();
		// Turned on, it does not wait to ask again.
		if (this.#on && this.#refused) this.#ask();
		this.#tell();
	}

	/** Everything counts as unsent. */
	#republish(): void {
		for (const topic of this.#sent.keys()) this.#sent.set(topic, undefined);
		this.#schedule();
	}

	#runFinished(run: FinishedRun): void {
		this.#commands.finished(run);
		if (!this.#on) return;
		this.#finished = [...this.#finished, runMessage(finishedData(run))].slice(-FINISHED_WAITING_MAX);
		this.#schedule();
	}

	#schedule(): void {
		if (this.#closed || this.#gather !== undefined || this.#retry !== undefined) return;
		this.#gather = this.#timer(() => {
			this.#gather = undefined;
			if (this.#pass !== undefined) this.#again = true;
			else this.#pass = this.#send().finally(() => this.#passed());
		}, GATHER_MS);
	}

	#passed(): void {
		this.#pass = undefined;
		if (this.#again) this.#schedule();
		this.#again = false;
	}

	/** What should be retained now, in the order it is sent. */
	#wanted(): Map<string, string> {
		const wanted = new Map<string, string>();
		if (!this.#on) return wanted;
		const applets = this.#options.applets.haApplets();
		const messages = applets.map((applet) => ({ slug: applet.slug, ...deviceMessages(this.#topics, applet) }));
		// The states first: an entity that is new reads its state as soon as it is there.
		for (const { slug, state } of messages) if (state !== undefined) wanted.set(this.#topics.state(slug), state);
		for (const { slug, config } of messages) {
			if (config !== undefined) wanted.set(this.#topics.config(slug), config);
			else console.warn(`[mqtt] ${slug} is not shown: its device message is too large`);
		}
		wanted.set(this.#topics.status, "online");
		for (const [topic, payload] of this.#commands.answers()) wanted.set(topic, payload);
		return wanted;
	}

	/** One pass: what differs, the removals first (a device before its state), then the finished runs. */
	async #send(): Promise<void> {
		const epoch = this.#epoch;
		try {
			// Off, the only messages are the empty ones that clean up.
			if (!this.#ready || !this.connected()) return;
			const wanted = this.#wanted();
			const gone = [...this.#sent.keys()].filter((topic) => !wanted.has(topic)).sort((a, b) => Number(b.endsWith("/config")) - Number(a.endsWith("/config")));
			const steps = [...gone.map((topic) => [topic, ""] as const), ...[...wanted].filter(([topic, payload]) => this.#sent.get(topic) !== payload)];
			for (const [topic, payload] of steps) {
				if (epoch !== this.#epoch) return;
				// Marked first: it may get there although the publish is reported as failed.
				this.#sent.set(topic, undefined);
				await this.#publish(topic, payload, true);
				if (payload === "") this.#sent.delete(topic);
				else this.#sent.set(topic, payload);
			}
			// After the states, so that an automation on a finished run reads the new ones.
			while (epoch === this.#epoch && this.#finished.length > 0) {
				const next = this.#finished[0]!;
				await this.#publish(this.#topics.finished, next, false);
				if (this.#finished[0] === next) this.#finished.shift();
			}
			this.#retryMs = RETRY_FIRST_MS;
			this.#setFailing(false);
		} catch (error) {
			this.#failed(error);
		}
	}

	#publish(topic: string, payload: string, retain: boolean): Promise<unknown> {
		return this.#options.ha.callService("mqtt", "publish", { topic, payload, retain });
	}

	#failed(error: unknown): void {
		// Once until it works again, however long that takes. Home Assistant's text could quote the message: only its code is logged.
		if (!this.#failing) console.warn(`[mqtt] publishing failed (${(error as { code?: string }).code ?? "no code"}); trying again until it works`);
		this.#republish();
		this.#setFailing(true);
		this.#wait();
	}

	/** Wait, longer each time, then ask for a refused subscription again, or else publish. */
	#wait(): void {
		this.#gather?.();
		this.#gather = undefined;
		this.#retry?.();
		this.#retry = this.#timer(() => {
			this.#retry = undefined;
			if (this.#refused) this.#ask();
			else this.#schedule();
		}, this.#retryMs);
		this.#retryMs = Math.min(this.#retryMs * 2, RETRY_MAX_MS);
	}

	#setFailing(failing: boolean): void {
		if (this.#failing === failing) return;
		this.#failing = failing;
		this.#tell();
	}

	#tell(): void {
		for (const listener of this.#listeners) listener();
	}
}
