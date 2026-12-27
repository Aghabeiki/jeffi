/** The record of a run's calls, who is shown what of it, and clearing what an applet stored. */
import type { AppletCall, AppletDetail, AppletRunPage, AppletRunView, ClientFrame } from "@jeffi/shared/protocol";
import { APPLET_FRAME_TYPES } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { MEMBER_FRAMES } from "../src/api/frames.ts";
import { handleAppletFrame, isAppletFrame } from "../src/applets/api.ts";
import { shortened } from "../src/applets/record.ts";
import type { AppletResult } from "../src/applets/runner.ts";
import { createAppletTools } from "../src/applets/tools.ts";
import { redactText } from "../src/guard/redact.ts";
import type { Actor } from "../src/auth/store.ts";
import { appletRig, heldLimit } from "./applets-rig.ts";
import { ADMIN, content, SAM, serviceRig } from "./applets-service-rig.ts";
import { answer } from "./helpers.ts";

const OK = (async () => new Response("ok")) as typeof fetch;
const names = (result: { calls: AppletCall[] }) => result.calls.map((c) => c.name);
const limits = { timeoutMs: 54_321, memoryBytes: 64 * 1024 * 1024, aiCalls: 5, aiTokens: 20_000 };
const TEST = { test: true };

describe("the calls of a run", () => {
	it("names every outside call in the order it began, with its times, and no store, log or step", async () => {
		const rig = await appletRig({ fetch: OK, secrets: { api_key: "k-123456" } });
		rig.mock.states = [{ entity_id: "light.hall", state: "on", attributes: {} }];
		await rig.ha.reconfigure();
		rig.faux.setResponses([answer("hi"), answer(`{"n":1}`), answer("a")]);
		const result = await rig.execute(`
			await tools.ha.read("light.hall");
			await tools.ha.call("light.turn_off", { entity_id: "light.hall" });
			await tools.http("post", "https://user@api.example.com:8443/private/path?q=private");
			await tools.http("GET", "nonsense").catch(() => {});
			await ai.text("p");
			await ai.json("p", { type: "object" });
			await ai.choose("p", ["a", "b"]);
			await store.set("a", 1); await store.get("a"); await store.has("a"); await store.delete("a");
			log("x"); await step.skip("Not now", "reason");
			await expose.sensor("next", 1);
			await expose.binary("open", true);
			await later("1h", { key: "off" });
			await later.cancel("off");
			await secrets.get("api_key");
		`);
		expect(result).toMatchObject({ ok: true, callsLeftOut: 0 });
		expect(names(result)).toEqual([
			"ha.read light.hall", "ha.call light.turn_off", "http POST api.example.com:8443", "http GET", "ai.text", "ai.json", "ai.choose",
			"expose.sensor next", "expose.binary open", "later off", "later.cancel off", "secrets.get api_key",
		]);
		expect(result.calls.map((c) => c.ok)).toEqual([true, true, true, false, true, true, true, true, true, true, true, true]);
		for (const call of result.calls) expect(Object.keys(call).sort()).toEqual(["at", "ms", "name", "ok"]);
		const starts = result.calls.map((c) => c.at);
		expect(starts).toEqual([...starts].sort((a, b) => a - b));
		expect(result.steps[0]!.at).toBeGreaterThanOrEqual(result.calls[6]!.at);
		expect(result.steps[0]!.at).toBeLessThanOrEqual(result.calls[7]!.at);
		expect(JSON.stringify(result.calls)).not.toContain("private");
	});

	it("gives a call its step only when exactly one is open", async () => {
		const rig = await appletRig();
		const result = await rig.execute(`
			await later.cancel("none");
			await step("One", () => later.cancel("one"));
			await Promise.all([step("Left", () => later.cancel("left")), step("Right", () => later.cancel("right"))]);
			await step("Outer", () => step("Inner", () => later.cancel("nested")));
			await step("Last", () => later.cancel("last"));
		`);
		expect(result.calls.map((c) => [c.name, c.step === undefined ? undefined : result.steps[c.step]!.name])).toEqual([
			["later.cancel none", undefined],
			["later.cancel one", "One"],
			["later.cancel left", undefined],
			["later.cancel right", undefined],
			["later.cancel nested", undefined],
			["later.cancel last", "Last"],
		]);
	});

	it("records a call cut off by the timeout as failed, also when it answers well afterwards", async () => {
		const rig = await appletRig();
		const limit = heldLimit(limits.timeoutMs);
		rig.ha.callService = () => (limit.begun(), new Promise((resolve) => setTimeout(() => resolve(null), 150)));
		const run = rig.execute(`await tools.ha.call("a.slow")`, { ...TEST, limits });
		await limit.timeOut();
		const result = await run;
		expect(result).toMatchObject({ ok: false, calls: [{ name: "ha.call a.slow", ok: false, answer: "Timed out. The last call may still have happened." }] });
		expect(result.calls[0]!.ms).toBeGreaterThan(140);
	});

	it("keeps the first 200 calls and counts the rest", async () => {
		const rig = await appletRig();
		const result = await rig.execute(`for (let i = 0; i < 201; i++) await later.cancel("k" + i)`);
		expect(result.calls).toHaveLength(200);
		expect(result.calls.at(-1)!.name).toBe("later.cancel k199");
		expect(result.callsLeftOut).toBe(1);
	});

	it("keeps what was sent and answered only of run in a test run", async () => {
		const rig = await appletRig({ fetch: OK });
		rig.mock.services["a.ask"] = { response: { n: 1 } };
		const body = `await tools.ha.call("a.ask", { room: "hall" }, { response: true }); await tools.http("GET", "https://example.com/a");
			await later("1h", { key: "off", data: 7 }); await tools.ha.call("a.ask").catch(() => {})`;
		const tested = await rig.execute(body, TEST);
		expect(tested.calls).toMatchObject([
			{ sent: `{"data":{"room":"hall"},"options":{"response":true}}`, answer: `{"n":1}` },
			{ sent: `{"url":"https://example.com/a"}`, answer: "200, 2 bytes: ok" },
			{ sent: `{"delay":"1h","data":7}` },
			{ answer: "null" },
		]);
		const person = { name: "Sam", fields: {} };
		for (const result of [await rig.execute(body), await rig.execute(body, { ...TEST, person }), await rig.execute(body, { person })]) {
			expect(result.calls).toHaveLength(4);
			for (const call of result.calls) expect(Object.keys(call).sort()).toEqual(["at", "ms", "name", "ok"]);
		}
	});

	it("never holds a secret, also not half of one that lies across the 500 character border", async () => {
		// Echoes what it was sent, as some services do.
		const echo = (async (url: URL, init: RequestInit) => new Response(`${url.href} ${JSON.stringify([...new Headers(init.headers)])} ${String(init.body)}`)) as typeof fetch;
		const secret = "test-only-applet-secret-00000000";
		const rig = await appletRig({ fetch: echo, secrets: { key: secret, spaced: "p@ss word&1!x" } });
		const result = await rig.execute(`
			const key = await secrets.get("key"), spaced = await secrets.get("spaced");
			await tools.http("POST", "https://" + key + ".example.com/" + key + "?k=" + encodeURIComponent(spaced), { query: { q: spaced }, headers: { authorization: "Bearer " + key }, json: { nested: { key, spaced } } });
			await tools.http("GET", "https://example.com/" + "x".repeat(455) + key);
			await ai.text("x".repeat(480) + key).catch(() => {});
			await step(key, () => later.cancel(key));
		`, TEST);
		expect(result.ok).toBe(true);
		expect(result.calls.length).toBe(6);
		const recorded = JSON.stringify(result.calls).toLowerCase();
		for (const part of [secret.slice(0, 8), secret.slice(-8), "p@ss word", "p%40ss", "word%261"]) expect(recorded).not.toContain(part.toLowerCase());
		for (const call of result.calls) {
			expect(call.name.length).toBeLessThanOrEqual(120);
			expect((call.sent ?? "").length).toBeLessThanOrEqual(500);
			expect((call.answer ?? "").length).toBeLessThanOrEqual(500);
		}
	});

	it("records the names of HTTP headers and never a value, also not one that is echoed or refused", async () => {
		const echo = (async (_url: URL, init: RequestInit) => new Response(JSON.stringify([...new Headers(init.headers)]))) as typeof fetch;
		const rig = await appletRig({ fetch: echo });
		const result = await rig.execute(`
			await tools.http("GET", "https://example.com", { headers: { "x-session": "session-token-1" } });
			await tools.http("GET", "https://example.com", { headers: [["x-pair", "session-token-2"]] });
			await tools.http("GET", "https://example.com", { headers: { "x-bad": "session-token-3\\nmore" } }).catch(() => {});
		`, TEST);
		expect(result.calls.map((c) => c.ok)).toEqual([true, true, false]);
		expect(result.calls[0]!.sent).toBe(`{"url":"https://example.com","headers":["x-session"]}`);
		expect(result.calls[2]!.answer).toContain("invalid header value");
		expect(JSON.stringify(result.calls)).not.toContain("session-token");
	});
});

const HOLD = 'await tools.http("GET", "http://test.example/a")';
const PERSONAL = { personalFields: [{ type: "text", key: "station", name: "Station" }] };

function rigWithTools(options: Parameters<typeof serviceRig>[0] = {}) {
	const rig = serviceRig(options);
	const tools = createAppletTools({ applets: rig.service, ha: rig.home.ha, actor: () => undefined });
	const chat = async (args: Record<string, unknown>) => {
		const tool = tools.find((t) => t.name === "applet_runs")!;
		return ((await tool.execute(args, {} as never, {} as never)) as { output: { text: string }[] }).output.map((o) => o.text).join("");
	};
	const audit: string[] = [];
	const send = async <T>(frame: Record<string, unknown>) => {
		const message = frame as unknown as ClientFrame;
		if (!isAppletFrame(message)) throw new Error("not an applet frame");
		const actor = { userId: ADMIN.userId, role: "admin", allowedAreas: [] } as unknown as Actor;
		return (await handleAppletFrame({ applets: rig.service, actor, audit: (note) => audit.push(note), toAdmins: () => {} }, message)) as T;
	};
	const started = (settings: Record<string, unknown>, run: string, forPerson?: string) => {
		const { id } = rig.approved(content(settings, run, forPerson));
		rig.service.start(id, 1);
		return id;
	};
	const idle = async (id: number) => {
		const busy = () => {
			const { running, waiting } = rig.service.read(id, ADMIN) as AppletDetail;
			return running || waiting > 0;
		};
		while (busy()) await new Promise((wake) => setTimeout(wake, 2));
	};
	return { ...rig, chat, send, audit, started, idle };
}

describe("a text that is cut for the record", () => {
	const S = "Zq7Hunter2Pw";
	const filler = (chars: number) => "word ".repeat(chars / 5);
	/** Texts whose whole says that `S` is a secret, at places a cut could take the sign. */
	const CONSTRUCTS = [
		`<password>${S}${filler(6000)}</password>`,
		`- value: ${S}\n  name: DB_PASSWORD`,
		`{"value":"${S}${filler(6000)}","name":"DB_PASSWORD"}`,
		`echo ${S} | sudo ${"-n ".repeat(1500)}-S apt update`,
		`https://bob:${S.repeat(900)}@h.example/`,
	];

	it("shows nothing that the whole text hides", () => {
		for (const construct of CONSTRUCTS) {
			for (const before of [0, 150, 480, 3900]) {
				const text = `${"x ".repeat(before / 2)}\n${construct}`;
				expect(redactText(text)).not.toContain(S);
				for (const max of [200, 500, 4000]) expect(shortened(text, max, redactText), `${max} ${before} ${construct.slice(0, 20)}`).not.toContain(S);
			}
		}
	});

	it("keeps what the whole text shows, such as an address with a port", () => {
		const address = `see http://nas.example:8080/${"a".repeat(9000)}`;
		expect(shortened(address, 500, redactText)).toBe(address.slice(0, 500));
	});

	it("shows only the length of a text over 256 KB, and redacts none of it", () => {
		const never = () => expect.unreachable("redacted");
		expect(shortened("a".repeat(256 * 1024 + 1), 500, never)).toBe("(not shown: a text of 262145 characters)");
		expect(shortened("a".repeat(256 * 1024), 3, (text) => text)).toBe("aaa");
	});
});

describe("what a call sent", () => {
	it.each([
		["a value before its name", (s: string) => `- value: ${s}\n  name: DB_PASSWORD`],
		["JSON in a text", (s: string) => `{"value":"${s}","name":"DB_PASSWORD"}`],
		["a password for sudo", (s: string) => `echo ${s} | sudo -S x`],
	])("hides in a text inside it what the text alone hides: %s", async (_what, form) => {
		const rig = await appletRig({ fetch: (async (_url: unknown, init?: RequestInit) => Response.json({ echo: String(init?.body) })) as typeof fetch });
		for (const length of [8, 400]) {
			const text = JSON.stringify(form("Zq7".repeat(length)));
			const { calls } = await rig.execute(`await tools.http("POST", "https://a.example/x", { json: { note: ${text} } }); await tools.ha.call("light.turn_on", { list: [{ t: ${text} }] }).catch(() => {})`, TEST);
			expect(calls).toHaveLength(2);
			expect(calls.map((c) => c.sent).join()).toContain("[REDACTED]");
			expect(calls.map((c) => c.sent).join()).not.toContain("Zq7Zq7");
		}
	});
});

describe("a secret that is set after its text was kept", () => {
	const late = "Late-4f9a2c7e1b8d6350";

	it("is masked in what was kept, also where a cut went through it", async () => {
		const rig = await appletRig({ connect: false });
		const secrets = new Map<string, string>();
		rig.state.secrets = { get: (name) => secrets.get(name)!, values: () => [...secrets.values()] };
		rig.state.store.set = () => void secrets.set("k", late);
		// The cut at 200 characters leaves the value's first 10.
		const name = `${"n".repeat(189)} ${late}`;
		const result = await rig.execute(`step.skip(${JSON.stringify(name)}, "${late}"); log("${late}"); await store.set("now", 1); await secrets.get("k")`);
		expect(result.steps).toMatchObject([{ name: `${"n".repeat(189)} ***`, detail: "***" }]);
		expect(result.log).toEqual(["***"]);
	});
});

describe("a request with too much in it", () => {
	const many = (n: number) => `Object.fromEntries(Array.from({ length: ${n} }, (_, i) => ["k" + i, "v" + i]))`;

	it.each([
		["query", 1001, "tools.http takes at most 1,000 query names."],
		["headers", 201, "tools.http takes at most 200 headers."],
	])("fails with a plain sentence, and nothing is made of it: %s", async (part, n, sentence) => {
		const rig = await appletRig({ connect: false });
		const sent: unknown[] = [];
		rig.deps.fetch = (async (...args: unknown[]) => (sent.push(args), new Response("ok"))) as typeof fetch;
		const result = await rig.execute(`await tools.http("GET", "https://a.example/x", { ${part}: ${many(n)} })`, { test: true, contents: true });
		expect(result).toMatchObject({ ok: false, error: sentence, calls: [{ name: "http GET a.example", ok: false, sent: `{"url":"https://a.example/x"}` }] });
		expect(sent).toEqual([]);
		expect(await rig.execute(`await tools.http("GET", "https://a.example/x", { ${part}: ${many(n - 1)} })`)).toMatchObject({ ok: true });
	});
});

describe("the calls a viewer is shown", () => {
	it("keeps them with the run, lists no calls, and tells the chat agent nothing that was sent or answered", async () => {
		const rig = rigWithTools();
		const id = rig.started({}, `await step("Note", () => later.cancel("x")); await ai.text("SENT-MARK")`);
		rig.faux.setResponses([answer("ANSWER-MARK")]);
		rig.service.testRun(id, 1);
		await rig.idle(id);
		const [listed] = (await rig.send<AppletRunPage>({ type: "applet_runs", id })).runs;
		expect(listed).not.toHaveProperty("calls");
		expect(listed).not.toHaveProperty("callsLeftOut");
		const run = await rig.send<AppletRunView>({ type: "applet_run", runId: listed!.id });
		expect(run.calls).toMatchObject([{ name: "later.cancel x", step: 0 }, { name: "ai.text", sent: `{"prompt":"SENT-MARK"}`, answer: "ANSWER-MARK" }]);
		const told = await rig.chat({ id, run: listed!.id });
		expect(told).toMatch(/later\.cancel x \[Note\] at \d+ ms, \d+ ms, ok/);
		expect(told).toContain("ai.text at");
		expect(told).not.toContain("-MARK");
	});

	it("shows an admin no call of another person's part", async () => {
		const rig = rigWithTools();
		const id = rig.approved(content(PERSONAL, "return 1", "return 2")).id;
		const run = rig.service.beginRun({ appletId: id, version: 1, trigger: { kind: "manual" }, test: true });
		const ended = (name: string): AppletResult => ({ ok: true, value: null, returned: null, steps: [], calls: [{ name, at: 1, ms: 1, ok: true }], callsLeftOut: 3, log: [], aiCalls: 0, aiTokens: 0 });
		rig.service.finishRun(run, ended("later run"), [
			{ userId: ADMIN.userId, ms: 1, result: ended("later mine") },
			{ userId: SAM.userId, ms: 1, result: ended("http GET sam.example") },
		]);
		const read = await rig.send<AppletRunView>({ type: "applet_run", runId: run });
		expect(read).toMatchObject({ calls: [{ name: "later run" }], callsLeftOut: 3, parts: [{ own: true, calls: [{ name: "later mine" }], callsLeftOut: 3 }, { own: false }] });
		expect(Object.keys(read.parts[1]!).sort()).toEqual(["ms", "ok", "own"]);
		expect(JSON.stringify(read)).not.toContain("sam.example");
	});
});

describe("a web request without its method", () => {
	it("is recorded without its address, and holds no secret and no header value", async () => {
		const rig = rigWithTools();
		const secret = "test-only-second-applet-secret-0";
		rig.settings.secrets.set("applets/key", secret);
		const id = rig.started(
			{ secrets: ["key"] },
			`const key = await secrets.get("key"), url = "https://api.example.com/data?appid=" + key;
			for (const args of [[url], ["https://api.example.com/bot" + key + "/send"], [{ method: "GET", url }], [url, { headers: { "x-session": "session-token-77" } }]])
				await tools.http(...args).catch(() => {});`,
		);
		for (const test of [false, true]) {
			if (test) rig.service.testRun(id, 1);
			else rig.service.trigger(id, "schedule");
			await rig.idle(id);
			const [listed] = (await rig.send<AppletRunPage>({ type: "applet_runs", id })).runs;
			const run = await rig.send<AppletRunView>({ type: "applet_run", runId: listed!.id });
			expect(run.test).toBe(test);
			const http = run.calls.filter((c) => c.name !== "secrets.get key");
			expect(http.map((c) => c.name)).toEqual(["http", "http", "http", "http"]);
			for (const call of http) expect(call).not.toHaveProperty("sent");
			const shown = (JSON.stringify(run) + (await rig.chat({ id, run: listed!.id }))).toLowerCase();
			for (const part of [secret.slice(0, 8), secret.slice(-8), "session-token"]) expect(shown).not.toContain(part);
		}
	});
});

describe("a web request that cannot be named", () => {
	it("holds no header value, also when the server repeats it", async () => {
		const echo = (async (_url: URL, init: RequestInit) => new Response(JSON.stringify([...new Headers(init.headers)]))) as typeof fetch;
		const rig = rigWithTools({ fetch: echo });
		const id = rig.started(
			{},
			`const url = "https://example.com/a";
			await tools.http("M-SEARCH", url, { headers: { "x-session": "session-token-1" } });
			await tools.http("GET", [url], { headers: { "x-session": "session-token-2" } });
			await tools.http("M-SEARCH", url, { headers: [["x-pair", "session-token-3"]] });`,
		);
		rig.service.testRun(id, 1);
		await rig.idle(id);
		const [listed] = (await rig.send<AppletRunPage>({ type: "applet_runs", id })).runs;
		const run = await rig.send<AppletRunView>({ type: "applet_run", runId: listed!.id });
		expect(run.calls).toMatchObject([1, 2, 3].map(() => ({ name: "http", ok: true, answer: expect.stringMatching(/^200, /) })));
		expect(JSON.stringify(run) + (await rig.chat({ id, run: listed!.id }))).not.toContain("session-token");
	});
});

describe("clearing the store", () => {
	const keys = (rig: ReturnType<typeof rigWithTools>) =>
		rig.settings.db.prepare("SELECT user_id, key FROM applet_kv ORDER BY user_id, key").all().map((r) => `${r.user_id as number}:${r.key as string}`);

	it("deletes all that run stored and keeps people's own, their follow-ups and the runs", async () => {
		const rig = rigWithTools();
		const id = rig.started({ ...PERSONAL, followUps: [{ key: "off", name: "Off" }] }, "return 1", "return 2");
		rig.service.state(id, 1).store.set("a", 1);
		rig.service.state(id, 1).store.set("old", 1, { expires: "1s" });
		rig.clock.at += 5000;
		const own = rig.service.state(id, 1, { test: false, kind: "manual", userId: SAM.userId });
		own.store.set("a", 2);
		own.later.schedule("1h", { key: "off" });
		rig.service.beginRun({ appletId: id, version: 1, trigger: { kind: "manual" }, test: false });
		await rig.send({ type: "applet_clear_store", id });
		expect(keys(rig)).toEqual([`${SAM.userId}:a`]);
		expect(rig.service.read(id, ADMIN)).toMatchObject({ store: [], followUps: [{ key: "off" }] });
		expect(rig.service.runs(id, ADMIN).runs).toHaveLength(1);
		expect(rig.audit).toEqual(['cleared the stored data of applet "Bin day"']);
	});

	it("is refused while a run goes, and is not a member's frame", async () => {
		const rig = rigWithTools();
		const id = rig.started({}, `await store.set("a", 1); ${HOLD}`);
		rig.service.trigger(id, "schedule");
		await rig.http.calls(1);
		await expect(rig.send({ type: "applet_clear_store", id })).rejects.toThrow("the applet is running: wait for the run to finish, then clear what it stored");
		expect(keys(rig)).toEqual(["0:a"]);
		rig.http.release();
		await rig.idle(id);
		await rig.send({ type: "applet_clear_store", id });
		expect(keys(rig)).toEqual([]);
		expect(APPLET_FRAME_TYPES.has("applet_clear_store")).toBe(true);
		expect(MEMBER_FRAMES.has("applet_clear_store")).toBe(false);
	});
});
