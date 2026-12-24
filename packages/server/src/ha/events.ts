/**
 * Listening to Home Assistant: state changes by entity id, named events, and "connected". HaClient owns the socket and
 * reports into this; listeners stay across reconnects. State changes are only what arrives live: snapshots fire nothing,
 * and what changed while disconnected stays missed. Each event type has one `subscribe_events`, however many listen.
 */
import type { HaEntityState } from "./types.ts";

type Unsubscribe = () => void;
/** Sends a command; `id` is the message id it went out with, which names a subscription in Home Assistant. */
type Send = (command: Record<string, unknown>) => { id: number; done: Promise<unknown> };
/** `old` is absent for a new entity, `next` for a removed one. */
type StateListener = (old: HaEntityState | undefined, next: HaEntityState | undefined) => void;

export interface HaEventListener {
	event(data: Record<string, unknown>): void;
	/** Why Home Assistant did not take the subscription; undefined once it has. */
	refused?(reason: string | undefined): void;
}

interface Named {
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
			console.warn(`[ha] an event listener failed: ${(error as Error).message}`);
		}
	}
}

export class HaEvents {
	readonly #send: Send;
	#live = false;
	readonly #states = new Map<string, Set<StateListener>>();
	readonly #named = new Map<string, Named>();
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
		const own: HaEventListener = { event: (data) => listener.event(data), refused: (reason) => listener.refused?.(reason) };
		let named = this.#named.get(type);
		if (named === undefined) {
			named = { listeners: new Set([own]) };
			this.#named.set(type, named);
			if (this.#live) this.#subscribe(type, named);
		} else {
			named.listeners.add(own);
			const { refused } = named;
			if (refused !== undefined) each([own], (l) => l.refused!(refused));
		}
		const { listeners } = named;
		return () => {
			if (!listeners.delete(own) || listeners.size > 0) return;
			const { id } = this.#named.get(type)!;
			this.#named.delete(type);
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
		for (const [type, named] of this.#named) this.#subscribe(type, named);
		each(this.#connects, (listener) => listener());
	}

	disconnected(): void {
		this.#live = false;
		for (const named of this.#named.values()) delete named.id;
	}

	stateChanged(entityId: string, old: HaEntityState | undefined, next: HaEntityState | undefined): void {
		each(this.#states.get(entityId), (listener) => listener(old, next));
	}

	/** Hand an event message to the listeners of its subscription; false when it belongs to none of them. */
	deliver(id: number, data: Record<string, unknown> | undefined): boolean {
		const named = [...this.#named.values()].find((n) => n.id === id);
		if (named === undefined) return false;
		// An event shows that it was taken, also when the answer came too late.
		this.#report(named, undefined);
		each(named.listeners, (listener) => listener.event(data ?? {}));
		return true;
	}

	#subscribe(type: string, named: Named): void {
		const { id, done } = this.#send({ type: "subscribe_events", event_type: type });
		named.id = id;
		// A failed answer keeps the id: Home Assistant may still take a subscription after the command has timed out.
		const answered = (reason: string | undefined) => {
			// A newer subscription, or a lost connection, makes this answer of no interest.
			if (named.id === id) this.#report(named, reason);
		};
		done.then(
			() => answered(undefined),
			(error: Error) => answered(error.message),
		);
	}

	#report(named: Named, reason: string | undefined): void {
		if (named.refused === reason) return;
		named.refused = reason;
		each(named.listeners, (listener) => listener.refused!(reason));
	}
}
