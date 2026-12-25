/**
 * Listening to Home Assistant: state changes by entity id, subscriptions (named events, or any other command that
 * subscribes), and "connected". HaClient owns the socket and reports into this; listeners stay across reconnects. State
 * changes are only what arrives live: snapshots fire nothing, and what changed while disconnected stays missed. Each
 * command is sent once, however many listen.
 */
import type { HaEntityState } from "./types.ts";

type Unsubscribe = () => void;
/** Sends a command; `id` is the message id it went out with, which names a subscription in Home Assistant. */
type Send = (command: Record<string, unknown>) => { id: number; done: Promise<unknown> };
/** `old` is absent for a new entity, `next` for a removed one. */
type StateListener = (old: HaEntityState | undefined, next: HaEntityState | undefined) => void;

export interface HaEventListener {
	/** A named event's `data`; of another subscription, everything its message carries. */
	event(data: Record<string, unknown>): void;
	/** Home Assistant took the subscription, on this connection. */
	accepted?(): void;
	/** Why Home Assistant did not take the subscription; undefined once it has. */
	refused?(reason: string | undefined): void;
}

interface Subscription {
	command: Record<string, unknown>;
	listeners: Set<HaEventListener>;
	/** The id of the subscription on this connection. */
	id?: number;
	refused?: string;
}

/** One listener that throws does not stop the others. */
function each<T>(listeners: Iterable<T> | undefined, call: (listener: T) => void): void {
	for (const listener of [...(listeners ?? [])]) {
		try {
			call(listener);
		} catch (error) {
			console.warn(`[ha] an event listener failed:`, error);
		}
	}
}

export class HaEvents {
	readonly #send: Send;
	#live = false;
	readonly #states = new Map<string, Set<StateListener>>();
	readonly #subscriptions = new Map<string, Subscription>();
	readonly #connects = new Set<() => void>();

	constructor(send: Send) {
		this.#send = send;
	}

	onState(entityId: string, listener: StateListener): Unsubscribe {
		const set = this.#states.get(entityId) ?? new Set();
		this.#states.set(entityId, set.add(listener));
		return () => {
			if (set.delete(listener) && set.size === 0) this.#states.delete(entityId);
		};
	}

	onEvent(type: string, listener: HaEventListener): Unsubscribe {
		return this.subscribe({ type: "subscribe_events", event_type: type }, listener);
	}

	/** Subscribe with a command of Home Assistant that answers with event messages. */
	subscribe(command: Record<string, unknown>, listener: HaEventListener): Unsubscribe {
		const own: HaEventListener = { event: (data) => listener.event(data), accepted: () => listener.accepted?.(), refused: (reason) => listener.refused?.(reason) };
		const key = JSON.stringify(command);
		let found = this.#subscriptions.get(key);
		if (found === undefined) {
			found = { command, listeners: new Set([own]) };
			this.#subscriptions.set(key, found);
			if (this.#live) this.#subscribe(found);
		} else {
			found.listeners.add(own);
			const { refused } = found;
			if (refused !== undefined) each([own], (l) => l.refused!(refused));
		}
		const { listeners } = found;
		return () => {
			if (!listeners.delete(own) || listeners.size > 0) return;
			const { id } = this.#subscriptions.get(key)!;
			this.#subscriptions.delete(key);
			// A failure means there is no subscription: it was refused, or it goes with the connection.
			if (id !== undefined) void this.#send({ type: "unsubscribe_events", subscription: id }).done.catch(() => undefined);
		};
	}

	/** Each time the first snapshot of a connection has loaded. */
	onConnected(listener: () => void): Unsubscribe {
		this.#connects.add(listener);
		return () => void this.#connects.delete(listener);
	}

	// ---- what HaClient reports ----

	connected(): void {
		this.#live = true;
		for (const subscription of this.#subscriptions.values()) this.#subscribe(subscription);
		each(this.#connects, (listener) => listener());
	}

	disconnected(): void {
		this.#live = false;
		for (const subscription of this.#subscriptions.values()) delete subscription.id;
	}

	stateChanged(entityId: string, old: HaEntityState | undefined, next: HaEntityState | undefined): void {
		each(this.#states.get(entityId), (listener) => listener(old, next));
	}

	/** Hand what an event message carries to the listeners of its subscription; false when it belongs to none of them. */
	deliver(id: number, event: Record<string, unknown> | undefined): boolean {
		const found = [...this.#subscriptions.values()].find((s) => s.id === id);
		if (found === undefined) return false;
		// An event shows that it was taken, also when the answer came too late.
		this.#report(found, undefined);
		const carried = found.command.type === "subscribe_events" ? (event?.data as Record<string, unknown> | undefined) : event;
		each(found.listeners, (listener) => listener.event(carried ?? {}));
		return true;
	}

	#subscribe(subscription: Subscription): void {
		const { id, done } = this.#send(subscription.command);
		subscription.id = id;
		// A failed answer keeps the id: Home Assistant may still take a subscription after the command has timed out.
		// A newer subscription, or a lost connection, makes an answer of no interest.
		done.then(
			() => {
				if (subscription.id !== id) return;
				this.#report(subscription, undefined);
				each(subscription.listeners, (listener) => listener.accepted!());
			},
			(error: Error) => {
				if (subscription.id === id) this.#report(subscription, error.message);
			},
		);
	}

	#report(subscription: Subscription, reason: string | undefined): void {
		if (subscription.refused === reason) return;
		subscription.refused = reason;
		each(subscription.listeners, (listener) => listener.refused!(reason));
	}
}
