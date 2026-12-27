/** What one run may do to the server: its calls take turns, its schema work has one budget, and the script is not trusted. */
import { normalizeContext, type SimpleStreamOptions, type Context as AiContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AppletModels, createAi } from "../src/applets/ai.ts";
import { misfit, schemaBudget } from "../src/applets/model.ts";
import { AppletStateStore } from "../src/applets/state-store.ts";
import { workTurns } from "../src/applets/turns.ts";
import { apiFor, toPiModel } from "../src/models/providers.ts";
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

describe("an answer of the model", () => {
	const { signal } = new AbortController();
	const M = { provider: "p", modelId: "m", name: "Model M" };
	const HELPERS = ["text", "json", "choose"] as const;

	/** `ai` over a model that always gives `text` and stops for `stopReason`. */
	function aiOf(text: string, stopReason = "stop", { maxTokens = 1000, contextWindow = 100_000, aiTokens = 500 } = {}) {
		const asked = vi.fn(async () => ({ content: [{ type: "text", text }], usage: { totalTokens: 7 }, stopReason }));
		const source = { available: async () => true, models: { getModel: () => ({ maxTokens, contextWindow }), completeSimple: asked } } as unknown as AppletModels;
		const ai = createAi(source, M, { aiCalls: 9, aiTokens }, workTurns().run);
		const call = {
			text: (prompt = "p") => ai.text(prompt, undefined, signal),
			json: (prompt = "p") => ai.json(prompt, { type: "number" }, undefined, signal),
			choose: (prompt = "p") => ai.choose(prompt, ["1"], undefined, signal),
		};
		return { ai, asked, call };
	}

	it.each<[string, string, Parameters<typeof aiOf>[2], RegExp]>([
		["cut at the applet's limit", "1", {}, /^The answer was cut off: the applet had 500 tokens left \(aiTokens, or a lower daily or per-person limit\)\.$/],
		["cut at the model's maximum", "1", { maxTokens: 50 }, /^The answer was cut off: the model's own maximum is 50 tokens\.$/],
		["cut at the context window", "1", { contextWindow: 4200 }, /^The answer was cut off: the data left only \d+ tokens in Model M's context window\.$/],
		["used up before any text", " \n", {}, /^The model used its room before it answered: the applet had 500 tokens left/],
	])("that was %s is an error, for every helper, with its tokens counted", async (_what, text, bounds, error) => {
		for (const helper of HELPERS) {
			const { ai, asked, call } = aiOf(text, "length", bounds);
			await expect(call[helper]()).rejects.toThrow(error);
			expect(asked).toHaveBeenCalledTimes(1);
			expect(ai.used()).toEqual({ aiCalls: 1, aiTokens: 7 });
		}
	});

	it("that is empty is an error, for every helper, and json does not ask again", async () => {
		for (const helper of HELPERS) {
			const { asked, call } = aiOf(" \n ");
			await expect(call[helper]()).rejects.toThrow(/^The model gave an empty answer\.$/);
			expect(asked).toHaveBeenCalledTimes(1);
		}
	});

	it("is not asked for when the data leaves no room for it", async () => {
		const window = { contextWindow: 10_000 };
		const tooLarge = "The request is too large for Model M: it leaves no room for an answer.";
		let [sent, refused] = [0, 100_000];
		while (refused - sent > 1) {
			const length = Math.floor((sent + refused) / 2);
			const { asked, call } = aiOf("1", "stop", window);
			await call.text("x".repeat(length)).catch(() => {});
			if (asked.mock.calls.length === 1) sent = length;
			else refused = length;
		}
		expect(sent).toBeGreaterThan(15_000);
		expect(sent).toBeLessThan(35_000);
		await expect(aiOf("1", "stop", window).call.text("x".repeat(sent))).resolves.toBe("1");
		for (const helper of HELPERS) {
			const { ai, asked, call } = aiOf("1", "stop", window);
			await expect(call[helper]("x".repeat(refused))).rejects.toThrow(tooLarge);
			expect(asked).not.toHaveBeenCalled();
			expect(ai.used()).toEqual({ aiCalls: 1, aiTokens: 0 });
		}
		// The system prompt takes room too: here it holds the schema.
		const { ai, asked } = aiOf("1", "stop", window);
		await expect(ai.json("p", { type: "number", description: "d".repeat(40_000) }, undefined, signal)).rejects.toThrow(tooLarge);
		expect(asked).not.toHaveBeenCalled();
	});

	type Payload = Record<string, unknown>;
	/** The fields about thinking that pi-ai's own client puts in the request; nothing is sent. */
	async function thinkingSent(api: "openai-completions" | "openai-responses" | "anthropic-messages", thinking: "off" | "high" | undefined, baseUrl: string, more: object): Promise<Payload> {
		const model = { ...toPiModel({ id: "ep", baseUrl, api }, { id: "m", pins: { reasoning: true, maxTokens: 32_000 }, reported: {} }), ...more };
		let payload: Payload = {};
		const seen = (sent: unknown) => {
			payload = sent as Payload;
			throw new Error("seen");
		};
		const completeSimple = (asked: typeof model, context: AiContext, options: SimpleStreamOptions) =>
			apiFor(api).streamSimple(asked, normalizeContext(context), { ...options, apiKey: "k", onPayload: seen }).result();
		const source = { available: async () => true, models: { getModel: () => model, completeSimple } } as unknown as AppletModels;
		const ai = createAi(source, { ...M, thinking }, { aiCalls: 1, aiTokens: 20_000 }, workTurns().run);
		await expect(ai.text("p", undefined, signal)).rejects.toThrow("seen");
		return Object.fromEntries(Object.entries(payload).filter(([key]) => ["reasoning", "reasoning_effort", "thinking", "enable_thinking", "chat_template_kwargs"].includes(key)));
	}

	const LOCAL = "http://127.0.0.1:1/v1";
	it.each<[string, Parameters<typeof thinkingSent>[0], string, object, Payload, Payload]>([
		[
			"openai-completions with a llama.cpp template",
			"openai-completions",
			LOCAL,
			{ compat: { thinkingFormat: "qwen-chat-template" } },
			{ chat_template_kwargs: { enable_thinking: false, preserve_thinking: true } },
			{ chat_template_kwargs: { enable_thinking: true, preserve_thinking: true } },
		],
		["openai-completions with a value for off", "openai-completions", LOCAL, { thinkingLevelMap: { off: "none" } }, { reasoning_effort: "none" }, { reasoning_effort: "high" }],
		["a Together URL", "openai-completions", "https://api.together.xyz/v1", {}, { reasoning: { enabled: false } }, { reasoning: { enabled: true } }],
		["openai-responses", "openai-responses", LOCAL, {}, { reasoning: { effort: "none" } }, { reasoning: { effort: "high", summary: "auto" } }],
		["anthropic-messages", "anthropic-messages", LOCAL, {}, { thinking: { type: "disabled" } }, { thinking: { type: "enabled", budget_tokens: 16_384, display: "summarized" } }],
	])("to %s: no level chosen sends no thinking field, off and high are sent", async (_what, api, baseUrl, more, off, high) => {
		expect(await thinkingSent(api, undefined, baseUrl, more)).toEqual({});
		expect(await thinkingSent(api, "off", baseUrl, more)).toEqual(off);
		expect(await thinkingSent(api, "high", baseUrl, more)).toEqual(high);
	});
});
