/** Every helper of the plan's table, the draft check, and how a run ends. */
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import type { Context as AiContext, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AppletModels, createAi } from "../src/applets/ai.ts";
import { checkBody } from "../src/applets/prelude.ts";
import { type BegunRun, executeRun } from "../src/applets/runs.ts";
import { workTurns } from "../src/applets/turns.ts";
import { appletRig, heldLimit } from "./applets-rig.ts";
import { answer } from "./helpers.ts";

const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

async function serve(handler: RequestListener): Promise<string> {
	const server = createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	closers.push(() => {
		server.closeAllConnections();
		server.close();
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** What the body sees of a call: its value, or the thrown error's message, status and code. */
const attempt = (call: string) => `try { return { value: await ${call} } } catch (e) { return { error: e.message, status: e.status, code: e.code } }`;

const value = async (result: Promise<{ ok: boolean }>) => {
	const settled = (await result) as { ok: boolean; value?: any; error?: string };
	expect(settled.error).toBeUndefined();
	return settled.value;
};

describe("tools.ha", () => {
	it("read returns the state object and throws for an unknown entity", async () => {
		const rig = await appletRig();
		rig.mock.states = [{ entity_id: "light.hall", state: "on", attributes: { brightness: 3 }, last_changed: "2026-12-21T10:00:00Z", context: { id: "x" } }];
		await rig.ha.reconfigure();
		expect(await value(rig.execute(`return tools.ha.read("light.hall")`))).toEqual({ entity_id: "light.hall", state: "on", attributes: { brightness: 3 }, last_changed: "2026-12-21T10:00:00Z" });
		expect(await value(rig.execute(attempt(`tools.ha.read("light.none")`)))).toEqual({ error: "unknown entity light.none" });
	});

	it("read and call throw without a connection", async () => {
		const offline = await appletRig({ connect: false });
		expect(await value(offline.execute(attempt(`tools.ha.read("light.hall")`)))).toEqual({ error: "Home Assistant is not connected" });
		expect(await value(offline.execute(attempt(`tools.ha.call("light.turn_on")`)))).toMatchObject({ error: expect.stringMatching(/not connected/) });
	});

	it("call returns the response only when asked, and throws Home Assistant's error with its code", async () => {
		const rig = await appletRig();
		rig.mock.services["a.ask"] = { response: { n: 1 } };
		rig.mock.services["a.no"] = { error: { code: "service_validation_error", message: "nope" } };
		expect(await value(rig.execute(`return [await tools.ha.call("a.ask", {}, { response: true }), await tools.ha.call("a.ask")]`))).toEqual([{ n: 1 }, null]);
		expect(await value(rig.execute(attempt(`tools.ha.call("a.no")`)))).toEqual({ error: "nope", code: "service_validation_error" });
		expect(await value(rig.execute(attempt(`tools.ha.call("no-dot")`)))).toMatchObject({ error: expect.stringMatching(/domain\.service/) });
	});
});

describe("tools", () => {
	it("holds exactly ha, http and time", async () => {
		const rig = await appletRig();
		expect(await value(rig.execute(`return Object.keys(tools).sort()`))).toEqual(["ha", "http", "time"]);
	});
});

describe("tools.http", () => {
	it("sends method, query, headers and json, and returns status, headers, body and json()", async () => {
		const got: unknown[] = [];
		const base = await serve((req, res) => {
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				got.push([req.method, req.url, req.headers["x-a"], req.headers["content-type"], body]);
				res.writeHead(201, { "x-b": "2" }).end(`{"ok":true}`);
			});
		});
		const rig = await appletRig();
		const script = `const r = await tools.http("post", "${base}/p", { query: { q: 1 }, headers: { "x-a": "1" }, json: { n: 2 } });
			return [r.status, r.headers["x-b"], r.body, r.json()]`;
		expect(await value(rig.execute(script))).toEqual([201, "2", `{"ok":true}`, { ok: true }]);
		expect(got).toEqual([["POST", "/p?q=1", "1", "application/json", `{"n":2}`]]);
	});

	it.each<[string, string, Record<string, unknown>]>([
		["a non-2xx, with its status", "/x", { status: 404, error: expect.stringMatching(/404 Not Found/) }],
		["an answer over 2 MB", "/big", { error: expect.stringMatching(/larger than 2097152 bytes/) }],
		["a chunked answer over 2 MB", "/big-chunked", { error: expect.stringMatching(/larger than 2097152 bytes/) }],
		["a network error", "http://127.0.0.1:1/", { error: expect.stringMatching(/127\.0\.0\.1:1 could not be reached/) }],
		["an address that is not http", "file:///etc/hostname", { error: expect.stringMatching(/http or https/) }],
	])("throws for %s", async (_what, path, thrown) => {
		const base = await serve((req, res) => {
			if (req.url === "/big") return void res.end("x".repeat(2 * 1024 * 1024 + 1));
			// Written before the end, so it goes chunked: no Content-Length to refuse it by.
			if (req.url === "/big-chunked") return void (res.write("x".repeat(2 * 1024 * 1024)), res.end("x"));
			res.writeHead(404).end("gone");
		});
		const rig = await appletRig();
		const url = path.startsWith("/") ? base + path : path;
		expect(await value(rig.execute(attempt(`tools.http("GET", "${url}")`)))).toMatchObject(thrown);
	});

	it("fails the run at its step for a non-2xx nobody catches", async () => {
		const base = await serve((_req, res) => void res.writeHead(503).end());
		const rig = await appletRig();
		const result = await rig.execute(`await step("Fetch", () => tools.http("GET", "${base}/x"))`);
		expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/answered with an error \(503 Service Unavailable\)/), steps: [{ name: "Fetch", status: "failed" }] });
	});

	it("names the reason when nothing answers, also when Node gives only a code", async () => {
		const base = await serve((req) => void req.socket.destroy());
		const rig = await appletRig();
		expect(await value(rig.execute(attempt(`tools.http("GET", "${base}/")`)))).toMatchObject({ error: expect.stringMatching(/could not be reached: \S/) });
		const refused = Object.assign(new AggregateError([], ""), { code: "ECONNREFUSED" });
		rig.deps.fetch = () => Promise.reject(new TypeError("fetch failed", { cause: refused }));
		expect(await value(rig.execute(attempt(`tools.http("GET", "http://localhost:8123/")`)))).toEqual({ error: "localhost:8123 could not be reached: ECONNREFUSED" });
	});

	it("follows a redirect on the same host and port only", async () => {
		const base = await serve((req, res) => {
			if (req.url === "/here") return void res.writeHead(302, { location: "/there" }).end();
			if (req.url === "/port") return void res.writeHead(302, { location: "http://127.0.0.1:1/there" }).end();
			if (req.url === "/away") return void res.writeHead(302, { location: `http://localhost:${req.socket.localPort}/there` }).end();
			res.end("there");
		});
		const rig = await appletRig();
		expect(await value(rig.execute(`return (await tools.http("GET", "${base}/here")).body`))).toBe("there");
		expect(await value(rig.execute(attempt(`tools.http("GET", "${base}/away")`)))).toMatchObject({ status: 302 });
		expect(await value(rig.execute(attempt(`tools.http("GET", "${base}/port")`)))).toMatchObject({ status: 302 });
	});
});

describe("ai", () => {
	it("text, json and choose return the model's answer; json takes one retry", async () => {
		const rig = await appletRig();
		rig.faux.setResponses([answer("hi"), answer("not json"), answer('```json\n{"n":1}\n```'), answer(" no \n")]);
		const script = `return [await ai.text("a"), await ai.json("b", { type: "object", required: ["n"] }), await ai.choose("c", ["yes", "no"])]`;
		expect(await value(rig.execute(script))).toEqual(["hi", { n: 1 }, "no"]);
	});

	it("json that is invalid twice fails the step; choose outside its options fails", async () => {
		const rig = await appletRig();
		rig.faux.setResponses([answer("{}"), answer("{}"), answer('{"n":1}')]);
		const json = await rig.execute(`await step("Ask", () => ai.json("b", { type: "object", required: ["n"] }))`);
		expect(json).toMatchObject({ ok: false, steps: [{ name: "Ask", status: "failed" }] });
		expect(rig.faux.state.callCount).toBe(2);
		rig.faux.setResponses([answer("maybe")]);
		expect(await rig.execute(`await ai.choose("c", ["yes", "no"])`)).toMatchObject({ ok: false, error: "ai.choose: the model answered outside the options: maybe" });
	});

	it("holds the call limit, also for calls made side by side and json's retry", async () => {
		const rig = await appletRig();
		// Slow answers: all three calls are in before the first reply.
		const slow = () => new Promise<ReturnType<typeof answer>>((resolve) => setTimeout(() => resolve(answer("a")), 50));
		rig.faux.setResponses([slow, slow, slow]);
		const limits = { timeoutMs: 5000, memoryBytes: 64 * 1024 * 1024, aiCalls: 2, aiTokens: 20_000 };
		expect(await rig.execute(`await Promise.all([ai.text("1"), ai.text("2"), ai.text("3")])`, { limits })).toMatchObject({ ok: false, error: "AI limit reached: 2 calls" });
		expect(rig.faux.state.callCount).toBe(2);
		rig.faux.setResponses([answer("{}"), answer("{}")]);
		expect(await rig.execute(`await ai.json("x", { required: ["n"] })`, { limits: { ...limits, aiCalls: 1 } })).toMatchObject({ error: "AI limit reached: 1 calls" });
	});

	it("holds the token limit: the answer is capped to what is left, and nothing is asked once it is spent", async () => {
		const rig = await appletRig();
		const caps: (number | undefined)[] = [];
		rig.faux.setResponses([(_context: unknown, options?: SimpleStreamOptions) => (caps.push(options?.maxTokens), answer("x".repeat(400))), answer("never")]);
		const limits = { timeoutMs: 5000, memoryBytes: 64 * 1024 * 1024, aiCalls: 5, aiTokens: 100 };
		expect(await rig.execute(`await ai.text("1"); await ai.text("2")`, { limits })).toMatchObject({ ok: false, error: "AI limit reached: 100 tokens" });
		expect(caps).toEqual([100]);
		expect(rig.faux.state.callCount).toBe(1);
	});

	it("says which model is not available, and passes a model's error on", async () => {
		const rig = await appletRig();
		const gone = { provider: "faux", modelId: "removed", name: "Old Model" };
		expect(await rig.execute(`await ai.text("a")`, { model: gone })).toMatchObject({ ok: false, error: "Old Model is not available. Pick another model." });
		rig.faux.setResponses([{ ...answer(""), stopReason: "error", errorMessage: "overloaded" }]);
		expect(await rig.execute(`await ai.text("a")`)).toMatchObject({ ok: false, error: "overloaded" });
	});
});

describe("store, later, expose, secrets, step, log, ctx", () => {
	it("carries values and options between the body and the applet's state", async () => {
		const rig = await appletRig({ secrets: { k: "v-123456" } });
		const script = `
			await store.set("a", { n: [1] }, { expires: "1d" });
			const got = [await store.get("a"), await store.has("a"), await store.get("missing")];
			await store.delete("a");
			await later("5m", { key: "off", data: { n: 1 } });
			await later("9m", { key: "off" });
			const cancelled = [await later.cancel("off"), await later.cancel("off")];
			await expose.sensor("s", 4, { unit: "W" });
			await expose.binary("b", true);
			return [got, await store.has("a"), cancelled, (await secrets.get("k")).length]`;
		expect(await value(rig.execute(script))).toEqual([[{ n: [1] }, true, null], false, [true, false], 8]);
		expect(rig.writes).toEqual([["a", { expires: "1d" }]]);
		expect(rig.exposed).toEqual([["sensor", "s", 4, { unit: "W" }], ["binary", "b", true]]);
	});

	it.each([
		[`store.set("big", "x".repeat(1024 * 1024))`, /store is full/],
		[`expose.sensor("undeclared", 1)`, /not declared/],
		[`expose.binary("undeclared", true)`, /not declared/],
		[`secrets.get("other")`, /not set/],
		[`later("1m", { key: "stopped" })`, /is stopped/],
	])("throws the state's refusal into the body: %s", async (call, message) => {
		const rig = await appletRig({ secrets: { k: "v-123456" } });
		expect(await value(rig.execute(attempt(call)))).toMatchObject({ error: expect.stringMatching(message) });
	});

	it("step returns its function's value and rethrows; log and console.log are lines", async () => {
		const rig = await appletRig();
		const result = await rig.execute(`log("a", { b: 1 }, 2); console.log(new Error("boom")); return step("One", () => 5)`);
		expect(result).toMatchObject({ ok: true, value: 5, log: ['a {"b":1} 2', "boom"], steps: [{ name: "One", status: "ok" }] });
		expect(await value(rig.execute(`try { await step("Two", () => { throw new Error("no") }) } catch (e) { return e.message }`))).toBe("no");
	});

	it("ctx has the trigger, inputs, applet, test flag, and today in Home Assistant's time zone", async () => {
		const rig = await appletRig();
		rig.mock.timeZone = "Europe/Amsterdam";
		await rig.ha.reconfigure();
		expect(await value(rig.execute(`return ctx`, { trigger: { kind: "call", data: { a: 1 } }, inputs: { n: 2 }, test: true }))).toEqual({
			trigger: { kind: "call", data: { a: 1 } },
			inputs: { n: 2 },
			today: "2026-12-22",
			now: "2026-12-21T23:30:00.000Z",
			local: { date: "2026-12-22", time: "00:30", weekday: "tue", offset: 60 },
			timeZone: "Europe/Amsterdam",
			applet: { name: "Test", version: 1 },
			test: true,
		});
	});
});

describe("redaction", () => {
	it("keeps a secret's value out of everything, and a token out of the log, steps and errors but not the result", async () => {
		const secret = "s3cr3t-value-9";
		const rig = await appletRig({ secrets: { k: secret } });
		const ok = await rig.execute(`log("early ${secret}"); const k = await secrets.get("k"); log(k); step.skip(k, k); log("ghp_abcdefghijklmnopqrstuvwxyz0123"); return { seen: k, [k]: 1, note: "ghp_abcdefghijklmnopqrstuvwxyz0123" }`);
		const failed = await rig.execute(`const k = await secrets.get("k"); await step("s", () => { throw new Error("bad " + k) })`);
		expect(ok).toMatchObject({ ok: true, value: { seen: "***", "***": 1, note: "ghp_abcdefghijklmnopqrstuvwxyz0123" }, log: ["early ***", "***", "ghp_[REDACTED]"] });
		expect(failed).toMatchObject({ ok: false, error: "bad ***", steps: [{ detail: "bad ***" }] });
		// `returned` is for `forPerson` only and is never stored or shown.
		expect(JSON.stringify([{ ...ok, returned: undefined }, failed])).not.toContain("s3cr3t");
	});
});

describe("log", () => {
	it("stops at 256 KB and says so", async () => {
		const rig = await appletRig();
		const { log } = await rig.execute(`for (let i = 0; i < 40; i++) log("x".repeat(10_000))`);
		expect(log).toHaveLength(27);
		expect(log.at(-1)).toBe("The log is full (256 KB or 5,000 lines).");
	});
});

describe("what a run records and hands over", () => {
	const secret = "s3cr3t-across-the-cut";
	/** Long enough that a cut made before masking would leave a part of one readable after it. */
	const LONG = "s3cr3t-".repeat(15);
	const noPart = (text: string | undefined) => expect(text).not.toContain("s3cr");

	it("keeps 1,000 steps and says how many were left out", async () => {
		const rig = await appletRig();
		const skip = (n: number) => rig.execute(`for (let i = 0; i < ${n}; i++) step.skip("s" + i, "no")`);
		const all = await skip(1000);
		expect([all.steps.length, all.log]).toEqual([1000, []]);
		const over = await rig.execute(`for (let i = 0; i < 1000; i++) step.skip("s", "no"); await step("late", () => 1); step.skip("later", "no")`);
		expect(over).toMatchObject({ ok: true, log: ["Steps left out: 2. A run records at most 1,000."] });
		expect(over.steps).toHaveLength(1000);
	});

	it("cuts a step's name and reason at 200 characters, and error texts at 4,000", async () => {
		const rig = await appletRig();
		for (const [given, kept] of [[200, 200], [201, 200]] as const) {
			const { steps } = await rig.execute(`step.skip("n".repeat(${given}), "r".repeat(${given})); await step("m".repeat(${given}), () => 1)`);
			expect(steps.map((s) => [s.name.length, s.detail?.length])).toEqual([[kept, kept], [kept, undefined]]);
		}
		for (const [given, kept] of [[4000, 4000], [4001, 4000]] as const) {
			const result = await rig.execute(`await step("s", () => { throw new Error("e".repeat(${given})) })`);
			expect(result).toMatchObject({ ok: false });
			expect([result.ok ? "" : result.error.length, result.steps[0]!.detail!.length]).toEqual([kept, kept]);
		}
	});

	it.each([
		["a secret across the cut", (max: number) => `"x".repeat(${max - 8}) + k`],
		["secrets that shrink the text when masked", () => `k.repeat(100)`],
	])("masks before it cuts: %s", async (_what, text) => {
		const rig = await appletRig({ secrets: { k: LONG } });
		const skipped = await rig.execute(`const k = await secrets.get("k"); step.skip(${text(200)}, ${text(200)})`);
		const failed = await rig.execute(`const k = await secrets.get("k"); await step("s", () => { throw new Error(${text(4000)}) })`);
		noPart(JSON.stringify(skipped.steps));
		noPart(JSON.stringify(failed));
	});

	it("redacts a token that stands across a cut", async () => {
		const rig = await appletRig();
		const { steps } = await rig.execute(`step.skip("x".repeat(180) + " ghp_abcdefghijklmnopqrstuvwxyz0123", "r")`);
		expect(steps[0]!.name).not.toContain("abcdef");
	});

	it.each([
		["a token of 4,500 characters", `${"eyJhbGciOiJIUzI1NiJ9"}.eyJ${"claims-".repeat(640)}.${"signature".repeat(3)}`, "claims"],
		["an address with a long password", `https://bob:${"passw0rd".repeat(800)}@h.example/`, "passw0rd"],
	])("hides %s that the cut goes through", async (_what, text, part) => {
		const rig = await appletRig();
		for (const before of [0, 150, 1500, 3900]) {
			const given = JSON.stringify(`${"x".repeat(before)} ${text}`);
			const run = await rig.execute(`step.skip(${given}, ${given}); await step("s", () => { throw new Error(${given}) })`);
			expect(JSON.stringify([run.steps, run.ok ? "" : run.error]), String(before)).not.toContain(part);
		}
	});

	it.each<[string, number, number, string]>([
		["keeps 5,000 log lines", 5000, 5000, "x"],
		["says after 5,000 log lines that the log is full", 5002, 5001, "The log is full (256 KB or 5,000 lines)."],
	])("%s", async (_what, written, kept, last) => {
		const rig = await appletRig({ connect: false });
		const { log } = await rig.execute(`for (let i = 0; i < ${written}; i++) log("x")`);
		expect([log.length, log[4999], log.at(-1)]).toEqual([kept, "x", last]);
	});

	it("takes a sensor of 256 KB with its attributes and refuses a larger one before it masks it", async () => {
		const rig = await appletRig({ secrets: { k: secret } });
		// The quotes and the empty attributes are 4 bytes.
		const most = 256 * 1024 - 4;
		expect(await rig.execute(`await expose.sensor("s", "x".repeat(${most}))`)).toMatchObject({ ok: true });
		for (const call of [`expose.sensor("s", "x".repeat(${most + 1}))`, `expose.sensor("s", "x", { a: "x".repeat(${most}) })`, `expose.binary("b", "x".repeat(${256 * 1024}))`]) {
			expect(await rig.execute(`await ${call}`), call).toMatchObject({ ok: false, error: "the sensor is too large (256 KB with its attributes)" });
		}
		expect(rig.exposed).toHaveLength(1);
	});

	it("fails a run that returns more than 2 MB", async () => {
		const rig = await appletRig();
		const most = 2 * 1024 * 1024 - 2;
		expect(await rig.execute(`return "x".repeat(${most})`)).toMatchObject({ ok: true });
		expect(await rig.execute(`return "x".repeat(${most + 1})`)).toMatchObject({ ok: false, error: "What the applet returned is over 2 MB. Return less." });
	});

	it("answers 10,000 helper calls and fails the next; log and steps do not count", async () => {
		const rig = await appletRig({ connect: false });
		// Straight to the host: ten thousand wrapped promises in the sandbox say nothing about the limit.
		const body = `await Promise.all(Array.from({ length: 10000 }, () => __applet("store.has", "a")));
			log("x"); await step("s", () => 1); step.skip("t", "no");
			try { await store.has("a") } catch (e) { return e.message }`;
		expect(await rig.execute(body)).toMatchObject({ ok: true, value: "Too many calls: a run can make at most 10,000." });
	});

	it("redacts an answer outside the options whole, before the error is cut", async () => {
		const rig = await appletRig();
		rig.faux.setResponses([answer(`<password>s3cretpass${" word".repeat(100)}</password>`)]);
		const result = await rig.execute(`return ai.choose("c", ["yes"])`);
		expect(result).toMatchObject({ ok: false, error: "ai.choose: the model answered outside the options: <password>[REDACTED]</password>" });
	});

	it("gives up on a schema check that takes too long, without asking the model again", async () => {
		const rig = await appletRig();
		const body = `return ai.json("x", { type: "string", pattern: "^(a+)+$" })`;
		rig.faux.setResponses([answer('"aaa"')]);
		expect(await rig.execute(body)).toMatchObject({ ok: true, value: "aaa" });
		rig.faux.setResponses([answer(`"${"a".repeat(27)}!"`), answer('"aaa"')]);
		expect(await rig.execute(body)).toMatchObject({ ok: false, error: "the format could not be checked in time; its `pattern` is the likely reason" });
		expect(rig.faux.state.callCount).toBe(2);
	});
});

describe("draft check", () => {
	it.each([
		["closes the frame", "}); (async () => { return 1"],
		["closes the function and opens another", "} + async function () {"],
		["imports", 'import x from "y"'],
		["exports", "export const a = 1"],
		["declares a helper with const", "const store = 1"],
		["declares a helper with var", "var tools = 1"],
		["declares a helper as a function", "function log() {}"],
		["declares a helper by destructuring", "const { ai } = ctx"],
	])("refuses a body that %s", async (_name, body) => {
		expect(checkBody(body, false)).toEqual(expect.any(String));
	});

	it("accepts a normal body; person and shared are taken only in forPerson; a refused body never runs", async () => {
		expect(checkBody("const person = 1; if (person) { const store = 2 } // done", false)).toBeUndefined();
		expect(checkBody("const person = 1", true)).toEqual(expect.any(String));
		const rig = await appletRig();
		expect(await rig.execute(`await store.set("ran", 1) }); (async () => {`)).toMatchObject({ ok: false, steps: [] });
		expect(rig.writes).toEqual([]);
	});

	it("fails a run that leaves through the sandbox's exit()", async () => {
		const rig = await appletRig();
		for (const body of [`exit()`, `globalThis.exit()`, `Function("return exit")()()`]) {
			expect(await rig.execute(body)).toMatchObject({ ok: false, error: expect.stringMatching(/exit\(\) is not one of the helpers/) });
		}
		expect(await rig.execute(`return`)).toMatchObject({ ok: true, value: null });
	});

	it("keeps a helper a body redefines to that run", async () => {
		const rig = await appletRig();
		expect(await value(rig.execute(`tools.ha.read = () => "mine"; return tools.ha.read("light.kitchen")`))).toBe("mine");
		expect(await value(rig.execute(`return (await tools.ha.read("light.kitchen")).state`))).toBe("on");
	});
});

describe("how a run ends", () => {
	const refusing = async () => {
		const rig = await appletRig();
		rig.mock.services["a.no"] = { error: { code: "x", message: "refused" } };
		return rig;
	};

	it.each([
		["call", `tools.ha.call("a.no")`],
		["chain", `tools.ha.call("a.no").then(() => 1)`],
		["step", `step("s", () => tools.ha.call("a.no"))`],
		["call made after another", `tools.ha.call("a.ok").then(() => tools.ha.call("a.no"))`],
	])("fails for a failing %s that was not awaited", async (_name, call) => {
		const rig = await refusing();
		expect(await rig.execute(`${call}; return 1`)).toMatchObject({ ok: false, error: "refused" });
	});

	it("waits for a call that was not awaited, and passes when its failure is caught", async () => {
		const rig = await refusing();
		expect(await rig.execute(`store.set("a", 1); tools.ha.call("a.no").catch(() => log("caught")); return 1`)).toMatchObject({ ok: true, value: 1, log: ["caught"] });
		expect(rig.stored.get("a")).toBe(1);
	});

	it("waits for the next calls of an async function that was not awaited", async () => {
		const rig = await appletRig();
		const body = `const safe = async (fn) => { try { return await fn() } catch { return null } };
			const off = async () => { await safe(() => tools.ha.read("light.kitchen")); await tools.ha.call("light.turn_off"); await store.set("off", 1) };
			off(); return 1`;
		expect(await rig.execute(body)).toMatchObject({ ok: true, value: 1 });
		expect(rig.stored.get("off")).toBe(1);
	});

	const limits = (timeoutMs: number) => ({ timeoutMs, memoryBytes: 64 * 1024 * 1024, aiCalls: 5, aiTokens: 20_000 });
	const timedOut = "Timed out. The last call may still have happened.";
	/** A limit for `heldLimit`: it passes when the test fires it. */
	const HELD = 54_321;

	it("aborts an HTTP request at the timeout", async () => {
		let closed = false;
		const limit = heldLimit(HELD);
		const base = await serve((_req, res) => (res.on("close", () => (closed = true)), limit.begun()));
		const rig = await appletRig();
		const run = rig.execute(`await step("Wait", () => tools.http("GET", "${base}"))`, { limits: limits(HELD) });
		await limit.timeOut();
		const result = await run;
		expect(result).toMatchObject({ ok: false, error: timedOut, steps: [{ name: "Wait", status: "failed", detail: timedOut }] });
		await expect.poll(() => closed).toBe(true);
	});

	it("aborts a model call at the timeout", async () => {
		const rig = await appletRig();
		let aborted = false;
		const limit = heldLimit(HELD);
		rig.faux.setResponses([
			(_context: AiContext | unknown, options?: SimpleStreamOptions) =>
				new Promise((resolve) => {
					options?.signal?.addEventListener("abort", () => ((aborted = true), resolve(answer("late"))));
					limit.begun();
				}),
		]);
		const run = rig.execute(`await ai.text("a")`, { limits: limits(HELD) });
		await limit.timeOut();
		expect(await run).toMatchObject({ error: timedOut });
		expect(aborted).toBe(true);
	});

	it("is not over until a call that cannot be aborted settles", async () => {
		const rig = await appletRig({ serviceTimeoutMs: 150 });
		rig.mock.holdServices = true;
		const limit = heldLimit(HELD);
		const callService = rig.ha.callService.bind(rig.ha);
		let started = 0;
		rig.ha.callService = (...args) => ((started = performance.now()), limit.begun(), callService(...args));
		const run = rig.execute(`await tools.ha.call("a.slow")`, { limits: limits(HELD) });
		await limit.timeOut();
		expect(await run).toMatchObject({ ok: false, error: timedOut });
		expect(performance.now() - started).toBeGreaterThan(140);
	});

	it("ends a busy loop at the timeout and an allocation at the memory limit", async () => {
		const rig = await appletRig();
		expect(await rig.execute(`while (true) {}`, { limits: limits(200) })).toMatchObject({ error: timedOut });
		const hungry = await rig.execute(`const all = []; while (true) all.push(new Array(100000).fill(1))`, { limits: { ...limits(5000), memoryBytes: 16 * 1024 * 1024 } });
		expect(hungry).toMatchObject({ ok: false, error: "out of memory" });
	});
});

describe("local time", () => {
	const amsterdam = async () => {
		const rig = await appletRig();
		rig.mock.timeZone = "Europe/Amsterdam";
		await rig.ha.reconfigure();
		return rig;
	};

	it.each<[string, string, string, string, number]>([
		["just before summer time", "2027-03-28T00:59:59Z", "2027-03-28", "01:59", 60],
		["as summer time starts", "2027-03-28T01:00:00Z", "2027-03-28", "03:00", 120],
		["just before it ends", "2026-10-25T00:59:00Z", "2026-10-25", "02:59", 120],
		["as it ends", "2026-10-25T01:00:00Z", "2026-10-25", "02:00", 60],
	])("tools.time.local reads an instant %s", async (_when, at, date, time, offset) => {
		const rig = await amsterdam();
		const body = `return [await tools.time.local("${at}"), await tools.time.local(${Date.parse(at)})]`;
		const expected = { date, time, weekday: "sun", offset };
		expect(await value(rig.execute(body))).toEqual([expected, expected]);
	});

	it("takes an offset in the text, and an offset of less than a whole hour in the zone", async () => {
		const rig = await appletRig();
		rig.mock.timeZone = "Asia/Kolkata";
		await rig.ha.reconfigure();
		expect(await value(rig.execute(`return await tools.time.local("2026-12-31 23:00:00.500+01:00")`))).toEqual({ date: "2027-01-01", time: "03:30", weekday: "fri", offset: 330 });
	});

	it.each(['"soon"', '"2027-03-28"', '"2027-03-28T02:30"', '"2027-02-30T10:00:00Z"', '"2027-13-01T10:00:00Z"', "undefined", "null", "NaN", "1e20", "{}"])("tools.time.local refuses %s", async (bad) => {
		const rig = await amsterdam();
		expect(await rig.execute(`return await tools.time.local(${bad})`)).toMatchObject({ ok: false, error: expect.stringMatching(/^not an instant/) });
	});
});

const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123";

describe("a secret first read during the run", () => {
	it.each([
		["an address", "https://user:zqPW1@db.example/zqPATH2-abcdef", ["", "Bearer "]],
		["pairs with a password in them", "id=17 password=zq3word zqPIN4-4711", [""]],
		["words, after password=", "zqAA5 zqBB6 zqCC7", ["password="]],
		["a part of an address", "zqPW8xx@inner.example/zqPATH9", ["https://bob:"]],
		["a quote, after a quote", 'zqE "zqF" zqG', ['"password": "']],
		["lines, one a token", `zqline-one-1\ntoken=${TOKEN}\nzqline-three`, [""]],
	])("is hidden in what was kept before: %s, also where the text is cut", async (_what, secret, places) => {
		const rig = await appletRig({ secrets: { k: secret } });
		rig.state.secrets.values = () => [];
		for (const place of places) {
			const given = JSON.stringify(place + secret);
			const run = await rig.execute(`log(${given}); step.skip("x".repeat(185) + " " + ${given}, ${given}); await tools.ha.read(${given}).catch(() => {}); await secrets.get("k"); throw new Error(${given})`);
			expect(JSON.stringify([run.log, run.steps, run.calls, run.ok ? "" : run.error]), place).not.toMatch(/zq|abcdef/);
		}
	});

	it("leaves the redaction's own mark and ordinary words as they are", async () => {
		const rig = await appletRig({ secrets: { k: TOKEN, l: `first\n${TOKEN.slice(4)}` } });
		rig.state.secrets.values = () => [];
		const { log } = await rig.execute(`await secrets.get("k"); await secrets.get("l"); log("[REDACTED] first password")`);
		expect(log).toEqual(["[REDACTED] first password"]);
	});
});

describe("out of memory", () => {
	it.each([false, true])("is said so when there is none left even for the error (the script's clock: %s)", async (scriptClock) => {
		const rig = await appletRig();
		rig.deps.scriptClock = scriptClock;
		const full = `const kept = []; for (let size = 1000000; size > 1; size >>= 1) { try { for (;;) kept.push("x".repeat(size) + kept.length) } catch {} }
			tools.ha.read("sensor.a"); const more = []; for (;;) more.push({})`;
		const limits = { timeoutMs: 5000, memoryBytes: 16 * 1024 * 1024, aiCalls: 5, aiTokens: 20_000 };
		expect(await rig.execute(full, { limits })).toMatchObject({ ok: false, error: "out of memory" });
	});
});

describe("the record of a run", () => {
	it("records each answer in a turn of its own", async () => {
		const rig = await appletRig();
		const turned: boolean[] = [];
		let free = true;
		rig.deps.redact = (text) => {
			if (text.includes("zqANSWER")) {
				turned.push(free);
				free = false;
				setImmediate(() => (free = true));
				// Over a slice of 10 ms.
				for (const until = performance.now() + 15; performance.now() < until; );
			}
			return text;
		};
		let reply!: () => void;
		const replied = new Promise<unknown>((resolve) => (reply = () => resolve({ response: "zqANSWER" })));
		let asked = 0;
		rig.ha.callService = (() => {
			if (++asked === 3) setImmediate(reply);
			return replied;
		}) as typeof rig.ha.callService;
		await rig.execute(`await Promise.all([1, 2, 3].map(() => tools.ha.call("notify.a", {}, { response: true })))`, { test: true });
		expect(turned).toEqual([true, true, true]);
	});

	it("asks the model in the order of the calls, also where one has a schema to prepare", async () => {
		const asked: string[] = [];
		const source = {
			available: async () => true,
			models: {
				getModel: () => ({ maxTokens: 100 }),
				completeSimple: async (_model: unknown, context: AiContext) => (asked.push(String(context.messages[0]!.content)), answer("{}")),
			},
		} as unknown as AppletModels;
		const ai = createAi(source, { provider: "faux", modelId: "faux-1", name: "Faux 1" }, { aiCalls: 2, aiTokens: 100 }, workTurns().run);
		const { signal } = new AbortController();
		// Both at once, as calls that waited for the same turn are.
		await Promise.all([ai.json("json", { type: "object" }, undefined, signal), ai.text("text", undefined, signal)]);
		expect(asked).toEqual(["json", "text"]);
	});

	it("checks the length of what was sent after masking it, and then redacts each text in it", async () => {
		// The value stands only in the JSON, across two texts: masking takes the whole below 256 KB.
		const rig = await appletRig({ secrets: { k: 'QQ","QQ' } });
		const list = `["name: DB_PASSWORD\\nvalue: zqHIDDEN", ...Array(9500).fill("QQ" + "w".repeat(22) + "QQ")]`;
		const { calls } = await rig.execute(`await tools.ha.call("notify.a", { list: ${list} })`, { test: true });
		expect(calls[0]!.sent).toContain("DB_PASSWORD");
		expect(calls[0]!.sent).not.toContain("zqHIDDEN");
	});

	it("redacts and cuts the error of a run that broke off", async () => {
		const rig = await appletRig();
		rig.deps.ha.homeConfig = () => {
			throw new Error(`${TOKEN} ${"e".repeat(5000)}`);
		};
		const finish = vi.fn<BegunRun["finish"]>();
		await executeRun(rig.deps, {
			version: 1,
			content: { settings: { name: "a", secrets: [], limits: { timeoutMs: 1000, memoryMb: 16, aiCalls: 0, aiTokens: 0 } }, run: "return 1" } as unknown as BegunRun["content"],
			trigger: { kind: "manual" },
			test: false,
			model: { provider: "faux", modelId: "faux-1", name: "Faux 1" },
			inputs: {},
			state: rig.state,
			personal: false,
			tokensLeft: 0,
			people: [],
			finish,
		});
		const result = finish.mock.calls[0]![0];
		const error = result.ok ? "" : result.error;
		expect(error).toHaveLength(4000);
		expect(error).toMatch(/^ghp_\[REDACTED\] eee/);
	});
});
