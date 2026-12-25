/**
 * What the MQTT broker asks of the applets: press a button, set an input, call an applet. Everyone on the broker can
 * write these topics, so every value is checked here, and nothing that was sent is ever logged.
 *
 * A call is `{"id", "input"}`. Each good id gets one answer on a topic of its own, kept for 5 minutes.
 */
import { compile, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { Timer } from "./clock.ts";
import type { HaApplet, HaEntity } from "./ha-entities.ts";
import { misfit } from "./model.ts";
import { type MqttTopics, NUMBER_LIMIT, runMessage, TEXT_MAX } from "./mqtt-messages.ts";
import type { AppletService, FinishedRun } from "./service.ts";
import { finishedData } from "./triggers.ts";

const QUEUE_FULL = "too many runs are waiting; this one was dropped";
const REQUEST_MAX_BYTES = 64 * 1024;
/** Above this a request is not even read for its id. */
const PARSE_MAX = 1024 * 1024;
const ANSWER_KEPT_MS = 5 * 60_000;
/** Calls that wait for their run or have their answer kept: a flood of calls cannot fill the memory. */
const OPEN_MAX = 200;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const REQUEST = compile(obj({ id: str(), input: opt(map(unknown())) }));

export type CommandApplets = Pick<AppletService, "haApplets" | "trigger" | "requireReady" | "setInput">;

/** What goes into the log about a command that was not done: our own words only. */
const refused = (what: string, why: string): false => {
	console.warn(`[mqtt] ${what} was refused: ${why}`);
	return false;
};

function valueOf(entity: HaEntity, payload: string): number | string | undefined {
	if (entity.kind === "number") {
		const number = payload.trim() === "" ? NaN : Number(payload);
		return Math.abs(number) <= NUMBER_LIMIT ? number : undefined;
	}
	return entity.kind === "text" && [...payload].length > TEXT_MAX ? undefined : payload;
}

export class MqttCommands {
	readonly #topics: MqttTopics;
	readonly #applets: CommandApplets;
	readonly #timer: Timer;
	/** An answer was added or went. */
	readonly #changed: () => void;
	/** By answer topic: the answer while it is kept; undefined while the run goes. */
	readonly #open = new Map<string, string | undefined>();
	/** The answer topic of each run a call waits for. */
	readonly #runs = new Map<number, string>();
	readonly #cancel = new Set<() => void>();

	constructor(topics: MqttTopics, applets: CommandApplets, timer: Timer, changed: () => void) {
		this.#topics = topics;
		this.#applets = applets;
		this.#timer = timer;
		this.#changed = changed;
	}

	/** The answers to keep retained. */
	answers(): [topic: string, payload: string][] {
		return [...this.#open].flatMap(([topic, payload]) => (payload === undefined ? [] : [[topic, payload]]));
	}

	/** Forget every call. */
	clear(): void {
		for (const cancel of this.#cancel) cancel();
		this.#cancel.clear();
		this.#open.clear();
		this.#runs.clear();
	}

	/** False when the button was not pressed. */
	press(slug: string, key: string, payload: string): boolean {
		const applet = this.#applet(slug);
		if (payload !== "PRESS" || applet?.triggers.some((t) => t.kind === "button" && t.key === key) !== true) return refused("a button press", "there is no such button");
		try {
			return this.#applets.trigger(applet.id, "button", { button: key }) !== "dropped" || refused(`a press of ${slug}/${key}`, QUEUE_FULL);
		} catch (error) {
			return refused(`a press of ${slug}/${key}`, (error as Error).message);
		}
	}

	/** False when the value was not taken, or did not start its run. An input that starts a run is not saved while nothing can start one. */
	input(slug: string, key: string, payload: string): boolean {
		const applet = this.#applet(slug);
		const entity = applet?.entities.find((e) => e.key === key && (e.kind === "number" || e.kind === "text" || e.kind === "select"));
		if (applet === undefined || entity === undefined) return refused("an input", "there is no such input");
		const what = `a value for ${slug}/${key}`;
		const value = valueOf(entity, payload);
		if (value === undefined) return refused(what, "the input does not take it");
		try {
			const starts = applet.triggers.some((t) => t.kind === "input" && t.key === key);
			if (starts) this.#applets.requireReady(applet.id);
			this.#applets.setInput(applet.id, key, value);
			return !starts || this.#applets.trigger(applet.id, "input", { input: key, value }) !== "dropped" || refused(what, `it is saved, but ${QUEUE_FULL}`);
		} catch (error) {
			return refused(what, (error as Error).message);
		}
	}

	call(slug: string, payload: string): void {
		let request: unknown;
		try {
			request = payload.length > PARSE_MAX ? undefined : JSON.parse(payload);
		} catch {
			request = undefined; // Not JSON: the parser's message would quote it.
		}
		const id = (request as { id?: unknown } | null | undefined)?.id;
		if (typeof id !== "string" || !ID.test(id)) return void refused("a call", "it has no usable id");
		const topic = this.#topics.answer(slug, id);
		if (this.#open.has(topic)) return void refused("a call", "its id is in use");
		if (this.#open.size >= OPEN_MAX) return void refused("a call", "too many calls are open");
		this.#open.set(topic, undefined);
		const refuse = (error: string) => this.#answer(topic, runMessage({ applet: slug, ok: false, error }));
		if (Buffer.byteLength(payload, "utf8") > REQUEST_MAX_BYTES) return refuse("the request is too large");
		if (!REQUEST.check(request)) return refuse('the request is {"id": "...", "input": {...}}');
		const applet = this.#applet(slug);
		if (applet === undefined) return refuse("there is no such applet");
		const trigger = applet.triggers.find((t) => t.kind === "call");
		if (trigger === undefined) return refuse(`"${applet.name}" cannot be called: it has no call trigger`);
		const input = (request as { input?: Record<string, unknown> }).input ?? {};
		try {
			// Inside the `try`: a schema that the draft check could not see through makes `misfit` throw.
			const wrong = trigger.input === undefined ? undefined : misfit(trigger.input, input);
			if (wrong !== undefined) return refuse(`input: ${wrong}`);
			let run: number | undefined;
			const requested = this.#applets.trigger(applet.id, "call", input, {
				began: (runId) => {
					if (runId === undefined) refuse("the run did not begin");
					else this.#runs.set((run = runId), topic);
				},
				// Not after its answer, and not once the call is forgotten.
				lost: () => {
					if (run !== undefined && this.#runs.delete(run)) refuse("the run was lost: what it did is not known");
				},
			});
			if (requested === "dropped") refuse(QUEUE_FULL);
		} catch (error) {
			refuse((error as Error).message);
		}
	}

	/** A run ended: answer the call that waits for it. */
	finished(run: FinishedRun): void {
		const topic = this.#runs.get(run.runId);
		if (topic === undefined) return;
		this.#runs.delete(run.runId);
		this.#answer(topic, runMessage(finishedData(run)));
	}

	#answer(topic: string, payload: string): void {
		this.#open.set(topic, payload);
		const cancel = this.#timer(() => {
			this.#cancel.delete(cancel);
			this.#open.delete(topic);
			this.#changed();
		}, ANSWER_KEPT_MS);
		this.#cancel.add(cancel);
		this.#changed();
	}

	#applet(slug: string): HaApplet | undefined {
		return this.#applets.haApplets().find((a) => a.slug === slug);
	}
}
