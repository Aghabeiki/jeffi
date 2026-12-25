/**
 * The diagnostic event and the only ways text from outside gets into one. An event holds identifiers, numbers and stack
 * frames, never a message: whatever could hold a person's words is left out.
 */
import { fileURLToPath } from "node:url";
import type { ProblemCode, ProblemFields } from "./problem.ts";

export type DiagnosticName = "run_start" | "run_end" | "model_request" | "tool_call" | "compaction" | "connection" | "mcp_call" | "warning" | "error" | "test";
export type DiagnosticLevel = "info" | "warn" | "error";

/** Flat: the fields go to the file line and to the server's record attributes as they are. */
export type DiagnosticEvent = {
	event: DiagnosticName;
	level: DiagnosticLevel;
	chatId?: number | undefined;
	/** The run's first entry; a continued run keeps it. */
	runId?: number | undefined;
	entryId?: number | undefined;
} & Record<string, string | number | boolean | string[] | undefined>;

export type ConnectionChange = {
	kind: "home_assistant" | "mcp" | "ssh_host";
	/** A name the owner gave; left out when there is none. */
	name?: string | undefined;
	from: string;
	to: string;
	error?: unknown;
};

export type McpFailure = {
	chatId: number;
	toolCallId: string;
	server: string;
	tool: string;
	signIn?: "needed" | "rejected";
	error?: unknown;
};

/** A short identifier (a code, a type, a name), or nothing: a sentence never passes. */
export const identifier = (value: unknown): string | undefined => {
	const text = typeof value === "number" ? String(value) : value;
	return typeof text === "string" && /^[\w.:-]{1,64}$/.test(text) ? text : undefined;
};

/** A tool call id. OpenAI Responses ids are `call_…|fc_…`: the part before the `|` names the call. */
export const callId = (id: string): string | undefined => identifier(id.split("|")[0]);

/** What an event may carry of a reported problem (problem.ts): the code, short identifiers and finite numbers. */
export function problemFields(code: ProblemCode, { section, keys, name, chatId, appletId, status, count }: ProblemFields): Record<string, string | number | string[] | undefined> {
	const number = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
	const paths = (keys ?? []).filter((key) => /^[\w.[\]]{1,64}$/.test(key)).slice(0, 20);
	return {
		code,
		section: identifier(section),
		keys: paths.length === 0 ? undefined : paths,
		name: identifier(name),
		chatId: number(Number(chatId ?? Number.NaN)),
		appletId: number(appletId),
		status: number(status),
		count: number(count),
	};
}

export const httpStatus = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined);

/** The server's own tree: a frame outside it (and outside Node) is not reported. */
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const FRAME = /^ {4}at (?:((?:async )?(?:new )?[\w$.<>#[\] ]{1,100}) \()?((?:file:\/\/)?\/[^\s():]+|node:[\w./-]+):(\d+):(\d+)\)?$/;

export type Frame = { fn?: string; file: string; line: number };

/** One `at …` line of a stack as function, file (relative to the app) and line. */
export function parseFrame(text: string): Frame | undefined {
	const match = FRAME.exec(text);
	if (match === null) return undefined;
	const path = match[2]!.replace(/^file:\/\//, "");
	if (!path.startsWith("node:") && !path.startsWith(ROOT)) return undefined;
	return { ...(match[1] === undefined ? {} : { fn: match[1] }), file: path.startsWith(ROOT) ? path.slice(ROOT.length) : path, line: Number(match[3]) };
}

/** The frames of a stack, read only after its `name: message` header: a message line that looks like a frame is not one. */
function stackFrames(error: { stack?: unknown; message?: unknown }): string | undefined {
	const { stack, message } = error;
	if (typeof stack !== "string" || typeof message !== "string") return undefined;
	let body = stack;
	if (message !== "") {
		const at = stack.indexOf(`: ${message}`);
		// A stack that does not carry the message as it is now: where the header ends is unknown.
		if (at < 0) return undefined;
		body = stack.slice(at + 2 + message.length);
	}
	const frames = body.split("\n").flatMap((line) => {
		const frame = parseFrame(line);
		return frame === undefined ? [] : [`${frame.fn ?? "<anonymous>"} ${frame.file}:${frame.line}`];
	});
	return frames.length === 0 ? undefined : frames.slice(0, 20).join("\n");
}

type ErrorLike = { name?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; cause?: unknown; stack?: unknown; message?: unknown; constructor?: { name?: unknown } };

export type ErrorFields = { errorClass?: string; errorCode?: string; errorStatus?: number; errorNetCode?: string; errorStack?: string };

/** What an event may say about a thrown value: class, code, HTTP status, Node network code (also of its causes) and frames. */
export function errorFields(error: unknown): ErrorFields {
	if (error === undefined || error === null) return {};
	if (typeof error !== "object") return { errorClass: typeof error };
	const first = error as ErrorLike;
	let status: number | undefined;
	let netCode: string | undefined;
	for (let e: unknown = error, depth = 0; depth < 5 && typeof e === "object" && e !== null; depth++, e = (e as ErrorLike).cause) {
		const { code, status: own, statusCode } = e as ErrorLike;
		status ??= httpStatus(own) ?? httpStatus(statusCode);
		// ECONNREFUSED, EAI_AGAIN and the like; Node's own ERR_… codes are not network codes.
		if (typeof code === "string" && /^E(AI_[A-Z]+|[A-Z]{2,30})$/.test(code)) netCode ??= code;
	}
	const name = identifier(first.constructor?.name === "Error" ? (first.name ?? "Error") : (first.constructor?.name ?? first.name));
	const code = identifier(first.code);
	const stack = stackFrames(first);
	return {
		...(name === undefined ? {} : { errorClass: name }),
		...(code === undefined ? {} : { errorCode: code }),
		...(status === undefined ? {} : { errorStatus: status }),
		...(netCode === undefined ? {} : { errorNetCode: netCode }),
		...(stack === undefined ? {} : { errorStack: stack }),
	};
}

/**
 * A provider error, which Pi keeps as text only: a leading three-digit status and, when the rest is JSON, the provider's
 * own `error.type` and `error.code`. Nothing else of the text is kept.
 */
export function providerError(text: unknown): { errorStatus?: number; errorType?: string; errorCode?: string } {
	if (typeof text !== "string") return {};
	const lead = /^\s*(\d{3})\b:?/.exec(text);
	const status = lead === null ? undefined : httpStatus(Number(lead[1]));
	let type: string | undefined;
	let code: string | undefined;
	try {
		const error = (JSON.parse(text.slice(lead?.[0].length ?? 0)) as { error?: { type?: unknown; code?: unknown } } | null)?.error;
		type = identifier(error?.type);
		code = identifier(error?.code);
	} catch {
		// not JSON: only the status counts
	}
	return { ...(status === undefined ? {} : { errorStatus: status }), ...(type === undefined ? {} : { errorType: type }), ...(code === undefined ? {} : { errorCode: code }) };
}
