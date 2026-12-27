/** What one run may do to the server: its calls take turns, its schema work has one budget, and the script is not trusted. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAi } from "../src/applets/ai.ts";
import { misfit, schemaBudget } from "../src/applets/model.ts";
import { AppletStateStore } from "../src/applets/state-store.ts";
import { workTurns } from "../src/applets/turns.ts";
import { SecretMask } from "../src/vault/mask.ts";
import { appletRig } from "./applets-rig.ts";
import { content, serviceRig } from "./applets-service-rig.ts";
import { answer } from "./helpers.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const SLOW = "the format could not be checked in time; its `pattern` is the likely reason";

/** `performance.now()` stands still until the test moves it on. */
function heldClock() {
	let now = performance.now();
	vi.spyOn(performance, "now").mockImplementation(() => now);
	return (ms: number) => void (now += ms);
}

const turned = () => new Promise((resolve) => setImmediate(resolve));

describe("values from the script", () => {
	it("end only a step of this run that still runs, by its number", async () => {
		const rig = await appletRig({ connect: false });
		const result = await rig.execute(
			`await __applet("step.end", "__proto__", "TEXT");
			await step("done", () => 1);
			await __applet("step.end", 0, "late");
			await step("open", async () => { await __applet("step.end", "1", "a text"); await __applet("step.end", 7); await __applet("step.end", 1.5) })`,
		);
		expect(Object.keys(Array.prototype)).toEqual([]);
		expect(result).toMatchObject({ ok: true, steps: [{ name: "done", status: "ok" }, { name: "open", status: "ok" }] });
	});

	it("name only a helper that there is", async () => {
		const rig = await appletRig({ connect: false });
		const result = await rig.execute('return [await __applet("valueOf"), await __applet("__proto__"), await __applet(["store.set"], "k", 1)]');
		const none = { ok: false, error: { message: "there is no such helper" } };
		expect(result).toMatchObject({ ok: true, value: [none, none, none] });
		expect(rig.stored.size).toBe(0);
	});

	it("are not made a prototype by the mask", () => {
		const mask = new SecretMask();
		mask.add(["a-secret"]);
		const masked = mask.applyDeep(JSON.parse('{"__proto__":{"n":"a-secret"}}') as object);
		expect(JSON.stringify(masked)).toBe('{"__proto__":{"n":"***"}}');
	});
});

describe("turns", () => {
	it("start work in order and let the event loop turn after 10 ms of it", async () => {
		let now = 0;
		const turns = workTurns(() => now);
		const done: (number | string)[] = [];
		const work = (n: number) => turns.run(() => void ((now += 6), done.push(n)));
		setImmediate(() => done.push("turn"));
		const all = [1, 2, 3, 4, 5].map(work);
		expect(done).toEqual([1, 2]);
		await Promise.all(all);
		expect(done).toEqual([1, 2, "turn", 3, 4, 5]);
	});

	it("go on only in the second round of immediates, so that the timers have had theirs", async () => {
		let now = 0;
		const turns = workTurns(() => now);
		const done: (number | string)[] = [];
		const all = [1, 2].map((n) => turns.run(() => void ((now += 20), done.push(n))));
		// Asked for after the turn was: an immediate of one round would run behind it.
		setImmediate(() => done.push("first round"));
		await Promise.all(all);
		expect(done).toEqual([1, "first round", 2]);
	});

	it("are taken for the redaction of a run's texts, as they arrive", async () => {
		const rig = await appletRig({ connect: false });
		const move = heldClock();
		let turnedAt: number | undefined;
		const seen: string[] = [];
		rig.deps.redact = (text) => {
			if (seen.push(text) === 1) setImmediate(() => (turnedAt = seen.length));
			move(6);
			return text;
		};
		const { steps, log } = await rig.execute('for (let i = 0; i < 10; i++) { step.skip("s" + i, "r"); log("l" + i) }');
		expect([steps.map((s) => s.name), log]).toEqual(["s", "l"].map((of) => Array.from({ length: 10 }, (_, i) => of + i)));
		expect(turnedAt).toBeLessThan(seen.length / 2);
	});

	it("keep the turn for work that a piece of work asks for", async () => {
		let now = 0;
		const turns = workTurns(() => now);
		const done: (number | string)[] = [];
		let inner!: Promise<unknown>;
		setImmediate(() => done.push("turn"));
		await turns.run(() => {
			inner = turns.run(() => void done.push(2));
			now += 20;
			done.push(1);
		});
		await inner;
		expect(done).toEqual([1, "turn", 2]);
	});

	it("drop what has not started once the run is over", async () => {
		let now = 0;
		const turns = workTurns(() => now);
		const done: number[] = [];
		const all = [1, 2, 3].map((n) => turns.run(() => void ((now += 20), done.push(n))));
		turns.end();
		const later = turns.run(() => void done.push(4));
		expect((await Promise.allSettled([...all, later])).map((r) => r.status)).toEqual(["fulfilled", "rejected", "rejected", "rejected"]);
		await turned();
		expect(done).toEqual([1]);
	});

	it("drop a run's waiting calls when it has ended", async () => {
		const rig = await appletRig({ connect: false });
		vi.useFakeTimers({ toFake: ["setImmediate"] });
		const pass = heldClock();
		const set = rig.state.store.set;
		rig.state.store.set = (key, value) => (pass(20), set(key, value));
		await rig.execute('__applet("store.set", "a", 1); __applet("store.set", "b", 2); exit()');
		expect([...rig.stored.keys()]).toEqual(["a"]);
	});
});

describe("schema work", () => {
	it("has one budget, and what comes after it fails at once", () => {
		const pass = heldClock();
		const checked = schemaBudget(1000);
		for (let i = 0; i < 3; i++) checked(() => pass(400));
		const work = vi.fn();
		expect(() => checked(work)).toThrow(SLOW);
		expect(work).not.toHaveBeenCalled();
	});

	it("compiles a schema inside the bound", () => {
		let inside = false;
		const schema = {
			get type() {
				inside = new Error().stack!.includes("evalmachine");
				return "object";
			},
		};
		expect(misfit(schema, {})).toBeUndefined();
		expect(inside).toBe(true);
	});

	it("of ai.json checks each reply in its turn, and compiles within the run's budget", async () => {
		const pass = heldClock();
		let asked = 0;
		const source = {
			available: async () => true,
			models: {
				getModel: () => ({ maxTokens: 1000 }),
				completeSimple: async () => (asked++, { content: [{ type: "text", text: "1" }], usage: { totalTokens: 1 }, stopReason: "stop" }),
			},
		} as never;
		let turns = 0;
		const ai = createAi(source, { provider: "p", modelId: "m", name: "M" }, { aiCalls: 9, aiTokens: 1000 }, async (work) => {
			turns++;
			const value = work();
			pass(1100);
			return value;
		});
		const signal = new AbortController().signal;
		expect(await ai.json("n", { type: "number" }, undefined, signal)).toBe(1);
		// The clock moved outside the bound: nothing of the budget is used yet.
		expect(await ai.json("n", { type: "number" }, undefined, signal)).toBe(1);
		expect(turns).toBe(6);
		const slow = {
			get type() {
				pass(1100);
				return "number";
			},
		};
		await ai.json("n", slow, undefined, signal).catch(() => {});
		asked = 0;
		await expect(ai.json("n", { type: "number" }, undefined, signal)).rejects.toThrow(SLOW);
		expect(asked).toBe(0);
	});

	it("says in a plain sentence that a schema refers to itself", async () => {
		const rig = await appletRig({ connect: false });
		rig.faux.setResponses([answer("1")]);
		const result = await rig.execute('await ai.json("n", { $ref: "#" })');
		expect(result).toMatchObject({ ok: false, error: "ai.json: the schema refers to itself without end, or the reply is nested too deeply" });
	});
});

describe("the store's size", () => {
	it("is asked of the database as one number, not read key by key", () => {
		const rig = serviceRig();
		const { id } = rig.approved(content({}, "return 1"));
		const keys = vi.spyOn(AppletStateStore.prototype, "keys");
		rig.service.state(id, 1).store.set("a", "x");
		expect(keys).not.toHaveBeenCalled();
	});
});
