/** Listening to Home Assistant: state changes by entity id and named events, against the local mock. */
import { describe, expect, it, vi } from "vitest";
import { HaEvents } from "../src/ha/events.ts";
import { setup, STATE_LIGHT } from "./ha-client-helpers.ts";

const LIGHT = "light.kitchen";
const light = (state: string) => ({ event_type: "state_changed", data: { entity_id: LIGHT, new_state: { ...STATE_LIGHT, state } } });
const poll = (get: () => unknown) => expect.poll(get, { timeout: 500, interval: 2 });

async function connected() {
	const rig = await setup();
	await rig.ha.reconfigure();
	const changes: [string | undefined, string | undefined][] = [];
	const listen = () => rig.ha.events.onState(LIGHT, (old, next) => changes.push([old?.state, next?.state]));
	const subscribed = (type: string) => rig.mock.commands.filter((c) => c.type === "subscribe_events" && c.event_type === type).length;
	const events = (type: string) => {
		const got: unknown[] = [];
		const refused: unknown[] = [];
		const off = rig.ha.events.onEvent(type, { event: (data) => got.push(data), refused: (reason) => refused.push(reason) });
		return { got, refused, off };
	};
	const reconnect = async () => {
		const before = rig.mock.connections;
		for (const ws of rig.mock.sockets) ws.terminate();
		await poll(() => rig.mock.connections > before && rig.ha.status().connected).toBe(true);
	};
	return { ...rig, changes, listen, subscribed, events, reconnect };
}

describe("state changes", () => {
	it("gives the old and the new state of that entity until unsubscribed, past a listener that throws", async () => {
		const { mock, ha, changes, listen } = await connected();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		ha.events.onState(LIGHT, () => {
			throw new Error("boom");
		});
		const off = listen();
		mock.emit({ event_type: "state_changed", data: { entity_id: "light.other", new_state: { entity_id: "light.other", state: "on", attributes: {} } } });
		mock.emit(light("off"));
		mock.emit({ event_type: "state_changed", data: { entity_id: LIGHT, new_state: null } });
		await poll(() => changes).toEqual([["on", "off"], ["off", undefined]]);
		expect(warn.mock.calls.join()).toContain("boom");
		off();
		const other = vi.fn();
		ha.events.onState(LIGHT, other);
		mock.emit(light("on"));
		await poll(() => other.mock.calls.length).toBe(1);
		expect(changes).toHaveLength(2);
		warn.mockRestore();
	});

	it("applies a change that arrives while the snapshot loads, without reporting it", async () => {
		const { mock, ha } = await setup();
		const listener = vi.fn();
		ha.events.onState(LIGHT, listener);
		mock.statesDelayMs = 30;
		const loading = ha.reconfigure();
		await poll(() => mock.commands.some((c) => c.type === "get_states")).toBe(true);
		mock.emit(light("off"));
		await loading;
		expect(ha.subsetOf([LIGHT]).states).toMatchObject([{ state: "off" }]);
		expect(listener).not.toHaveBeenCalled();
	});

	it("reports nothing for the snapshot of a reconnect, and goes on listening after it", async () => {
		const { mock, changes, listen, reconnect } = await connected();
		listen();
		mock.states = [{ ...STATE_LIGHT, state: "off" }];
		await reconnect();
		expect(changes).toEqual([]);
		mock.emit(light("on"));
		await poll(() => changes).toEqual([["off", "on"]]);
	});
});

describe("named events", () => {
	it("subscribes once for all listeners, again after a reconnect, and ends with the last one", async () => {
		const { mock, events, subscribed, reconnect } = await connected();
		const a = events("zha_event");
		const b = events("zha_event");
		await poll(() => subscribed("zha_event")).toBe(1);
		mock.emit({ event_type: "zha_event", data: { n: 1 } });
		await poll(() => [a.got, b.got]).toEqual([[{ n: 1 }], [{ n: 1 }]]);

		await reconnect();
		await poll(() => subscribed("zha_event")).toBe(2);
		a.off();
		mock.emit({ event_type: "zha_event", data: { n: 2 } });
		await poll(() => b.got.length).toBe(2);
		expect(a.got).toHaveLength(1);
		expect(mock.commands.some((c) => c.type === "unsubscribe_events")).toBe(false);
		b.off();
		await poll(() => [...mock.subscriptions.values()].flatMap((s) => [...s.values()]).filter((t) => t === "zha_event")).toHaveLength(1);
		expect(mock.commands.filter((c) => c.type === "unsubscribe_events")).toHaveLength(1);
	});

	it("subscribes what was asked for before the connection", async () => {
		const { mock, ha } = await setup();
		const got: unknown[] = [];
		ha.events.onEvent("zha_event", { event: (data) => got.push(data) });
		const connects = vi.fn();
		ha.events.onConnected(connects);
		await ha.reconfigure();
		expect(connects).toHaveBeenCalledTimes(1);
		await poll(() => mock.commands.some((c) => c.event_type === "zha_event")).toBe(true);
		mock.emit({ event_type: "zha_event", data: {} });
		await poll(() => got).toEqual([{}]);
	});

	it("delivers once an event type that the client follows itself", async () => {
		const { mock, events, subscribed } = await connected();
		const { got } = events("entity_registry_updated");
		await poll(() => subscribed("entity_registry_updated")).toBe(2);
		const last = events("zha_event");
		await poll(() => subscribed("zha_event")).toBe(1);
		mock.emit({ event_type: "entity_registry_updated", data: { n: 1 } });
		mock.emit({ event_type: "zha_event", data: {} });
		await poll(() => last.got.length).toBe(1);
		expect(got).toEqual([{ n: 1 }]);
	});

	it("tells the listeners of a refused subscription, and nothing else breaks", async () => {
		const { mock, ha, events, reconnect } = await connected();
		mock.refusedEvents.add("secret_event");
		const refused = events("secret_event");
		const other = events("zha_event");
		await poll(() => refused.refused).toEqual(["Unauthorized"]);
		expect(events("secret_event").refused).toEqual(["Unauthorized"]);
		mock.emit({ event_type: "zha_event", data: {} });
		await poll(() => other.got.length).toBe(1);
		expect(ha.status()).toMatchObject({ connected: true });
		expect(mock.connections).toBe(1);
		expect(other.refused).toEqual([]);

		mock.refusedEvents.clear();
		await reconnect();
		await poll(() => refused.refused).toEqual(["Unauthorized", undefined]);
	});
});

/** The hub over commands that the test answers when it likes. */
function answeredByTest() {
	const sent: Record<string, unknown>[] = [];
	const answers: ((error?: Error) => void)[] = [];
	const hub = new HaEvents((command) => {
		sent.push(command);
		const done = new Promise<void>((resolve, reject) => answers.push((error) => (error === undefined ? resolve() : reject(error))));
		return { id: sent.length, done };
	});
	hub.connected();
	const got: unknown[] = [];
	const refused: unknown[] = [];
	const off = hub.onEvent("zha_event", { event: (data) => got.push(data), refused: (reason) => refused.push(reason) });
	/** Answer the command of that message id, and let the hub hear it. */
	const answer = async (id: number, error?: string) => {
		answers[id - 1]!(error === undefined ? undefined : new Error(error));
		await new Promise((wake) => setImmediate(wake));
	};
	return { hub, sent, got, refused, off, answer };
}

describe("subscriptions of other commands", () => {
	const command = { type: "mqtt/subscribe", topic: "a/#" };

	it("sends the command once, gives the whole event, says each time it was taken and ends with the last listener", async () => {
		const { hub, sent, answer } = answeredByTest();
		const got: unknown[] = [];
		const accepted = vi.fn();
		const first = hub.subscribe(command, { event: (event) => got.push(event), accepted });
		const second = hub.subscribe({ ...command }, { event: () => undefined });
		expect(sent.filter((c) => c.type === "mqtt/subscribe")).toEqual([command]);
		await answer(2);
		hub.deliver(2, { topic: "a/b", payload: "x" });
		expect(got).toEqual([{ topic: "a/b", payload: "x" }]);
		hub.disconnected();
		hub.connected();
		await answer(4);
		expect(accepted).toHaveBeenCalledTimes(2);
		first();
		expect(sent.at(-1)).toMatchObject({ type: "mqtt/subscribe" });
		second();
		expect(sent.at(-1)).toEqual({ type: "unsubscribe_events", subscription: 4 });
	});
});

describe("late and overtaken answers", () => {
	it("delivers a subscription that was accepted after the command timed out, and can end it", async () => {
		const { hub, sent, got, refused, off, answer } = answeredByTest();
		await answer(1, "did not answer in time");
		expect(hub.deliver(1, { data: { n: 1 } })).toBe(true);
		hub.deliver(1, { data: { n: 2 } });
		expect(got).toEqual([{ n: 1 }, { n: 2 }]);
		expect(refused).toEqual(["did not answer in time", undefined]);
		off();
		expect(sent.at(-1)).toEqual({ type: "unsubscribe_events", subscription: 1 });
	});

	it("says nothing and unsubscribes nothing when the connection drops before the answer", async () => {
		const { hub, sent, refused, off, answer } = answeredByTest();
		hub.disconnected();
		await answer(1, "the connection closed");
		off();
		expect(refused).toEqual([]);
		expect(sent).toHaveLength(1);
	});

	it("unsubscribes at once when the last listener leaves before the answer, and then says nothing", async () => {
		const { hub, sent, refused, off, answer } = answeredByTest();
		off();
		expect(sent.at(-1)).toEqual({ type: "unsubscribe_events", subscription: 1 });
		await answer(1, "Unauthorized");
		expect(refused).toEqual([]);
		expect(hub.deliver(1, {})).toBe(false);
	});

	it("ignores a refusal of an older subscription", async () => {
		const { hub, got, refused, answer } = answeredByTest();
		hub.disconnected();
		hub.connected();
		await answer(2);
		await answer(1, "Unauthorized");
		expect(refused).toEqual([]);
		expect(hub.deliver(2, {})).toBe(true);
		expect(got).toHaveLength(1);
	});
});
