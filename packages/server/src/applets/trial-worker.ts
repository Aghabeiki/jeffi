/**
 * The thread of one try (trial-thread.ts): the checks, the runs, the redaction and the text for the agent, over what the
 * main thread read for it.
 */
import { parentPort, workerData } from "node:worker_threads";
import { type TrialDeps, tryVersion } from "./trial.ts";
import { writeTrial } from "./trial-answer.ts";
import type { TrialInput, TrialMessage } from "./trial-thread.ts";

const { params, tried, activeVersion, dailyAiTokens, copy, secretsSet, connected, states, services, config } = workerData as TrialInput;
const byId = new Map(states.map((state) => [state.entity_id, state]));
const deps: TrialDeps = {
	applets: { versionFor: () => ({ tried, activeVersion, dailyAiTokens }), storeCopy: () => copy!, secrets: { isSet: (name) => secretsSet.includes(name) } },
	ha: {
		subsetOf: (ids) => ({ connected, states: [...ids].flatMap((id) => byId.get(id) ?? []) }),
		homeConfig: () => config,
		serviceNames: () => services,
	},
};

const port = parentPort!;
const tell = (message: TrialMessage) => port.postMessage(message);
const chat = new AbortController();
port.on("message", () => chat.abort());

tell("begun");
try {
	tell({ text: writeTrial(await tryVersion(deps, params, chat.signal)) });
} catch (error) {
	tell({ refusal: (error as Error).message });
}
