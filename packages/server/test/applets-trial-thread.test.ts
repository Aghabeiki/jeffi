/**
 * The thread of a try (trial-thread.ts): it gives one text or one refusal, a thread that does not end by itself is
 * ended, and the server's main thread goes on while a draft does its worst.
 */
import { afterEach, describe, expect, it } from "vitest";
import { hashOf, parseContent } from "../src/applets/model.ts";
import { type ThreadDeps, type ThreadOptions, tryInThread } from "../src/applets/trial-thread.ts";
import type { TrialParams } from "../src/applets/trial.ts";
import { createAppletTools } from "../src/applets/tools.ts";
import { content, serviceRig } from "./applets-service-rig.ts";

/** What a try may still take of the main thread at a time. */
const FREEZE_MAX_MS = 300;
const STATES = Array.from({ length: 3000 }, (_, i) => ({ entity_id: `sensor.s${i}`, state: String(i), attributes: { friendly_name: `S${i}`, note: "x".repeat(300) }, last_changed: "2027-01-01T00:00:00Z" }));

function deps(run: string, settings: Record<string, unknown> = {}): ThreadDeps {
	const parsed = parseContent(content(settings, run));
	const draft = { ...parsed, version: 1, revision: 1, pinned: false, hash: hashOf(parsed) };
	return {
		applets: { draftOf: () => ({ draft, dailyAiTokens: 200_000 }), secrets: { isSet: () => false } },
		ha: { snapshot: () => ({ connected: true, states: STATES }), serviceNames: () => ["light.turn_on"], homeConfig: () => ({ time_zone: "UTC" }) } as unknown as ThreadDeps["ha"],
	};
}

/** A thread program of the test's own, in place of the try's. */
const program = (code: string): URL => new URL(`data:text/javascript,${encodeURIComponent(`import { parentPort } from "node:worker_threads"; ${code}`)}`);
const BEGUN = 'parentPort.postMessage("begun");';

const left = new AbortController();
const running: Promise<unknown>[] = [];
/** A try, and how long the main event loop stood still at most while it went. */
function watched(of: ThreadDeps, params: Partial<TrialParams> = {}, signal = left.signal, options?: ThreadOptions) {
	let last = performance.now();
	let longest = 0;
	const beat = setInterval(() => {
		const now = performance.now();
		longest = Math.max(longest, now - last);
		last = now;
	}, 5);
	const text = tryInThread(of, { id: 1, runs: [{}], ...params }, signal, options).finally(() => clearInterval(beat));
	running.push(text);
	return { text, longest: () => longest };
}
afterEach(async () => {
	// Only a test that failed leaves one.
	await Promise.allSettled(running.splice(0));
});

describe("a try in its thread", () => {
	it("gives the text of a normal try, over the states the main thread read", async () => {
		const { text, longest } = watched(deps('return (await tools.ha.read("sensor.s7")).state'));
		expect(await text).toContain('"returned":"7"');
		expect(longest()).toBeLessThan(FREEZE_MAX_MS);
	});

	it.each([
		["200,000 query names", `const query = {}; for (let i = 0; i < 200000; i++) query["k" + i] = 1; await tools.http("GET", "https://a.example/x", { query })`, "at most 1,000 query names"],
		["200,000 headers", `const headers = {}; for (let i = 0; i < 200000; i++) headers["k" + i] = "v"; await tools.http("GET", "https://a.example/x", { headers })`, "at most 200 headers"],
		["AI data of < and 200,000 blanks", `await ai.text("x", { data: "<" + " ".repeat(200000) })`, "no made-up answer"],
	])("leaves the main thread free with %s", async (_what, run, told) => {
		const { text, longest } = watched(deps(run));
		expect(await text).toContain(told);
		expect(longest()).toBeLessThan(FREEZE_MAX_MS);
	}, 60_000);

	it("ends an endless loop at the draft's time limit", async () => {
		const { text, longest } = watched(deps("while (true) {}", { limits: { timeoutMs: 500 } }));
		expect(await text).toContain("The run ran out of time.");
		expect(longest()).toBeLessThan(FREEZE_MAX_MS);
	});

	it("stops with the chat's run, and says so", async () => {
		const chat = new AbortController();
		const { text } = watched(deps("while (true) {}"), {}, chat.signal);
		chat.abort();
		// The thread answers in order, or is ended 1 s later: how long it takes to start decides.
		expect(await text.catch((error: Error) => error.message)).toContain("The try was stopped with the chat's run.");
		await expect(watched(deps("return 1"), {}, chat.signal).text).rejects.toThrow("It gave no result.");
		expect(await watched(deps("return 1")).text).toContain("run 1 (manual) ok");
	});

	it.each([
		["a crash", `${BEGUN} throw new Error("boom")`, "The try broke off and gave no result."],
		["an end with no answer", BEGUN, "The try broke off and gave no result."],
		["no memory left", `${BEGUN} const kept = []; for (;;) kept.push(new Array(100000).fill(kept.length))`, "The try ran out of memory and gave no result."],
	])("says %s plainly, and takes the next try", async (_what, code, sentence) => {
		const failed = watched(deps("return 1"), {}, left.signal, { entry: program(code) });
		await expect(failed.text).rejects.toThrow(sentence);
		expect(failed.longest()).toBeLessThan(FREEZE_MAX_MS);
		expect(await watched(deps("return 1")).text).toContain("run 1 (manual) ok");
	}, 60_000);

	it("counts \"begun\" once, so a thread that keeps saying it still ends", async () => {
		const chatters = program(`${BEGUN} setInterval(() => { ${BEGUN} }, 100)`);
		await expect(watched(deps("return 1"), {}, left.signal, { entry: chatters, deadlineMs: 500 }).text).rejects.toThrow("The try ran out of time and gave no result");
	});

	it("takes the first reply", async () => {
		const twice = program('parentPort.postMessage({ text: "first" }); parentPort.postMessage({ text: "second" })');
		expect(await watched(deps("return 1"), {}, left.signal, { entry: twice }).text).toBe("first");
	});

	it.each(["null", "{}", '"done"', "{ text: 5 }", "{ refusal: {} }"])("takes %s as a reply for a thread that broke off", async (reply) => {
		const odd = program(`parentPort.postMessage(${reply})`);
		await expect(watched(deps("return 1"), {}, left.signal, { entry: odd }).text).rejects.toThrow("The try broke off and gave no result.");
	});

	it("keeps the thread to 256 MB", async () => {
		// 320 arrays of 1 MB.
		const large = program(`${BEGUN} const kept = []; while (kept.length < 320) kept.push(new Array(131072).fill(kept.length)); parentPort.postMessage({ text: "kept all" })`);
		await expect(watched(deps("return 1"), {}, left.signal, { entry: large }).text).rejects.toThrow("The try ran out of memory and gave no result.");
	});

	it("takes a draft that fills the 128 MB it may have", async () => {
		const full = 'const kept = []; for (let i = 0; i < 115; i++) kept.push("x".repeat(1048576) + i); return kept.length';
		expect(await watched(deps(full, { limits: { memoryMb: 128 } })).text).toContain('"returned":115');
	});

	it("answers an abort from inside the thread, with what the try had done", async () => {
		const chat = new AbortController();
		const { text } = watched(deps("while (true) {}"), {}, chat.signal);
		chat.abort();
		// A thread that did not hear it would be ended, and give no text.
		expect(await text).toContain("This try did not finish. The try was stopped with the chat's run.");
	});

	it("gives the thread an empty environment", async () => {
		const tells = program("parentPort.postMessage({ text: JSON.stringify(process.env) })");
		expect(await watched(deps("return 1"), {}, left.signal, { entry: tells }).text).toBe("{}");
	});

	it.each([
		["before it began", "for (;;) {}"],
		["after it began", `${BEGUN} for (;;) {}`],
	])("ends a thread that does not answer in its time, stuck %s", async (_when, code) => {
		const stuck = watched(deps("return 1"), {}, left.signal, { entry: program(code), deadlineMs: 500 });
		await expect(stuck.text).rejects.toThrow("The try ran out of time and gave no result");
		expect(await watched(deps("return 1")).text).toContain("run 1 (manual) ok");
	});

	it("ends a thread that does not hear the chat's abort", async () => {
		const chat = new AbortController();
		const stuck = watched(deps("return 1"), {}, chat.signal, { entry: program(`${BEGUN} for (;;) {}`) });
		chat.abort();
		await expect(stuck.text).rejects.toThrow("The try was stopped with the chat's run. It gave no result.");
	});

	it("runs one try at a time, until the thread is gone", async () => {
		const first = watched(deps("return 1"));
		await expect(watched(deps("return 2")).text).rejects.toThrow("Another try is running.");
		await first.text;
		expect(await watched(deps("return 2")).text).toContain('"returned":2');
	});

	it("passes on a refusal made before anything runs", async () => {
		await expect(watched(deps("return 1"), { runs: [{ trigger: { kind: "button" } }] }).text).rejects.toThrow("Run 1: the draft has no button trigger.");
	});

	it("is what applet_try gives", async () => {
		const rig = serviceRig();
		const { id, hash } = rig.service.draft(content({}, "return 'done'"));
		const tool = createAppletTools({ applets: rig.service, ha: rig.home.ha }).find((t) => t.name === "applet_try")!;
		const { output } = (await tool.execute({ id, runs: [{}] }, {} as never, {} as never)) as { output: { text: string }[] };
		expect(output[0]!.text).toContain(`Draft v1, revision 1, hash ${hash}.\nResults: run 1 (manual) ok.`);
	});
});
