/** A try (`tryVersion`) over a real `AppletService`, with a Home Assistant whose states and services the test sets. */
import { afterEach } from "vitest";
import type { HaEntityState, HaSnapshot } from "../src/ha/types.ts";
import { type TrialDeps, type TrialParams, type TrialRun, tryVersion } from "../src/applets/trial.ts";
import { writeTrial } from "../src/applets/trial-answer.ts";
import { content, serviceRig } from "./applets-service-rig.ts";

export const outsideFences = (text: string) => text.replace(/<untrusted [^>]*>\n[\s\S]*?\n<\/untrusted>/g, "");

/** A try that a test left running is stopped after it, so that it takes no time from the next test. */
const running = new Map<Promise<unknown>, AbortController>();
afterEach(async () => {
	for (const left of running.values()) left.abort();
	await Promise.allSettled(running.keys());
	running.clear();
});

export function trialRig(options: { fetch?: typeof fetch; redact?: (text: string) => string } = {}) {
	const rig = serviceRig(options);
	const states: HaEntityState[] = [];
	const services = new Set<string>();
	rig.home.home.connected = true;
	rig.home.ha.subsetOf = (ids) => {
		const wanted = [...ids];
		return { connected: rig.home.home.connected, states: states.filter((s) => wanted.includes(s.entity_id)) } as unknown as HaSnapshot;
	};
	rig.home.ha.serviceNames = () => [...services];
	const deps: TrialDeps = { applets: rig.service, ha: rig.home.ha, now: () => rig.clock.at };
	const draft = (settings: Record<string, unknown>, run: string, forPerson?: string) => rig.service.draft(content(settings, run, forPerson)).id;
	const go = (id: number, runs: TrialRun[] = [{}], more: Partial<TrialParams> = {}, signal?: AbortSignal) => {
		const left = new AbortController();
		const trial = tryVersion(deps, { id, runs, ...more }, signal === undefined ? left.signal : AbortSignal.any([signal, left.signal]));
		running.set(trial, left);
		return trial;
	};
	/** What the model reads. */
	const read = async (...args: Parameters<typeof go>) => writeTrial(await go(...args));
	return { ...rig, states, services, deps, draft, go, read };
}

export const by = (kind: NonNullable<TrialRun["trigger"]>["kind"], data?: unknown): TrialRun => ({ trigger: { kind, ...(data === undefined ? {} : { data }) } });
