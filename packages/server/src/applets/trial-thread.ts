/**
 * A try in a thread of its own (trial-worker.ts): what is tried need not be approved code, so nothing of it runs on the
 * server's main thread. Here only what the thread needs is read, one text or one refusal is taken back, and a thread that
 * does not end by itself is ended. No real secret and no handle to anything real goes in: of a copied store, secrets are
 * hidden before it crosses.
 */
import { Worker } from "node:worker_threads";
import type { AppletVersion } from "@jeffi/shared/protocol";
import type { HaConfigInfo, HaEntityState } from "../ha/types.ts";
import type { AppletHa } from "./calls.ts";
import type { StoreCopy } from "./state.ts";
import { STOPPED, type TrialDeps, type TrialParams, TRY_MS } from "./trial.ts";

/** How long after its own limit, and after an abort of the chat, the thread may still take to answer. */
const ANSWER_GRACE_MS = 10_000;
const ABORT_GRACE_MS = 1000;
const MEMORY_MB = 256;
const BUSY = "Another try is running. Wait for it to end, then try again.";
const LATE = "The try ran out of time and gave no result: all runs together have 30 s.";
const ABORTED = `${STOPPED} It gave no result.`;
const NO_MEMORY = "The try ran out of memory and gave no result.";
const BROKE = "The try broke off and gave no result.";

/** All that crosses into the thread. */
export interface TrialInput {
	params: TrialParams;
	tried: AppletVersion;
	activeVersion?: number;
	dailyAiTokens: number;
	copy?: StoreCopy;
	secretsSet: string[];
	connected: boolean;
	states: HaEntityState[];
	services: string[];
	config: HaConfigInfo;
}
/** The thread says when it begins, and then how it ended. */
export type TrialMessage = "begun" | { text: string } | { refusal: string };
type Reply = Exclude<TrialMessage, string>;

export interface ThreadDeps {
	applets: TrialDeps["applets"];
	ha: Pick<AppletHa, "snapshot" | "serviceNames" | "homeConfig">;
}

export interface ThreadOptions {
	/** The thread's program. */
	entry?: URL;
	/** From the thread's start, and again from its beginning, until it is ended. */
	deadlineMs?: number;
}

let busy = false;

function read({ applets, ha }: ThreadDeps, params: TrialParams): TrialInput {
	const { tried, activeVersion, dailyAiTokens } = applets.versionFor(params.id, params.version);
	const copy = params.real_store === true ? applets.storeCopy(params.id) : undefined;
	const { connected, states } = ha.snapshot();
	const secretsSet = tried.settings.secrets.filter((name) => applets.secrets.isSet(name));
	return { params, tried, ...(activeVersion === undefined ? {} : { activeVersion }), dailyAiTokens, ...(copy === undefined ? {} : { copy }), secretsSet, connected, states, services: ha.serviceNames(), config: { time_zone: ha.homeConfig().time_zone } };
}

/** Anything but one text or one refusal is a thread that broke off. */
function replyOf(message: unknown): Reply {
	const { text, refusal } = (message ?? {}) as { text?: unknown; refusal?: unknown };
	if (typeof text === "string") return { text };
	return { refusal: typeof refusal === "string" ? refusal : BROKE };
}

/** What the thread answers. Resolves when the thread is gone. */
function answerOf(input: TrialInput, signal: AbortSignal | undefined, { entry = new URL("./trial-worker.ts", import.meta.url), deadlineMs = TRY_MS + ANSWER_GRACE_MS }: ThreadOptions): Promise<Reply> {
	const worker = new Worker(entry, { workerData: input, env: {}, resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB } });
	return new Promise((resolve) => {
		let reply: Reply | undefined;
		/** Why it ended, when it did not answer. */
		let why = BROKE;
		const end = (because: string) => {
			why = because;
			void worker.terminate();
		};
		let late = setTimeout(end, deadlineMs, LATE);
		let aborted: NodeJS.Timeout | undefined;
		const stop = () => {
			worker.postMessage("stop");
			aborted = setTimeout(end, ABORT_GRACE_MS, ABORTED);
		};
		let begun = false;
		worker.on("message", (message: unknown) => {
			if (message === "begun") {
				if (begun) return;
				begun = true;
				clearTimeout(late);
				late = setTimeout(end, deadlineMs, LATE);
				return;
			}
			reply ??= replyOf(message);
			void worker.terminate();
		});
		worker.on("error", (error: NodeJS.ErrnoException) => {
			why = error.code === "ERR_WORKER_OUT_OF_MEMORY" ? NO_MEMORY : BROKE;
		});
		worker.on("exit", () => {
			clearTimeout(late);
			clearTimeout(aborted);
			signal?.removeEventListener("abort", stop);
			resolve(reply ?? { refusal: why });
		});
		signal?.addEventListener("abort", stop, { once: true });
	});
}

/** Try a version, and give what the agent reads. One at a time in the whole server; `signal` is the chat's run. */
export async function tryInThread(deps: ThreadDeps, params: TrialParams, signal?: AbortSignal, options: ThreadOptions = {}): Promise<string> {
	if (busy) throw new Error(BUSY);
	if (signal?.aborted) throw new Error(ABORTED);
	const input = read(deps, params);
	busy = true;
	try {
		const reply = await answerOf(input, signal, options);
		if ("refusal" in reply) throw new Error(reply.refusal);
		return reply.text;
	} finally {
		busy = false;
	}
}
