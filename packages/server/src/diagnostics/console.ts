/**
 * `console.warn` and `console.error` become events too: the calling line and the safe fields of an Error passed to them,
 * never the text; a line written by `reportProblem` (problem.ts) has its code and fields as well. The lines still go to
 * the console as before.
 */
import { errorFields, parseFrame, problemFields } from "./events.ts";
import type { Diagnostics } from "./index.ts";
import { currentProblem, reportProblem } from "./problem.ts";

/** Once, in main.ts. Returns how to undo it (tests). */
export function captureConsole(diagnostics: Diagnostics): () => void {
	const originals = { warn: console.warn, error: console.error };
	let recording = false;
	const capture = (level: "warn" | "error") => {
		const original = originals[level];
		console[level] = function captured(...args: unknown[]) {
			original.apply(console, args);
			// Whatever is logged while an event is recorded is not one.
			if (recording) return;
			recording = true;
			try {
				const problem = currentProblem();
				const holder: { stack?: string } = {};
				// The line that reported: the caller of `reportProblem`, or of the console method itself.
				Error.captureStackTrace(holder, problem === undefined ? captured : reportProblem);
				const caller = parseFrame(holder.stack?.split("\n")[1] ?? "");
				diagnostics.record({
					event: level === "warn" ? "warning" : "error",
					level,
					file: caller?.file,
					line: caller?.line,
					...(problem === undefined ? {} : problemFields(problem.code, problem.fields)),
					...errorFields(problem?.error ?? args.find((arg) => arg instanceof Error)),
				});
			} finally {
				recording = false;
			}
		};
	};
	capture("warn");
	capture("error");
	return () => Object.assign(console, originals);
}
