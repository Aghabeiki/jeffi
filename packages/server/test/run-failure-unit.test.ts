/**
 * What api/mapping.ts makes of a `pi.live` document whose run ended without an answer: which kind a model error was, and
 * the line for a summary that failed while the chat goes on. run-failure.test.ts drives the real pi-durable.
 */
import { runFailureWords } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { buildLive, CallIndex } from "../src/api/mapping.ts";

const shown = (doc: Record<string, unknown>, provider = "lab") =>
	buildLive({ entries: [], docs: { "pi.live": doc, "pi.agent": { model: { provider, modelId: "mid" } } } } as unknown as Parameters<typeof buildLive>[0], {
		approvals: [],
		calls: new CallIndex(),
		guard: { redact: (text: string) => text.replace("hunter2", "[REDACTED]") } as never,
		firstSeen: new Map(),
	});

const modelError = (detail: string, summaryError?: string, provider?: string) =>
	shown({ runFailure: { reason: "model_error", detail }, ...(summaryError === undefined ? {} : { compactionFailure: { error: summaryError } }) }, provider).failure;

const TOO_LONG = 'Summarization failed: 400: {"error":{"message":"This model\'s maximum context length is 6000 tokens.","code":"context_length_exceeded"}}';
const WRONG_KEY = 'Summarization failed: 401: {"error":{"message":"Incorrect API key provided: hunter2"}}';

describe("which kind of model error", () => {
	it("a needed summary that failed because the chat is too long", () => {
		expect(modelError(`Compaction failed: ${TOO_LONG}`, TOO_LONG)).toEqual({ reason: "model_error", detail: `Compaction failed: ${TOO_LONG}`, modelError: "summary_too_long" });
	});

	it("a needed summary that failed for another reason, with its redacted text", () => {
		const failure = modelError(`Compaction failed: ${WRONG_KEY}`, WRONG_KEY);
		expect(failure?.modelError).toBe("summary");
		expect(failure?.detail).toContain("[REDACTED]");
		expect(failure?.detail).not.toContain("hunter2");
	});

	it("a request that did not fit, also when the summary made for it failed", () => {
		const overflow = "400: This model's maximum context length is 6000 tokens.";
		expect(modelError(overflow)?.modelError).toBe("overflow");
		expect(modelError(overflow, WRONG_KEY)?.modelError).toBe("overflow");
	});

	it("knows an overflow that only one provider words this way", () => {
		expect(modelError("400 status code (no body)", undefined, "cerebras")?.modelError).toBe("overflow");
		expect(modelError("400 status code (no body)")?.modelError).toBeUndefined();
	});

	it("an ordinary error has no kind, also after an older summary failure", () => {
		expect(modelError("529 overloaded")).toEqual({ reason: "model_error", detail: "529 overloaded" });
		expect(modelError("529 overloaded", WRONG_KEY)?.modelError).toBeUndefined();
		expect(runFailureWords(modelError("529 overloaded")!, true).title).toBe("The model did not answer");
	});

	it("only a model error has one", () => {
		const { failure } = shown({ runFailure: { reason: "faulted", detail: "too many tokens" } });
		expect(failure).toEqual({ reason: "faulted", detail: "too many tokens" });
		expect(runFailureWords(failure!, true).title).toBe("Something went wrong in Jeffi");
	});
});

describe("the status of the chat", () => {
	it("is failed only after a fault: a run that only stopped leaves it idle", () => {
		const status = (reason: string) => shown({ runFailure: { reason } }).status;
		for (const reason of ["aborted", "turn_limit", "reset", "nothing_to_answer"]) expect(status(reason), reason).toBe("idle");
		for (const reason of ["model_error", "no_model", "faulted", "restart_limit", "new_reason"]) expect(status(reason), reason).toBe("failed");
	});
});

describe("a summary that failed while the chat goes on", () => {
	const compactionFailure = { error: WRONG_KEY };

	it("is told to an idle and to a running chat, not beside a run failure or during the next attempt", () => {
		expect(shown({ compactionFailure }).summaryFailed).toBe(true);
		expect(shown({ compactionFailure, run: { taskId: 1, inputs: [], turns: 0 } }).summaryFailed).toBe(true);
		expect(shown({ compactionFailure, runFailure: { reason: "aborted" } }).summaryFailed).toBeUndefined();
		expect(shown({ compactionFailure, compactions: [{ taskId: 2 }] }).summaryFailed).toBeUndefined();
		expect(shown({}).summaryFailed).toBeUndefined();
	});
});
