/**
 * Diagnostic logs: structured events about the agent itself, for finding out why something failed. They go to daily
 * files under `<data>/logs` and, when the owner sets one, to a log server (send.ts). Messages, answers, commands, tool
 * arguments and results, and error texts are never recorded (events.ts); the entry id of an event leads to the full
 * text in the chat.
 */
import type { Extension, Harness } from "@earendil-works/pi-durable";
import type { SettingsStore } from "../store/settings.ts";
import { callId, type ConnectionChange, type DiagnosticEvent, errorFields, identifier, type McpFailure } from "./events.ts";
import { LogFiles } from "./files.ts";
import { RunRecorder } from "./runs.ts";
import { LogSender } from "./send.ts";

/** The statuses of a connection that is as it should be; every other one is a warning, with or without an error. */
const CALM = new Set(["off", "unknown", "connecting", "connected"]);

export class Diagnostics {
	readonly #files: LogFiles;
	readonly #runs: RunRecorder;
	readonly #sender = new LogSender();

	constructor(dataDir: string) {
		this.#files = new LogFiles(dataDir);
		this.#runs = new RunRecorder((event) => this.record(event));
	}

	/** Never waits and never throws. */
	record = (event: DiagnosticEvent): void => {
		const at = Date.now();
		this.#files.append(at, JSON.stringify({ time: new Date(at).toISOString(), ...event }));
		this.#sender.send(at, event);
	};

	/** A connection's status changed (Home Assistant, an MCP server, an SSH host). */
	connection = ({ kind, name, from, to, error }: ConnectionChange): void => {
		this.record({ event: "connection", level: CALM.has(to) ? "info" : "warn", kind, name, from, to, ...errorFields(error) });
	};

	/** An MCP call that did not reach a result, or needs a sign-in. */
	mcpFailure = ({ chatId, toolCallId, server, tool, signIn, error }: McpFailure): void => {
		this.record({ event: "mcp_call", level: signIn === undefined ? "error" : "warn", chatId, toolCallId: callId(toolCallId), server, tool: identifier(tool), signIn, ...errorFields(error) });
	};

	/** The `onRunEnd` hook, installed before the gate (harness/runtime-extensions.ts). */
	get extension(): Extension {
		return this.#runs.extension;
	}

	/** Also send to the server Settings → Observability names. */
	sendTo(settings: SettingsStore): void {
		this.#sender.follow(settings);
	}

	/** Follow a harness's commits; before it resumes. `isHost`: is this a name on the owner's list? */
	attach(harness: Harness, isHost: (name: string) => boolean): void {
		this.#runs.isHost = isHost;
		harness.observeCommits(this.#runs.observer);
	}

	/** Resolves once every event recorded so far is on disk. */
	flush(): Promise<void> {
		return this.#files.flush();
	}

	/** At shutdown: nothing more is sent, and what is on the way is not waited for. */
	close(): Promise<void> {
		this.#sender.close();
		return this.flush();
	}
}
