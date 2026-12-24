/**
 * `console.warn` and `console.error` become events too: the calling line and the safe fields of an Error passed to them,
 * never the text. The lines still go to the console as before.
 */
import { errorFields, parseFrame } from "./events.ts";
import type { Diagnostics } from "./index.ts";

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
				const holder: { stack?: string } = {};
				Error.captureStackTrace(holder, captured);
				const caller = parseFrame(holder.stack?.split("\n")[1] ?? "");
				diagnostics.record({
					event: level === "warn" ? "warning" : "error",
					level,
					file: caller?.file,
					line: caller?.line,
					...errorFields(args.find((arg) => arg instanceof Error)),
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
