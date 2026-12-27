import type { CommitPublication } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { captureConsole } from "../src/diagnostics/console.ts";
import type { DiagnosticEvent } from "../src/diagnostics/events.ts";
import type { Diagnostics } from "../src/diagnostics/index.ts";
import { reportProblem } from "../src/diagnostics/problem.ts";
import { RunRecorder } from "../src/diagnostics/runs.ts";
import { adaptTool, type ToolAdapterDeps } from "../src/mcp/tool-adapter.ts";

const recorder = () => {
	const events: DiagnosticEvent[] = [];
	const clock = { now: 0 };
	const runs = new RunRecorder((event) => events.push(event), () => clock.now);
	const commit = (...changes: unknown[]) => void runs.observer.advance({ changes } as unknown as CommitPublication, undefined as never);
	return { events, clock, runs, commit };
};

/** A `pi.live` change that set `path`. */
const live = (state: object, path: string) => ({ type: "document", kind: "change", record: { kind: "pi.live" }, conversationId: 1, value: state, ops: [["s", [path], null]] });
const result = (id: number, conversationId: number) => ({
	type: "entry",
	value: { id, conversationId, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "c", toolName: "bash", isError: false, content: [] }] },
});

describe("run records", () => {
	it("measure a run in memory and keep its id once it has one", () => {
		const { events, clock, runs, commit } = recorder();
		commit(live({ run: {} }, "run"));
		clock.now = 40;
		commit(live({ run: { first: 5 } }, "run"));
		clock.now = 100;
		runs.runEnded(1, { kind: "answered", first: 5, last: 9 } as never);
		expect(events.map((e) => [e.event, e.runId, e.durationMs])).toEqual([["run_start", undefined, undefined], ["run_end", 5, 100]]);
	});

	it("record no start and no duration for a run found under way after a restart", () => {
		const { events, runs, commit } = recorder();
		commit(live({ run: { first: 5 }, generation: { attempt: 2 } }, "generation"));
		commit(result(6, 1));
		runs.runEnded(1, { kind: "unanswered", reason: "aborted", first: 5, detail: "the words of someone" } as never);
		expect(events.map((e) => [e.event, e.runId])).toEqual([["tool_call", 5], ["run_end", 5]]);
		expect(events[1]).toMatchObject({ level: "warn", reason: "aborted" });
		expect(events[1]!.durationMs).toBeUndefined();
		expect(JSON.stringify(events)).not.toContain("words");
	});

	it("leave out the copied entries of a conversation the commit created", () => {
		const { events, commit } = recorder();
		commit({ type: "conversation", value: { id: 2 } }, result(3, 2));
		expect(events).toEqual([]);
	});
});

describe("model and tool call records", () => {
	it("keep a model id with slashes and the call id of a two-part tool call id", () => {
		const { events, commit } = recorder();
		const model = "accounts/fireworks/models/some-model";
		commit({ type: "entry", value: { id: 1, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", provider: "fireworks", model, stopReason: "toolUse", content: [] }] } });
		commit({ type: "entry", value: { id: 2, conversationId: 1, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "call_a|fc_b", toolName: "bash", isError: false, content: [] }] } });
		expect(events).toMatchObject([{ event: "model_request", model }, { event: "tool_call", toolCallId: "call_a" }]);
	});
});

describe("MCP call records", () => {
	const call = async (connection: ToolAdapterDeps["connection"]) => {
		const failures: unknown[] = [];
		const tool = adaptTool({ server: "notes", outputsDir: undefined, redact: (text) => text, report: (failure) => failures.push(failure), connection }, { name: "search", inputSchema: { type: "object" } } as never, "mcp__notes__search", false);
		const run = tool as unknown as { execute: (args: unknown, api: unknown, context: unknown) => Promise<unknown> };
		await run.execute({}, { conversationId: 1, callId: "c" }, {}).catch(() => undefined);
		return failures;
	};
	const ids = { chatId: 1, toolCallId: "c", server: "notes", tool: "search" };

	it("record a needed sign-in", async () => {
		expect(await call(async () => ({ refusal: "sign in first", authRequired: true }))).toEqual([{ ...ids, signIn: "needed" }]);
	});

	it("record a connection that could not be had", async () => {
		const error = new Error("down");
		expect(await call(async () => Promise.reject(error))).toEqual([{ ...ids, error }]);
	});
});

describe("console capture", () => {
	it("records each warning once, not what is logged while recording, and can be undone", () => {
		const events: DiagnosticEvent[] = [];
		const original = console.warn;
		const quiet = () => undefined;
		console.warn = quiet;
		const restore = captureConsole({
			record: (event: DiagnosticEvent) => {
				events.push(event);
				console.warn("from inside the recording");
			},
		} as unknown as Diagnostics);
		console.warn("a sentence");
		restore();
		expect(console.warn).toBe(quiet);
		console.warn = original;
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ event: "warning", level: "warn", file: "packages/server/test/diagnostics-record-unit.test.ts" });
		expect(JSON.stringify(events)).not.toContain("sentence");
	});
});

describe("a reported problem", () => {
	it("has its code, short identifiers, numbers and the line that reported it, and none of the text", () => {
		const events: DiagnosticEvent[] = [];
		const printed: unknown[][] = [];
		const warn = console.warn;
		console.warn = (...args: unknown[]) => void printed.push(args);
		const restore = captureConsole({ record: (event: DiagnosticEvent) => events.push(event) } as unknown as Diagnostics);
		try {
			reportProblem("warn", "settings_unreadable", { section: "policy", keys: ["interactive.forbidden", "a path of words"], name: "two words", count: 2 }, "the words of someone", new TypeError("more words"));
			console.warn("a line of its own");
		} finally {
			restore();
			console.warn = warn;
		}
		expect(printed).toEqual([["the words of someone"], ["a line of its own"]]);
		expect(events[0]).toMatchObject({ event: "warning", level: "warn", code: "settings_unreadable", section: "policy", keys: ["interactive.forbidden"], count: 2, errorClass: "TypeError", file: "packages/server/test/diagnostics-record-unit.test.ts" });
		expect(events[0]!.name).toBeUndefined();
		expect(events[1]!.code).toBeUndefined();
		expect(JSON.stringify(events)).not.toContain("words");
	});
});
