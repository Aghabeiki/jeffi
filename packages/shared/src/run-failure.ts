/** Why a run ended without an answer, in words: the chat's row and the notification both say this. */

/**
 * What a `model_error` was, as the server reads it: the summary a request needed failed (because the chat is too long
 * for the model, or for another reason), or the request itself did not fit. Absent for any other.
 */
export type ModelErrorKind = "summary_too_long" | "summary" | "overflow";

export interface RunFailureInfo {
	/** pi-durable's `RunFailureReason`. */
	reason: string;
	/** Technical text, redacted. */
	detail?: string;
	modelError?: ModelErrorKind;
}

export interface RunFailureWords {
	title: string;
	hint?: string;
	/** Something went wrong; otherwise the run only stopped. */
	fault: boolean;
	/** The label of the button that resumes the run; absent: there is nothing to resume. */
	action?: "Continue" | "Retry";
}

const STOPPED: RunFailureWords = { title: "Stopped", fault: false, action: "Continue" };
const RESTARTED: RunFailureWords = { title: "Interrupted by a restart", fault: true, action: "Retry" };

const fault = (title: string, hint?: string): RunFailureWords => ({ title, ...(hint === undefined ? {} : { hint }), fault: true, action: "Retry" });

function modelError(kind: ModelErrorKind | undefined): RunFailureWords {
	switch (kind) {
		case "summary_too_long":
			return fault("This chat could not be summarized", "It is too long for this model. Pick a larger model or start a new chat.");
		case "summary":
			return fault("This chat could not be summarized");
		case "overflow":
			return fault("This chat is too long for the model", "Pick a larger model or start a new chat.");
		default:
			return fault("The model did not answer");
	}
}

/** `admin`: whether the reader can open Settings → General. */
export function runFailureWords(failure: RunFailureInfo, admin: boolean): RunFailureWords {
	switch (failure.reason) {
		case "turn_limit": {
			// The detail is "1 turn" or "N turns".
			const turns = Number.parseInt(failure.detail ?? "", 10);
			const title = Number.isNaN(turns) ? "Stopped at the step limit" : `Stopped after ${turns} ${turns === 1 ? "step" : "steps"}`;
			const hint = `That is your limit for one reply.${admin ? " Continue, or change it in Settings → General." : ""}`;
			return { title, hint, fault: false, action: "Continue" };
		}
		case "aborted":
			return STOPPED;
		case "reset":
			// The reset took the run's messages out of the context, so there is nothing to resume.
			return { title: "Stopped by a reset", fault: false };
		case "no_model":
			return fault("The model is not available", "Pick another model.");
		case "nothing_to_answer":
			return { title: "There was nothing to answer", fault: false };
		case "interrupted":
		case "restart_limit":
		case "orphaned":
			return RESTARTED;
		case "faulted":
			return fault("Something went wrong in Jeffi");
		case "model_error":
			return modelError(failure.modelError);
		default:
			return fault(`The run ended without an answer (${failure.reason})`);
	}
}

/** Whether a run that ended for this pi-durable reason failed; otherwise it only stopped. */
export const endedInFault = (reason: string): boolean => runFailureWords({ reason }, false).fault;
