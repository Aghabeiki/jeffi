/** What the overview of an applet says about its steps and about follow-ups, without React. */
import type { AppletDetail, AppletRunView, AppletVersion } from "@jeffi/shared/protocol";
import { lastEndedRunOf, type OpenApplet } from "../../state/applets-state.ts";
import { runPeople } from "./run-lib.ts";

export interface OverviewStep {
	name: string;
	/** The names of its calls in the last run, each once. */
	calls: string[];
	personal?: boolean;
}

const unique = (names: string[]) => [...new Set(names)];

/** The run whose calls the overview names: the last that ended, once it is the one read. */
export function lastEndedView({ runs, run }: Pick<OpenApplet, "runs" | "run">): AppletRunView | undefined {
	return runs && lastEndedRunOf(runs.runs)?.id === run?.runId ? run?.view : undefined;
}

/** The declared steps, with the calls of the last run if it ran this version. */
export function overviewSteps(version: AppletVersion, last: AppletRunView | undefined): OverviewStep[] {
	const run = last?.version === version.version ? last : undefined;
	const own = run && runPeople(run).own?.part;
	const steps: OverviewStep[] = version.settings.steps.map((name) => ({
		name,
		calls: run ? unique(run.calls.filter((c) => c.step !== undefined && run.steps[c.step]?.name === name).map((c) => c.name)) : [],
	}));
	if (version.forPerson !== undefined) steps.push({ name: "Your part, per person", calls: unique((own?.calls ?? []).map((c) => c.name)), personal: true });
	return steps;
}

/** "in 2 min", "in 3 h", "now". */
export function dueText(dueAt: number, now: number): string {
	const minutes = Math.ceil((dueAt - now) / 60_000);
	if (dueAt <= now) return "now";
	if (minutes < 60) return `in ${minutes} min`;
	const hours = Math.round(minutes / 60);
	return hours < 48 ? `in ${hours} h` : `in ${Math.round(hours / 24)} days`;
}

/** Whose a follow-up is, never who: a tested version's, a person's part's, or both. */
export function followUpKind({ testVersion, personal }: AppletDetail["followUps"][number]): string | undefined {
	return [testVersion === undefined ? undefined : `test of v${testVersion}`, personal ? "for a person" : undefined].filter(Boolean).join(", ") || undefined;
}
