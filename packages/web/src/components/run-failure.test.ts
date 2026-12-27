/** A run that ended without an answer, in words (shared/run-failure.ts) and in the chat. */
import type { AssistantItem, Live, RunFailureInfo, UserRole } from "@jeffi/shared/protocol";
import { runFailureWords } from "@jeffi/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControllerContext } from "../hooks.ts";
import { buildRows, type Row } from "../lib/transcript.ts";
import { AuthContext } from "../state/auth.ts";
import { emptyLive } from "../state/conv-state.ts";
import { Controller } from "../state/controller.ts";
import { RowView } from "./TranscriptRows.tsx";

const render = (row: Row, role: UserRole = "admin") => {
	const ctl = new Controller({ createSocket: () => { throw new Error("no socket in this test"); } });
	const auth = { username: "u", role, haAuthAvailable: false, ingress: false, mock: false, signOut: async () => undefined, recheck: async () => false };
	return renderToStaticMarkup(createElement(AuthContext.Provider, { value: auth }, createElement(ControllerContext.Provider, { value: ctl }, createElement(RowView, { row, onRewind: () => undefined }))));
};
const failureRow = (failure: RunFailureInfo, role?: UserRole) => render({ kind: "failure", key: "f", failure }, role);
const rows = (live: Partial<Live>) => buildRows([], { ...emptyLive(), ...live }, [], []);

const LIMIT = "That is your limit for one reply. Continue, or change it in Settings → General.";
const LARGER = "Pick a larger model or start a new chat.";
const stop = (title: string, hint?: string) => ({ title, ...(hint ? { hint } : {}), fault: false, action: "Continue" });
const broken = (title: string, hint?: string) => ({ title, ...(hint ? { hint } : {}), fault: true, action: "Retry" });

describe("the words", () => {
	const cases: [RunFailureInfo, object][] = [
		[{ reason: "turn_limit", detail: "60 turns" }, stop("Stopped after 60 steps", LIMIT)],
		[{ reason: "turn_limit", detail: "1 turn" }, stop("Stopped after 1 step", LIMIT)],
		[{ reason: "turn_limit" }, stop("Stopped at the step limit", LIMIT)],
		[{ reason: "aborted" }, stop("Stopped")],
		[{ reason: "reset" }, { title: "Stopped by a reset", fault: false }],
		[{ reason: "no_model" }, broken("The model is not available", "Pick another model.")],
		[{ reason: "nothing_to_answer" }, { title: "There was nothing to answer", fault: false }],
		[{ reason: "interrupted" }, broken("Interrupted by a restart")],
		[{ reason: "restart_limit" }, broken("Interrupted by a restart")],
		[{ reason: "orphaned" }, broken("Interrupted by a restart")],
		[{ reason: "faulted" }, broken("Something went wrong in Jeffi")],
		[{ reason: "model_error", modelError: "summary_too_long" }, broken("This chat could not be summarized", `It is too long for this model. ${LARGER}`)],
		[{ reason: "model_error", modelError: "summary" }, broken("This chat could not be summarized")],
		[{ reason: "model_error", modelError: "overflow" }, broken("This chat is too long for the model", LARGER)],
		[{ reason: "model_error" }, broken("The model did not answer")],
		[{ reason: "new_reason" }, broken("The run ended without an answer (new_reason)")],
	];

	it.each(cases)("%o", (failure, words) => {
		expect(runFailureWords(failure, true)).toEqual(words);
	});

	it("do not send a member to Settings", () => {
		expect(runFailureWords({ reason: "turn_limit", detail: "60 turns" }, false).hint).toBe("That is your limit for one reply.");
		expect(failureRow({ reason: "turn_limit", detail: "60 turns" }, "member")).not.toContain("Settings");
		expect(failureRow({ reason: "turn_limit", detail: "60 turns" }, "admin")).toContain("Settings → General");
	});
});

describe("in the chat", () => {
	it("a stop is a quiet line: no alarm and no technical text", () => {
		const html = failureRow({ reason: "turn_limit", detail: "60 turns" });
		expect(html).toContain("row-notice");
		expect(html).toContain("Stopped after 60 steps");
		expect(html).toContain(">Continue</button>");
		for (const alarm of ['role="alert"', "✗", "red", "failure-box", "60 turns"]) expect(html).not.toContain(alarm);
	});

	it("a fault is an alert with the technical text below", () => {
		const html = failureRow({ reason: "model_error", detail: "401 wrong key" });
		expect(html).toContain('role="alert"');
		expect(html).toContain("✗ The model did not answer");
		expect(html).toContain('<div class="failure-detail">401 wrong key</div>');
		expect(html).toContain(">Retry</button>");
		expect(html).not.toContain("model_error");
	});

	it("nothing to answer has no button", () => {
		const html = failureRow({ reason: "nothing_to_answer" });
		expect(html).toContain("There was nothing to answer");
		expect(html).not.toContain("<button");
	});

	it("a stopped answer shows no red error", () => {
		const item: AssistantItem = { type: "assistant", id: "1", at: 1, text: "Half", toolCalls: [], model: "m", stop: "aborted", errorText: "Request was aborted" };
		const html = render({ kind: "assistant", key: "1", item, itemId: "1" });
		expect(html).toContain("Interrupted by user");
		expect(html).not.toContain("Request was aborted");
	});

	it("says that a background summary failed, in one quiet line", () => {
		const [row] = rows({ summaryFailed: true });
		const html = render(row!);
		expect(html).toContain("The older part of this chat could not be summarized. Jeffi tries again later.");
		expect(html).not.toContain('role="alert"');
		expect(rows({})).toEqual([]);
	});
});
